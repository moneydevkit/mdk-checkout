/**
 * Read a merchant node's channel monitors from MoneyDevKit's VSS, the way ldk-node writes them
 * (vss-client-ng 0.4 + ldk-node VssStore). Everything is decrypted locally with keys from the mnemonic.
 *
 * - store id: sha256(mnemonic phrase), hex (lightning-js `derive_vss_identifier`)
 * - VSS seed: BIP32 master private key of the BIP39 seed at m/877'
 * - data key / obfuscation key: HMAC-SHA256 chain (ldk-node `derive_data_encryption_and_obfuscation_keys`)
 * - keys: V1 schema `obfuscate("ns#sub")#obfuscate(key)`, blob AAD = that full key;
 *         V0 schema `ns#sub#obfuscate(key)`, empty AAD.
 */
import { HDKey } from '@scure/bip32'
import { hmac } from '@noble/hashes/hmac.js'
import { sha256 } from '@noble/hashes/sha2.js'
import { bytesToHex, concatBytes, utf8ToBytes } from '@noble/hashes/utils.js'
import { chacha20poly1305 } from '@noble/ciphers/chacha.js'

/** Public VSS servers the SDK used per network (`MDK_VSS_URL` overrides). */
export const DEFAULT_VSS: Record<string, string | undefined> = {
  bitcoin: 'https://vss.moneydevkit.com/vss',
  signet: 'https://vss.staging.moneydevkit.com/vss',
}

/** HMAC-SHA256 with `salt` as the key, as named in ldk-node / vss-client ("hkdf"). */
const hk = (ikm: Uint8Array, salt: Uint8Array) => hmac(sha256, salt, ikm)

/** lightning-js store id: sha256 of the normalized phrase (words joined by one space). */
export function vssStoreId(normalizedMnemonic: string): string {
  return bytesToHex(sha256(utf8ToBytes(normalizedMnemonic)))
}

/** The 32-byte VSS seed ldk-node derives from the BIP39 seed (m/877'). */
export function vssSeed(bip39Seed: Uint8Array): Uint8Array {
  return HDKey.fromMasterSeed(bip39Seed).derive("m/877'").privateKey!
}

/** ldk-node: data encryption key and obfuscation master key. */
export function vssDataKeys(seed: Uint8Array): { dataKey: Uint8Array; obfuscationMasterKey: Uint8Array } {
  const prk = hk(seed, utf8ToBytes('pseudo_random_key'))
  const dataKey = hk(prk, utf8ToBytes('data_encryption_key'))
  const obfuscationMasterKey = hk(prk, concatBytes(dataKey, utf8ToBytes('obfuscation_key')))
  return { dataKey, obfuscationMasterKey }
}

const b64 = (b: Uint8Array) => Buffer.from(b).toString('base64').replace(/=+$/, '')

/** vss-client-ng KeyObfuscator: deterministic ChaCha20-Poly1305 with a synthetic, wrapped nonce. */
export class KeyObfuscator {
  private readonly obfuscationKey: Uint8Array
  private readonly hashingKey: Uint8Array

  constructor(masterKey: Uint8Array) {
    const prk = hk(masterKey, utf8ToBytes('pseudo_random_key'))
    this.obfuscationKey = hk(prk, utf8ToBytes('obfuscation_key'))
    this.hashingKey = hk(prk, concatBytes(this.obfuscationKey, utf8ToBytes('hashing_key')))
  }

  private nonce(material: Uint8Array): Uint8Array {
    const n = new Uint8Array(12)
    n.set(hk(this.hashingKey, material).subarray(0, 8), 4)
    return n
  }

  /** ciphertext(key) || tag || encrypt(nonce) || nonce_tag, base64 without padding. */
  obfuscate(key: string): string {
    const plain = utf8ToBytes(key)
    const nonce = this.nonce(plain)
    const sealed = chacha20poly1305(this.obfuscationKey, nonce).encrypt(plain) // ct || tag
    const ct = sealed.subarray(0, plain.length)
    const wrapped = chacha20poly1305(this.obfuscationKey, this.nonce(ct)).encrypt(nonce) // 12 || 16
    return b64(concatBytes(sealed, wrapped))
  }

  deobfuscate(obfuscated: string): string {
    const raw = new Uint8Array(Buffer.from(obfuscated, 'base64'))
    if (raw.length < 44) throw new Error('obfuscated key too short')
    const ct = raw.subarray(0, raw.length - 44)
    const tag = raw.subarray(raw.length - 44, raw.length - 28)
    const wrapped = raw.subarray(raw.length - 28)
    const nonce = chacha20poly1305(this.obfuscationKey, this.nonce(ct)).decrypt(wrapped)
    return new TextDecoder().decode(chacha20poly1305(this.obfuscationKey, nonce).decrypt(concatBytes(ct, tag)))
  }
}

// ---- minimal protobuf (only the fields VSS uses) ----

type Field = { n: number; v: bigint | Uint8Array }

function varint(n: bigint): number[] {
  const out: number[] = []
  do {
    let b = Number(n & 0x7fn)
    n >>= 7n
    if (n) b |= 0x80
    out.push(b)
  } while (n)
  return out
}

/** Encodes string/bytes fields (wire type 2). Exported for tests. */
export function encode(fields: [number, string | Uint8Array | undefined][]): Uint8Array {
  const out: number[] = []
  for (const [n, v] of fields) {
    if (v === undefined) continue
    const b = typeof v === 'string' ? utf8ToBytes(v) : v
    out.push(...varint(BigInt((n << 3) | 2)), ...varint(BigInt(b.length)), ...b)
  }
  return new Uint8Array(out)
}

/** Decodes varint (0) and length-delimited (2) fields. Exported for tests. */
export function decode(buf: Uint8Array): Field[] {
  const out: Field[] = []
  let i = 0
  const rv = () => {
    let r = 0n
    for (let s = 0n; ; s += 7n) {
      const b = buf[i++]
      if (b === undefined) throw new Error('truncated protobuf')
      r |= BigInt(b & 0x7f) << s
      if (!(b & 0x80)) return r
    }
  }
  while (i < buf.length) {
    const key = Number(rv())
    const wt = key & 7
    if (wt === 0) out.push({ n: key >> 3, v: rv() })
    else if (wt === 2) {
      const len = Number(rv())
      out.push({ n: key >> 3, v: buf.subarray(i, i + len) })
      i += len
    } else throw new Error(`unsupported protobuf wire type ${wt}`)
  }
  return out
}

const bytesOf = (fs: Field[], n: number) => fs.filter((f) => f.n === n).map((f) => f.v as Uint8Array)
const str = (b: Uint8Array) => new TextDecoder().decode(b)

/** Decrypts a vss-client `Storable` (ChaCha20-Poly1305) and unwraps the `PlaintextBlob` value. */
export function openStorable(storable: Uint8Array, dataKey: Uint8Array, aad: Uint8Array): Uint8Array {
  const s = decode(storable)
  const [data] = bytesOf(s, 1)
  const [meta] = bytesOf(s, 2)
  if (!data || !meta) throw new Error('bad Storable')
  const m = decode(meta)
  const [nonce] = bytesOf(m, 2)
  const [tag] = bytesOf(m, 3)
  if (nonce?.length !== 12 || tag?.length !== 16) throw new Error('bad Storable metadata')
  const blob = chacha20poly1305(dataKey, nonce, aad).decrypt(concatBytes(data, tag))
  return bytesOf(decode(blob), 1)[0] ?? new Uint8Array()
}

/** One stored object from a namespace, key already deobfuscated. */
export interface VssObject {
  namespace: string
  key: string
  value: Uint8Array
}

/** HTTP client for a VSS server (POST protobuf to /listKeyVersions and /getObject). */
export class Vss {
  private readonly obfuscator: KeyObfuscator
  private readonly dataKey: Uint8Array

  constructor(
    private readonly url: string,
    private readonly storeId: string,
    seed: Uint8Array,
    private readonly fetchFn: typeof fetch = fetch,
  ) {
    const k = vssDataKeys(seed)
    this.dataKey = k.dataKey
    this.obfuscator = new KeyObfuscator(k.obfuscationMasterKey)
  }

  private async post(path: string, body: Uint8Array): Promise<Uint8Array> {
    const headers: Record<string, string> = { 'content-type': 'application/octet-stream' }
    const res = await this.fetchFn(`${this.url.replace(/\/+$/, '')}${path}`, {
      method: 'POST',
      headers,
      body: Buffer.from(body),
      signal: AbortSignal.timeout(30_000),
    })
    const out = new Uint8Array(await res.arrayBuffer())
    if (!res.ok) {
      // VSS answers an ErrorResponse protobuf (message = field 2); proxies answer text/HTML.
      let msg: string
      try {
        msg = str(bytesOf(decode(out), 2)[0] ?? new Uint8Array())
      } catch {
        msg = str(out).slice(0, 200)
      }
      throw new Error(`VSS ${path}: HTTP ${res.status} ${msg}`)
    }
    return out
  }

  /** All raw keys starting with `prefix` (follows page tokens). */
  async listKeys(prefix: string): Promise<string[]> {
    const keys: string[] = []
    let token: string | undefined
    for (let page = 0; page < 1000; page++) {
      const res = decode(await this.post('/listKeyVersions', encode([[1, this.storeId], [2, prefix], [4, token]])))
      for (const kv of bytesOf(res, 1)) keys.push(str(bytesOf(decode(kv), 1)[0]))
      const next = bytesOf(res, 2)[0]
      token = next ? str(next) : ''
      if (!token) return keys
    }
    throw new Error(`VSS: more than 1000 pages under ${prefix}`)
  }

  /** The decrypted value stored under raw key `key`. */
  async get(key: string, aad: Uint8Array): Promise<Uint8Array> {
    const res = decode(await this.post('/getObject', encode([[1, this.storeId], [2, key]])))
    const [kv] = bytesOf(res, 2)
    if (!kv) throw new Error(`VSS: no value for ${key}`)
    return openStorable(bytesOf(decode(kv), 3)[0] ?? new Uint8Array(), this.dataKey, aad)
  }

  /**
   * Every object in `namespace` (secondary namespace ""). Reads both key schemas: V1
   * (`obf("ns#")#obf(key)`, AAD = full key) and V0 (`ns##obf(key)`, empty AAD). A store normally
   * uses one, but reading both costs one extra list call and never misses a channel.
   */
  async readNamespace(namespace: string): Promise<VssObject[]> {
    const v1Prefix = this.obfuscator.obfuscate(`${namespace}#`)
    const entries = [
      ...(await this.listKeys(`${v1Prefix}#`)).map((raw) => ({ raw, obf: raw.slice(v1Prefix.length + 1), aad: utf8ToBytes(raw) })),
      ...(await this.listKeys(`${namespace}##`)).map((raw) => ({ raw, obf: raw.slice(namespace.length + 2), aad: new Uint8Array() })),
    ]
    const out: VssObject[] = []
    for (const e of entries) {
      out.push({ namespace, key: this.obfuscator.deobfuscate(e.obf), value: await this.get(e.raw, e.aad) })
    }
    return out
  }
}
