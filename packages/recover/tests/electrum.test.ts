// Fake Electrum server over plain TCP: enforces blockstream's 20-request batch cap and answers
// listunspent only for one scripthash, so a wrong byte order or a lost/misordered reply fails.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import net from 'node:net'
import { sha256 } from '@noble/hashes/sha2.js'
import { bytesToHex } from '@noble/hashes/utils.js'
import { Electrum, electrumScriptHash } from '../src/electrum.js'

function fakeServer(hit: string): Promise<{ url: string; close: () => void; batches: number[] }> {
  const batches: number[] = []
  const srv = net.createServer((sock) => {
    sock.on('error', () => {}) // the client hangs up on purpose after an error reply
    let buf = ''
    sock.on('data', (d) => {
      buf += d
      let nl
      while ((nl = buf.indexOf('\n')) >= 0) {
        const reqs = JSON.parse(buf.slice(0, nl)) as { id: number; method: string; params: string[] }[]
        buf = buf.slice(nl + 1)
        batches.push(reqs.length)
        if (reqs.length > 20) {
          sock.write(JSON.stringify({ jsonrpc: '2.0', id: null, error: { message: 'batch size exceeds maximum allowed 20' } }) + '\n')
          continue
        }
        // Reply in reverse order: the client must match by id.
        const out = reqs.reverse().map((r) => ({
          jsonrpc: '2.0',
          id: r.id,
          result: r.method === 'blockchain.estimatefee' ? 0.00012 : r.params[0] === hit ? [{ tx_hash: 'ab'.repeat(32), tx_pos: 1, value: 5000, height: 7 }] : [],
        }))
        sock.write(JSON.stringify(out) + '\n')
      }
    })
  })
  return new Promise((res) => srv.listen(0, '127.0.0.1', () => {
    const port = (srv.address() as net.AddressInfo).port
    res({ url: `tcp://127.0.0.1:${port}`, close: () => srv.close(), batches })
  }))
}

test('electrum scripthash is sha256 reversed (Esplora uses it unreversed)', () => {
  const s = new Uint8Array([0x00, 0x14, ...new Uint8Array(20)])
  assert.equal(electrumScriptHash(s), bytesToHex(sha256(s).reverse()))
  assert.notEqual(electrumScriptHash(s), bytesToHex(sha256(s)))
})

test('scan: 2200 scripts in batches of 20, results matched by id, fee in sat/vB', async () => {
  const scripts = Array.from({ length: 2200 }, (_, i) => new Uint8Array([0x00, 0x14, ...new Uint8Array(18), i >> 8, i & 255]))
  const srv = await fakeServer(electrumScriptHash(scripts[1717]))
  try {
    const e = new Electrum(srv.url)
    const res = await e.scan(scripts)
    assert.equal(res.length, 2200)
    assert.deepEqual(res.flatMap((r, i) => (r.length ? [i] : [])), [1717])
    assert.deepEqual(res[1717][0], { txid: 'ab'.repeat(32), vout: 1, value: 5000, confirmed: true })
    assert.ok(srv.batches.every((n) => n <= 20))
    assert.equal(await e.feeRate(6), 12) // 0.00012 BTC/kvB = 12 sat/vB
  } finally {
    srv.close()
  }
})

test('a server error rejects instead of hanging', async () => {
  const srv = await fakeServer('')
  try {
    const e = new Electrum(srv.url, 50) // over the server's cap
    await assert.rejects(e.scan(Array.from({ length: 60 }, () => new Uint8Array(22))), /exceeds maximum allowed 20/)
  } finally {
    srv.close()
  }
})

test('rejects malformed URLs', () => {
  assert.throws(() => new Electrum('electrum.blockstream.info:50002'), /bad Electrum URL/)
})

/** Server that answers every line with `reply(requests)` (raw string) or closes. */
function rawServer(reply: (reqs: { id: number }[]) => string | null): Promise<{ url: string; close: () => void }> {
  const srv = net.createServer((sock) => {
    sock.on('error', () => {})
    sock.on('data', (d) => {
      const r = reply(JSON.parse(String(d).trim()))
      if (r === null) sock.destroy()
      else sock.write(r + '\n')
    })
  })
  return new Promise((res) => srv.listen(0, '127.0.0.1', () => res({ url: `tcp://127.0.0.1:${(srv.address() as net.AddressInfo).port}`, close: () => srv.close() })))
}

test('empty request resolves at once (no socket, no 60s wait)', async () => {
  const t = Date.now()
  assert.deepEqual(await new Electrum('tcp://127.0.0.1:1').scan([]), [])
  assert.ok(Date.now() - t < 100)
})

test('duplicate ids, malformed JSON and early close are errors, not silent gaps', async () => {
  const scripts = [new Uint8Array(22), new Uint8Array(23)]
  const dup = await rawServer((reqs) => JSON.stringify(reqs.map(() => ({ id: 0, result: [] }))))
  const bad = await rawServer(() => '{not json')
  const closer = await rawServer(() => null)
  try {
    await assert.rejects(new Electrum(dup.url).scan(scripts), /unexpected reply id 0/)
    await assert.rejects(new Electrum(bad.url).scan(scripts), /malformed reply/)
    await assert.rejects(new Electrum(closer.url).scan(scripts), /connection closed|ECONNRESET/)
  } finally {
    dup.close(); bad.close(); closer.close()
  }
})
