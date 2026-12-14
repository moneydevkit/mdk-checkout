// VSS path: every expected value comes from the real Rust crates (vss-client-ng 0.4 test vectors,
// LDK KeysManager with v2_remote_key_derivation=false), via mdk-recover examples/v1_fixtures.rs.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { bytesToHex, hexToBytes, utf8ToBytes } from '@noble/hashes/utils.js'
import { secp256k1 } from '@noble/curves/secp256k1.js'
import { KeyObfuscator, openStorable, vssSeed, vssStoreId } from '../src/vss.js'
import { ldkSeed, paymentKeyV1, seedFromMnemonic } from '../src/keys.js'
import { parseMonitor } from '../src/monitor.js'
import { createHash } from 'node:crypto'

const ABANDON = 'abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about'
const seed = seedFromMnemonic(ABANDON)

test('KeyObfuscator matches vss-client-ng (its own vectors + ours)', () => {
  const ko = new KeyObfuscator(new Uint8Array(32).fill(42))
  assert.equal(ko.obfuscate('a_semi_secret_key'), 'cMoet5WTvl0nYds+VW7JPCtXUq24DtMG2dR9apAi/T5jy8eNIEyDrUAJBS4geeUuX+XGXPqlizIByOip2g')
  assert.equal(ko.obfuscate('monitors#'), 'EpF1jE8BDTe7cvCXIjQK5a7m5+nCh+3IKt7GWzm2FvK3nJJ5VngyN6I8EP2em7vs8YBNABo')
  assert.equal(ko.deobfuscate('SJN/O11NSUh04b3OxhXEt/8jcqRcQn25+wfOgnKNRCt+zAQ1aLCyKE1KEnmb+nk/uLE'), '0102_1')
  const old = new KeyObfuscator(new Uint8Array(32).fill(0xab))
  assert.equal(old.deobfuscate('nxrixRQPGawY+a9JFLThii0RgeADtEdSjh2YDgpZhBKOuw6GKr5UAIIwsQCathJlZsmuSku+RGB1/JuxFUMQGoAwa+M8tg'), 'my_storage_key_v031_compat')
})

test('Storable decrypts with the right AAD only', () => {
  const storable = hexToBytes('0a117b108a338411957414d53cd9f991cd406012320a104368614368613230506f6c7931333035120ca0a1a2a3a4a5a6a7a8a9aaab1a106e0e098749c8fe36971e882bb22d1dac')
  const dek = new Uint8Array(32).fill(9)
  assert.equal(new TextDecoder().decode(openStorable(storable, dek, utf8ToBytes('some#aad'))), 'monitor-bytes')
  // V0 stores use an empty AAD: the wrong schema must fail loudly, not return garbage.
  assert.throws(() => openStorable(storable, dek, new Uint8Array()))
})

test('VSS seed (m/877\') and store id', () => {
  assert.equal(bytesToHex(vssSeed(seed)), 'fb054b9836d0a8f90e609bcc8410ec43eb461a0411ee6928c70290888f4fa578')
  assert.equal(vssStoreId(ABANDON), createHash('sha256').update(ABANDON).digest('hex'))
})

test('per-channel v1 payment key matches LDK KeysManager (v2=false)', () => {
  const cases = [
    ['0000000000000000000000000000000000000000000000000000000000000000', '03175e85272797b3f3db3ad9f25c8761efc154e9cb064d715348e86fb871ad7e7b'],
    ['0000000000000003070707070707070707070707070707070707070707070707', '03ec27adbd5fc87dc313be5886ef070edec5f99a60220c2efb884b1e3e1cdc4d3f'],
    // chan_id > u32: LDK uses (chan_id as u32) % 2^31, i.e. the low 32 bits.
    ['00000001000000055a5a5a5a5a5a5a5a5a5a5a5a5a5a5a5a5a5a5a5a5a5a5a5a', '0317658a6d0a93f938ecd9119455fbe624338e4adc6e9ef5e95b2f0ab316d5a4b2'],
  ]
  for (const [id, point] of cases) {
    assert.equal(bytesToHex(secp256k1.getPublicKey(paymentKeyV1(ldkSeed(seed), hexToBytes(id)), true)), point)
  }
})

test('parseMonitor: sentinel, revokable-script variant, funding outpoint', () => {
  const u16 = (n: number) => [n >> 8, n & 255]
  const script = (b: number[]) => [...u16(b.length), ...b]
  const keysId = Array.from({ length: 32 }, (_, i) => i)
  const txidInternal = Array.from({ length: 32 }, (_, i) => 0xc0 + (i % 16))
  const body = (withRevokable: boolean) => [
    1, 1, ...new Array(8).fill(0), ...new Array(6).fill(0),
    ...script([0x00, 0x14, ...new Array(20).fill(1)]),
    ...(withRevokable ? [0, ...script([0x51]), ...new Array(66).fill(2)] : [1]),
    ...script([0x00, 0x14, ...new Array(20).fill(3)]),
    ...script([]),
    ...keysId, ...new Array(33).fill(4), ...txidInternal, ...u16(1),
    ...script([0x00, 0x20, ...new Array(32).fill(5)]),
    0xde, 0xad, // rest of the monitor
  ]
  for (const bytes of [body(false), [0xff, 0xff, ...body(false)], body(true)]) {
    const m = parseMonitor(new Uint8Array(bytes))
    assert.deepEqual([...m.channelKeysId], keysId)
    assert.equal(m.fundingTxid, bytesToHex(new Uint8Array(txidInternal).reverse()))
    assert.equal(m.fundingVout, 1)
  }
  assert.throws(() => parseMonitor(new Uint8Array([1, 1, 0])), /truncated/)
})

// ---- real data + a fake VSS server ----
import { readFileSync } from 'node:fs'
import { chacha20poly1305 } from '@noble/ciphers/chacha.js'
import { decode, encode, Vss, vssDataKeys } from '../src/vss.js'
import { channelV1Keys } from '../src/keys.js'

const legacy = JSON.parse(readFileSync(new URL('./fixtures/legacy-monitor.json', import.meta.url), 'utf8'))

test('REAL legacy monitor (lightning-js 0.1.60) yields the to_remote script of its real force close', () => {
  const m = parseMonitor(hexToBytes(legacy.monitor_hex))
  assert.equal(`${m.fundingTxid}_${m.fundingVout}`, legacy.vss_key)
  const lseed = ldkSeed(seedFromMnemonic(legacy.mnemonic))
  const scripts = channelV1Keys(lseed, m.channelKeysId, 'x').map((o) => bytesToHex(o.script))
  assert.ok(scripts.includes(legacy.to_remote_script_hex), 'v1 key must own the on-chain to_remote output')
})

/** In-memory VSS speaking the real protobuf API, sealing values like vss-client's StorableBuilder. */
function fakeVss(mnemonic: string, entries: { schema: 0 | 1; ns: string; key: string; value: Uint8Array }[]) {
  const s = seedFromMnemonic(mnemonic)
  const { dataKey, obfuscationMasterKey } = vssDataKeys(vssSeed(s))
  const ko = new KeyObfuscator(obfuscationMasterKey)
  const store = new Map<string, Uint8Array>()
  let n = 0
  for (const e of entries) {
    const raw = e.schema === 1 ? `${ko.obfuscate(`${e.ns}#`)}#${ko.obfuscate(e.key)}` : `${e.ns}##${ko.obfuscate(e.key)}`
    const nonce = new Uint8Array(12).fill(++n)
    const sealed = chacha20poly1305(dataKey, nonce, e.schema === 1 ? utf8ToBytes(raw) : new Uint8Array()).encrypt(encode([[1, e.value]]))
    const meta = encode([[1, 'ChaCha20Poly1305'], [2, nonce], [3, sealed.subarray(sealed.length - 16)]])
    store.set(raw, encode([[1, sealed.subarray(0, sealed.length - 16)], [2, meta]]))
  }
  const fetchFn = (async (url: string | URL | Request, init?: RequestInit) => {
    const req = decode(new Uint8Array(init!.body as Buffer))
    const field2 = new TextDecoder().decode(req.find((f) => f.n === 2)!.v as Uint8Array)
    if (String(url).endsWith('/listKeyVersions')) {
      const keys = [...store.keys()].filter((k) => k.startsWith(field2))
      return new Response(Buffer.from(encode(keys.map((k) => [1, encode([[1, k]])] as [number, Uint8Array]))))
    }
    const v = store.get(field2)
    if (!v) return new Response('', { status: 404 })
    return new Response(Buffer.from(encode([[2, encode([[1, field2], [3, v]])]])))
  }) as typeof fetch
  return { fetchFn, storeId: vssStoreId(normalizeMnemonicForTest(mnemonic)), seed: vssSeed(s) }
}
const normalizeMnemonicForTest = (m: string) => m.trim().split(/\s+/).join(' ')

test('VSS: V0 + V1 entries, spliced name, live+archived duplicate, corrupt monitor', async () => {
  const real = hexToBytes(legacy.monitor_hex)
  // Same layout, different channel_keys_id: flip one byte inside it (offset found via the parser).
  const other = real.slice()
  const idOffset = Buffer.from(real).indexOf(Buffer.from(parseMonitor(real).channelKeysId))
  other[idOffset + 31] ^= 0xff
  const { fetchFn, storeId, seed } = fakeVss(legacy.mnemonic, [
    { schema: 1, ns: 'monitors', key: 'ff'.repeat(32) + '_0', value: real }, // spliced: name != parsed outpoint
    { schema: 1, ns: 'archived_monitors', key: legacy.vss_key, value: real }, // same channel, archived copy
    { schema: 0, ns: 'monitors', key: 'aa'.repeat(32) + '_1', value: other }, // old schema in the same store
    { schema: 1, ns: 'monitors', key: 'bb'.repeat(32) + '_2', value: new Uint8Array([1, 1, 0]) }, // corrupt
  ])
  const vss = new Vss('http://fake', storeId, seed, fetchFn)
  const live = await vss.readNamespace('monitors')
  assert.deepEqual(live.map((o) => o.key).sort(), ['aa'.repeat(32) + '_1', 'bb'.repeat(32) + '_2', 'ff'.repeat(32) + '_0'])

  const { recover } = await import('../src/recover.js')
  const noCoins = (async (url: string | URL | Request, init?: RequestInit) => {
    const u = String(url)
    if (u.startsWith('http://fake')) return fetchFn(url, init)
    if (u.includes('/fee-estimates')) return new Response('{"6": 2}')
    return new Response('[]')
  }) as typeof fetch
  const r = await recover({ mnemonic: legacy.mnemonic, network: 'regtest', esplora: ['http://chain'], vss: { url: 'http://fake' }, dryRun: true, fetchFn: noCoins })
  assert.ok(r.vss && 'channels' in r.vss)
  assert.equal(r.vss.channels, 2) // real (deduped across live/archived) + other
  assert.equal(r.vss.unreadable.length, 1)
  assert.match(r.vss.unreadable[0], /bbbb/)
})
