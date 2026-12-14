/**
 * Minimal Electrum client: batched `listunspent` for thousands of scripts in seconds, plus fee
 * estimate and broadcast. Public Esplora HTTP APIs rate-limit a 2200-script scan into minutes.
 */
import net from 'node:net'
import tls from 'node:tls'
import { sha256 } from '@noble/hashes/sha2.js'
import { bytesToHex } from '@noble/hashes/utils.js'
import type { Utxo } from './esplora.js'

/** Electrum's scripthash: sha256(script) with the bytes reversed (unlike Esplora). */
export function electrumScriptHash(script: Uint8Array): string {
  return bytesToHex(sha256(script).reverse())
}

/** One JSON-RPC call. */
interface Call {
  method: string
  params: unknown[]
}

/** Electrum server at `ssl://host:port` or `tcp://host:port`. */
export class Electrum {
  private readonly host: string
  private readonly port: number
  private readonly secure: boolean

  /**
   * `batchSize`: requests per JSON-RPC batch (electrum.blockstream.info allows 20).
   * `ssl://` verifies the server certificate (Blockstream's does); use `tcp://` only for local servers.
   * A lying server can hide or invent coins (the sweep then fails to broadcast) or quote a high fee
   * (capped by `maxFeeRate` in recover); it cannot redirect funds: the destination is signed.
   */
  constructor(url: string, private readonly batchSize = 20, private readonly timeoutMs = 60_000) {
    const m = /^(ssl|tcp):\/\/([^:/]+):(\d+)\/?$/.exec(url.trim())
    if (!m) throw new Error(`bad Electrum URL "${url}" (want ssl://host:port or tcp://host:port)`)
    this.secure = m[1] === 'ssl'
    this.host = m[2]
    this.port = Number(m[3])
  }

  /** Sends all calls pipelined in batches over one connection; one result per call, in call order. */
  async request(calls: Call[]): Promise<unknown[]> {
    if (calls.length === 0) return []
    const results = new Array<unknown>(calls.length)
    const seen = new Set<number>()
    const socket = this.secure
      ? tls.connect({ host: this.host, port: this.port, servername: this.host })
      : net.connect({ host: this.host, port: this.port })
    return new Promise((resolve, reject) => {
      let settled = false
      const fail = (e: Error) => {
        if (settled) return
        settled = true
        socket.destroy()
        reject(e)
      }
      const missing = () => `${calls.length - seen.size} of ${calls.length} replies missing`
      socket.setTimeout(this.timeoutMs, () => fail(new Error(`Electrum ${this.host}: timeout, ${missing()}`)))
      socket.on('error', fail)
      socket.on('close', () => fail(new Error(`Electrum ${this.host}: connection closed, ${missing()}`)))
      socket.once(this.secure ? 'secureConnect' : 'connect', () => {
        for (let b = 0; b < calls.length; b += this.batchSize) {
          const batch = calls.slice(b, b + this.batchSize).map((c, i) => ({ jsonrpc: '2.0', id: b + i, ...c }))
          socket.write(JSON.stringify(batch) + '\n')
        }
      })
      let buf = ''
      socket.on('data', (chunk) => {
        buf += chunk.toString('utf8')
        let nl: number
        while ((nl = buf.indexOf('\n')) >= 0) {
          const line = buf.slice(0, nl)
          buf = buf.slice(nl + 1)
          if (!line.trim()) continue
          type Reply = { id: number | null; result?: unknown; error?: { message?: string } }
          let msg: Reply[] | Reply
          try {
            msg = JSON.parse(line) as Reply[] | Reply
          } catch {
            return fail(new Error(`Electrum ${this.host}: malformed reply`))
          }
          for (const r of Array.isArray(msg) ? msg : [msg]) {
            if (r.error || r.id === null) return fail(new Error(`Electrum ${this.host}: ${r.error?.message ?? 'bad reply'}`))
            // Every requested id exactly once: a duplicate must not hide a missing reply.
            if (!Number.isInteger(r.id) || r.id < 0 || r.id >= calls.length || seen.has(r.id)) {
              return fail(new Error(`Electrum ${this.host}: unexpected reply id ${r.id}`))
            }
            seen.add(r.id)
            results[r.id] = r.result
          }
          if (seen.size === calls.length && !settled) {
            settled = true
            socket.end()
            resolve(results)
          }
        }
      })
    })
  }

  /** Unspent outputs per script, same order as `scripts`. */
  async scan(scripts: Uint8Array[]): Promise<Utxo[][]> {
    const res = await this.request(
      scripts.map((s) => ({ method: 'blockchain.scripthash.listunspent', params: [electrumScriptHash(s)] })),
    )
    return res.map((list) => {
      if (!Array.isArray(list)) throw new Error(`Electrum ${this.host}: listunspent returned a non-list`)
      return (list as { tx_hash: string; tx_pos: number; value: number; height: number }[]).map((u) => ({
        txid: u.tx_hash,
        vout: u.tx_pos,
        value: u.value,
        confirmed: u.height > 0,
      }))
    })
  }

  /** Whether each script ever received anything (has any history). */
  async used(scripts: Uint8Array[]): Promise<boolean[]> {
    const res = await this.request(scripts.map((s) => ({ method: 'blockchain.scripthash.get_history', params: [electrumScriptHash(s)] })))
    return res.map((h) => {
      if (!Array.isArray(h)) throw new Error(`Electrum ${this.host}: get_history returned a non-list`)
      return h.length > 0
    })
  }

  /** sat/vB for confirmation within `target` blocks (at least 1; 2 if the server has no estimate). */
  async feeRate(target = 6): Promise<number> {
    const [btcPerKvb] = (await this.request([{ method: 'blockchain.estimatefee', params: [target] }])) as number[]
    return btcPerKvb > 0 ? Math.max(1, Math.ceil((btcPerKvb * 1e8) / 1000)) : 2
  }

  /** Broadcasts a raw transaction (hex); returns what the server answered (should be the txid). */
  async broadcast(txHex: string): Promise<string> {
    const [txid] = await this.request([{ method: 'blockchain.transaction.broadcast', params: [txHex] }])
    return String(txid)
  }
}
