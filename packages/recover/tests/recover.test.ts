// End-to-end over a fake Esplora: find coins on a BIP84, a static P2WPKH and an anchor script,
// build one sweep, and check every signature against its BIP143 sighash.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import * as btc from '@scure/btc-signer'
import { secp256k1 } from '@noble/curves/secp256k1.js'
import { hash160 } from '@scure/btc-signer/utils.js'
import { bytesToHex, hexToBytes } from '@noble/hashes/utils.js'
import { bip84, bip84Range, ldkSeed, seedFromMnemonic, staticPaymentKeys } from '../src/keys.js'
import { scriptHash } from '../src/esplora.js'
import { recover } from '../src/recover.js'
import { buildSweep } from '../src/sweep.js'

const ABANDON = 'abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about'
const seed = seedFromMnemonic(ABANDON)
const TXID = (n: number) => n.toString(16).padStart(64, '0')
const DEST = 'bcrt1qn03cfvuswk507tfa54qzud54jth5v6ux6p9tnz'

function fakeEsplora(coins: Map<string, { txid: string; vout: number; value: number; confirmed: boolean }[]>, history = new Set<string>()) {
  const posted: string[] = []
  const fetchFn = (async (url: string | URL | Request, init?: RequestInit) => {
    const u = String(url)
    const h = /\/scripthash\/([0-9a-f]{64})\/txs$/.exec(u)
    if (h) return new Response(JSON.stringify(coins.has(h[1]) || history.has(h[1]) ? [{}] : []))
    const m = /\/scripthash\/([0-9a-f]{64})\/utxo$/.exec(u)
    if (m) {
      const list = (coins.get(m[1]) ?? []).map((c) => ({ ...c, status: { confirmed: c.confirmed } }))
      return new Response(JSON.stringify(list))
    }
    if (u.endsWith('/fee-estimates')) return new Response(JSON.stringify({ '6': 3.2 }))
    if (u.endsWith('/tx') && init?.method === 'POST') {
      posted.push(String(init.body))
      return new Response(btc.Transaction.fromRaw(hexToBytes(String(init.body)), { allowUnknownInputs: true, allowUnknownOutputs: true }).id)
    }
    return new Response('not found', { status: 404 })
  }) as typeof fetch
  return { fetchFn, posted }
}

const statics = staticPaymentKeys(ldkSeed(seed))
const wallet = bip84(seed, 'regtest', 10)
const staticP2wpkh = statics.find((o) => o.label === 'static/370/p2wpkh')!
const staticAnchor = statics.find((o) => o.label === 'static/12/anchor')!
const walletKey = wallet.find((o) => o.label === 'bip84/0/4')!

test('scan finds all three kinds, sweeps them in one tx, signatures verify', async () => {
  const coins = new Map([
    [scriptHash(staticP2wpkh.script), [{ txid: TXID(1), vout: 0, value: 19600, confirmed: true }]],
    [scriptHash(staticAnchor.script), [{ txid: TXID(2), vout: 1, value: 50000, confirmed: true }]],
    [scriptHash(walletKey.script), [{ txid: TXID(3), vout: 0, value: 19600, confirmed: true }]],
  ])
  const { fetchFn, posted } = fakeEsplora(coins)
  const r = await recover({ mnemonic: ABANDON, network: 'regtest', to: DEST, esplora: ['http://fake'], fetchFn })
  assert.equal(r.found.length, 3)
  assert.equal(r.total, 89200)
  assert.equal(r.feeRate, 3.2)
  assert.ok(r.broadcast && posted.length === 1)

  const tx = btc.Transaction.fromRaw(hexToBytes(posted[0]), { allowUnknownInputs: true, allowUnknownOutputs: true })
  assert.equal(tx.version, 2)
  assert.equal(tx.outputsLength, 1)
  assert.equal(Number(tx.getOutput(0).amount), r.sent)
  const owners = new Map([[TXID(1), staticP2wpkh], [TXID(2), staticAnchor], [TXID(3), walletKey]])
  for (let i = 0; i < tx.inputsLength; i++) {
    const inp = tx.getInput(i)
    const owner = owners.get(bytesToHex(inp.txid!))!
    const value = owner === staticAnchor ? 50000n : 19600n
    // Anchor to_remote has `1 OP_CSV`: nSequence must be exactly a 1-block relative lock.
    assert.equal(inp.sequence, owner.kind === 'anchor' ? 1 : 0xfffffffd)
    const w = inp.finalScriptWitness!
    const code = owner.kind === 'anchor'
      ? owner.witnessScript!
      : btc.Script.encode(['DUP', 'HASH160', hash160(owner.publicKey), 'EQUALVERIFY', 'CHECKSIG'])
    assert.deepEqual(w[1], owner.kind === 'anchor' ? owner.witnessScript : owner.publicKey)
    const hash = tx.preimageWitnessV0(i, code, btc.SigHash.ALL, value)
    const der = w[0].slice(0, -1)
    assert.equal(w[0][w[0].length - 1], btc.SigHash.ALL)
    assert.ok(secp256k1.verify(der, hash, owner.publicKey, { prehash: false, format: 'der' }), `input ${i} signature`)
  }
})

test('dry run builds but does not broadcast; unconfirmed anchors are skipped', async () => {
  const coins = new Map([
    [scriptHash(walletKey.script), [{ txid: TXID(3), vout: 0, value: 30000, confirmed: true }]],
    [scriptHash(staticAnchor.script), [{ txid: TXID(4), vout: 0, value: 7000, confirmed: false }]],
  ])
  const { fetchFn, posted } = fakeEsplora(coins)
  const r = await recover({ mnemonic: ABANDON, network: 'regtest', to: DEST, esplora: ['http://fake'], dryRun: true, fetchFn })
  assert.equal(r.found.length, 1)
  assert.equal(r.skippedUnconfirmed, 7000)
  assert.ok(r.hex && !r.broadcast && posted.length === 0)
})

test('refuses a sweep that would leave only dust, and wrong-network addresses', () => {
  const f = [{ utxo: { txid: TXID(5), vout: 0, value: 700, confirmed: true }, owner: walletKey }]
  assert.throws(() => buildSweep(f, DEST, 'regtest', 2), /nothing left above dust/)
  const ok = [{ utxo: { txid: TXID(5), vout: 0, value: 70000, confirmed: true }, owner: walletKey }]
  assert.throws(() => buildSweep(ok, 'bc1qcr8te4kr609gcawutmrza0j4xv80jy8z306fyu', 'regtest', 2))
})

test('VSS step failing (server down) does not block the step-1 sweep', async () => {
  const coins = new Map([[scriptHash(walletKey.script), [{ txid: TXID(6), vout: 0, value: 40000, confirmed: true }]]])
  const { fetchFn, posted } = fakeEsplora(coins) // answers 404 to /listKeyVersions
  const r = await recover({ mnemonic: ABANDON, network: 'regtest', to: DEST, esplora: ['http://fake'], vss: { url: 'http://fake-vss' }, fetchFn })
  assert.ok('error' in r.vss! && /HTTP 404/.test(r.vss.error))
  assert.equal(r.total, 40000)
  assert.ok(r.broadcast && posted.length === 1)
})

test('server fee quote is capped; a fee eating >25% is refused (wait for lower fees)', async () => {
  const coins = new Map([[scriptHash(walletKey.script), [{ txid: TXID(7), vout: 0, value: 100000, confirmed: true }]]])
  const greedy = (async (url: string | URL | Request, init?: RequestInit) =>
    String(url).endsWith('/fee-estimates') ? new Response('{"6": 5000}') : fakeEsplora(coins).fetchFn(url, init)) as typeof fetch
  const r = await recover({ mnemonic: ABANDON, network: 'regtest', to: DEST, esplora: ['http://fake'], vss: false, dryRun: true, fetchFn: greedy })
  assert.equal(r.feeRate, 50)
  const small = new Map([[scriptHash(walletKey.script), [{ txid: TXID(8), vout: 0, value: 20000, confirmed: true }]]])
  const greedySmall = (async (url: string | URL | Request, init?: RequestInit) =>
    String(url).endsWith('/fee-estimates') ? new Response('{"6": 5000}') : fakeEsplora(small).fetchFn(url, init)) as typeof fetch
  await assert.rejects(recover({ mnemonic: ABANDON, network: 'regtest', to: DEST, esplora: ['http://fake'], vss: false, dryRun: true, fetchFn: greedySmall }), /over 25%.*Try again later/)
})

test('wallet discovery follows used addresses past the first 100, stops after a block of 100+ unused', async () => {
  const far = bip84Range(seed, 'regtest', 0, 150, 1)[0] // reachable: index 99 used, then 150
  const tooFar = bip84Range(seed, 'regtest', 0, 350, 1)[0] // checks go in blocks of 100: 200-299 is the last block
  const bridge = bip84Range(seed, 'regtest', 0, 99, 1)[0]
  const coins = new Map([
    [scriptHash(far.script), [{ txid: TXID(20), vout: 0, value: 25000, confirmed: true }]],
    [scriptHash(tooFar.script), [{ txid: TXID(21), vout: 0, value: 25000, confirmed: true }]],
  ])
  const { fetchFn } = fakeEsplora(coins, new Set([scriptHash(bridge.script)]))
  const r = await recover({ mnemonic: ABANDON, network: 'regtest', to: DEST, esplora: ['http://fake'], vss: false, dryRun: true, fetchFn })
  assert.deepEqual(r.found.map((f) => f.label), ['bip84/0/150'])
})

test('destination inside the wallet is not swept again; duplicate outpoints count once', async () => {
  const own = bip84(seed, 'regtest', 10).find((o) => o.label === 'bip84/0/2')!
  const ownAddr = btc.Address({ ...btc.TEST_NETWORK, bech32: 'bcrt' }).encode(btc.OutScript.decode(own.script))
  const dup = { txid: TXID(9), vout: 0, value: 30000, confirmed: true }
  const coins = new Map([
    [scriptHash(own.script), [{ txid: TXID(10), vout: 0, value: 50000, confirmed: true }]], // previous sweep result
    [scriptHash(walletKey.script), [dup]],
    [scriptHash(staticP2wpkh.script), [dup]], // a server repeating the same coin
  ])
  const { fetchFn } = fakeEsplora(coins)
  const r = await recover({ mnemonic: ABANDON, network: 'regtest', to: ownAddr, esplora: ['http://fake'], vss: false, dryRun: true, fetchFn })
  assert.equal(r.atDestination, 50000)
  assert.equal(r.total, 30000)
  assert.equal(r.found.length, 1)
})

test('coins worth less than their own fee are left alone', async () => {
  const coins = new Map([[scriptHash(walletKey.script), [{ txid: TXID(11), vout: 0, value: 100, confirmed: true }, { txid: TXID(12), vout: 0, value: 9000, confirmed: true }]]])
  const r = await recover({ mnemonic: ABANDON, network: 'regtest', to: DEST, esplora: ['http://fake'], vss: false, dryRun: true, fetchFn: fakeEsplora(coins).fetchFn })
  assert.equal(r.uneconomic, 100)
  assert.equal(r.total, 9000)
})

test('a broadcast answer that is not our txid is an error', async () => {
  const coins = new Map([[scriptHash(walletKey.script), [{ txid: TXID(13), vout: 0, value: 40000, confirmed: true }]]])
  const liar = (async (url: string | URL | Request, init?: RequestInit) =>
    String(url).endsWith('/tx') && init?.method === 'POST' ? new Response('ab'.repeat(32)) : fakeEsplora(coins).fetchFn(url, init)) as typeof fetch
  await assert.rejects(recover({ mnemonic: ABANDON, network: 'regtest', to: DEST, esplora: ['http://fake'], vss: false, fetchFn: liar }), /not acknowledged/)
})
