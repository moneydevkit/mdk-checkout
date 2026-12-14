/** Minimal Esplora client (mempool.space / blockstream.info API): UTXOs by script, fees, broadcast. */
import { sha256 } from '@noble/hashes/sha2.js'
import { bytesToHex } from '@noble/hashes/utils.js'

/** An unspent output found at one of our scripts. */
export interface Utxo {
  txid: string
  vout: number
  value: number
  confirmed: boolean
}

/** Esplora's `/scripthash/:hash` takes sha256(script) in plain byte order (Electrum reverses it). */
export function scriptHash(script: Uint8Array): string {
  return bytesToHex(sha256(script))
}

/** Talks to one or more Esplora base URLs, spreading requests across them. */
export class Esplora {
  private next = 0

  /** `bases`: e.g. ['https://mempool.space/api', 'https://blockstream.info/api']. */
  constructor(private readonly bases: string[], private readonly fetchFn: typeof fetch = fetch) {
    if (bases.length === 0) throw new Error('at least one Esplora URL is required')
    this.bases = bases.map((b) => b.replace(/\/+$/, ''))
  }

  /** Round-robin over the configured servers. */
  private base(): string {
    const b = this.bases[this.next % this.bases.length]
    this.next++
    return b
  }

  /** GET with retries on network errors, 429 and 5xx, moving to the next server each time (backoff 0.5s, 1s, ...). */
  private async get(path: string): Promise<Response> {
    let last = ''
    for (let attempt = 0; attempt < 10; attempt++) {
      try {
        const res = await this.fetchFn(this.base() + path, { signal: AbortSignal.timeout(20_000) })
        if (res.ok) return res
        last = `HTTP ${res.status}`
        if (res.status !== 429 && res.status < 500) break
      } catch (e) {
        last = String(e)
      }
      await new Promise((r) => setTimeout(r, 500 * (attempt + 1)))
    }
    throw new Error(`GET ${path} failed: ${last}`)
  }

  /** Unspent outputs paying to `script`. */
  async utxos(script: Uint8Array): Promise<Utxo[]> {
    const res = await this.get(`/scripthash/${scriptHash(script)}/utxo`)
    const raw = (await res.json()) as { txid: string; vout: number; value: number; status: { confirmed: boolean } }[]
    return raw.map((u) => ({ txid: u.txid, vout: u.vout, value: u.value, confirmed: u.status.confirmed }))
  }

  /** Unspent outputs per script, same order as `scripts`; 4 requests in flight (public servers 429 above that). */
  async scan(scripts: Uint8Array[]): Promise<Utxo[][]> {
    return mapLimit(scripts, 4, (s) => this.utxos(s))
  }

  /** Whether each script ever received anything (first page of its history is non-empty). */
  async used(scripts: Uint8Array[]): Promise<boolean[]> {
    return mapLimit(scripts, 4, async (s) => ((await (await this.get(`/scripthash/${scriptHash(s)}/txs`)).json()) as unknown[]).length > 0)
  }

  /** sat/vB for confirmation within `target` blocks (at least 1). */
  async feeRate(target = 6): Promise<number> {
    const res = await this.get('/fee-estimates')
    const map = (await res.json()) as Record<string, number>
    return Math.max(1, map[String(target)] ?? 2)
  }

  /** Broadcasts a raw transaction (hex) to every server; returns the txid if any accepted it. */
  async broadcast(txHex: string): Promise<string> {
    const errors: string[] = []
    let txid: string | undefined
    for (const base of this.bases) {
      try {
        const res = await this.fetchFn(`${base}/tx`, { method: 'POST', body: txHex })
        const body = (await res.text()).trim()
        if (res.ok) txid ??= body
        else errors.push(`${base}: ${res.status} ${body}`)
      } catch (e) {
        errors.push(`${base}: ${String(e)}`)
      }
    }
    if (!txid) throw new Error(`broadcast rejected: ${errors.join('; ')}`)
    return txid
  }
}

/** Runs `fn` over `items` with at most `limit` in flight; keeps result order. */
export async function mapLimit<T, R>(items: T[], limit: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const out = new Array<R>(items.length)
  let i = 0
  const worker = async () => {
    while (i < items.length) {
      const idx = i++
      out[idx] = await fn(items[idx])
    }
  }
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker))
  return out
}
