/**
 * Every key a MoneyDevKit merchant node can receive on-chain funds to, derived from its mnemonic.
 *
 * Matches @moneydevkit/lightning-js (ldk-node):
 * - On-chain wallet: BIP84 from the BIP39 seed, no passphrase. Cooperative closes and the
 *   node's own sweeps land here, so any standard wallet that imports the mnemonic sees them.
 * - Force closes by the LSP: LDK `KeysManager` with v2 remote key derivation pays one of 1000
 *   static keys at `m/8'/i'` of the KeysManager master (seed = BIP32 master private key of the
 *   BIP39 seed), as P2WPKH (static_remote_key channels) or P2WSH `<key> CHECKSIGVERIFY 1 CSV`
 *   (anchor channels). Channels opened by lightning-js before 2026-01-22 (no v2 derivation)
 *   pay a per-channel key and are NOT found here.
 */
import { HDKey } from '@scure/bip32'
import { mnemonicToSeedSync, validateMnemonic } from '@scure/bip39'
import { wordlist } from '@scure/bip39/wordlists/english.js'
import { sha256 } from '@noble/hashes/sha2.js'
import { bytesToHex, concatBytes, utf8ToBytes } from '@noble/hashes/utils.js'
import { secp256k1 } from '@noble/curves/secp256k1.js'
import * as btc from '@scure/btc-signer'

export type Network = 'bitcoin' | 'testnet' | 'signet' | 'regtest'

/** Same as `lightning::sign::STATIC_PAYMENT_KEY_COUNT`. */
export const STATIC_PAYMENT_KEY_COUNT = 1000
const STATIC_PAYMENT_KEY_INDEX = 8
const H = 0x80000000

const TESTNET_VERSIONS = { private: 0x04358394, public: 0x043587cf }

export const NETWORKS: Record<Network, typeof btc.NETWORK> = {
  bitcoin: btc.NETWORK,
  testnet: btc.TEST_NETWORK,
  signet: btc.TEST_NETWORK,
  regtest: { ...btc.TEST_NETWORK, bech32: 'bcrt' },
}

export type Kind = 'p2wpkh' | 'anchor'

export interface Owned {
  /** scriptPubKey funds are locked to. */
  script: Uint8Array
  privateKey: Uint8Array
  publicKey: Uint8Array
  kind: Kind
  /** P2WSH witness script, anchor outputs only. */
  witnessScript?: Uint8Array
  /** Where the key comes from, e.g. "bip84/0/3" or "static/417/anchor". No secrets. */
  label: string
}

/** Canonical phrase: lowercase words joined by one space. Throws on an invalid mnemonic. */
export function normalizeMnemonic(mnemonic: string): string {
  const words = mnemonic.trim().replace(/\s+/g, ' ').toLowerCase()
  if (!validateMnemonic(words, wordlist)) throw new Error('invalid mnemonic (expected 12 or 24 BIP39 words)')
  return words
}

/** Accepts the MDK_MNEMONIC env value (12 or 24 words). Throws on an invalid mnemonic. */
export function seedFromMnemonic(mnemonic: string): Uint8Array {
  return mnemonicToSeedSync(normalizeMnemonic(mnemonic), '')
}

/** The 32-byte seed ldk-node hands to `KeysManager::new` (network does not matter for BIP32 keys). */
export function ldkSeed(bip39Seed: Uint8Array): Uint8Array {
  const pk = HDKey.fromMasterSeed(bip39Seed).privateKey
  if (!pk) throw new Error('no master private key')
  return pk
}

function p2wpkhOwned(key: HDKey, label: string): Owned {
  return {
    script: btc.p2wpkh(key.publicKey!).script,
    privateKey: key.privateKey!,
    publicKey: key.publicKey!,
    kind: 'p2wpkh',
    label,
  }
}

/** `<key> OP_CHECKSIGVERIFY 1 OP_CHECKSEQUENCEVERIFY`, LDK's anchor-channel to_remote script. */
export function anchorToRemoteScript(publicKey: Uint8Array): Uint8Array {
  return btc.Script.encode([publicKey, 'CHECKSIGVERIFY', 1, 'CHECKSEQUENCEVERIFY'])
}

export function p2wshScript(witnessScript: Uint8Array): Uint8Array {
  return new Uint8Array([0x00, 0x20, ...sha256(witnessScript)])
}

/** BIP84 keys m/84'/coin'/0'/chain/i for i in [start, start+count). chain 0 = receive, 1 = change. */
export function bip84Range(bip39Seed: Uint8Array, network: Network, chain: 0 | 1, start: number, count: number): Owned[] {
  const coin = network === 'bitcoin' ? 0 : 1
  const account = HDKey.fromMasterSeed(bip39Seed).derive(`m/84'/${coin}'/0'/${chain}`)
  return Array.from({ length: count }, (_, k) => p2wpkhOwned(account.deriveChild(start + k), `bip84/${chain}/${start + k}`))
}

/** The first `gap` receive and change keys. */
export function bip84(bip39Seed: Uint8Array, network: Network, gap: number): Owned[] {
  return [...bip84Range(bip39Seed, network, 0, 0, gap), ...bip84Range(bip39Seed, network, 1, 0, gap)]
}

export function staticPaymentKeys(ldkSeedBytes: Uint8Array): Owned[] {
  const root = HDKey.fromMasterSeed(ldkSeedBytes).deriveChild(H + STATIC_PAYMENT_KEY_INDEX)
  const out: Owned[] = []
  for (let i = 0; i < STATIC_PAYMENT_KEY_COUNT; i++) {
    const key = root.deriveChild(H + i)
    out.push(p2wpkhOwned(key, `static/${i}/p2wpkh`))
    const ws = anchorToRemoteScript(key.publicKey!)
    out.push({
      script: p2wshScript(ws),
      privateKey: key.privateKey!,
      publicKey: key.publicKey!,
      kind: 'anchor',
      witnessScript: ws,
      label: `static/${i}/anchor`,
    })
  }
  return out
}

/**
 * LDK's per-channel payment key (`payment_key_v1` in `KeysManager::derive_channel_keys`). Channels
 * opened without v2 remote key derivation pay force-close funds to it. Needs `channel_keys_id`,
 * which only the node's stored channel monitor knows.
 */
export function paymentKeyV1(ldkSeedBytes: Uint8Array, channelKeysId: Uint8Array): Uint8Array {
  const chanId = new DataView(channelKeysId.buffer, channelKeysId.byteOffset, 8).getUint32(4) // low 32 bits of the BE u64
  const child = HDKey.fromMasterSeed(ldkSeedBytes).deriveChild(H + 3).deriveChild(H + (chanId % H)).privateKey!
  const seed = sha256(concatBytes(channelKeysId, ldkSeedBytes, child))
  const step = (prev: Uint8Array, info: string) => sha256(concatBytes(seed, prev, utf8ToBytes(info)))
  const commitmentSeed = sha256(concatBytes(seed, utf8ToBytes('commitment seed')))
  const funding = step(commitmentSeed, 'funding key')
  const revocation = step(funding, 'revocation base key')
  return step(revocation, 'payment key')
}

/** Both force-close script forms of one channel's v1 payment key. */
export function channelV1Keys(ldkSeedBytes: Uint8Array, channelKeysId: Uint8Array, label: string): Owned[] {
  const privateKey = paymentKeyV1(ldkSeedBytes, channelKeysId)
  const publicKey = secp256k1.getPublicKey(privateKey, true)
  const ws = anchorToRemoteScript(publicKey)
  return [
    { script: btc.p2wpkh(publicKey).script, privateKey, publicKey, kind: 'p2wpkh', label: `${label}/v1/p2wpkh` },
    { script: p2wshScript(ws), privateKey, publicKey, kind: 'anchor', witnessScript: ws, label: `${label}/v1/anchor` },
  ]
}


/** Lightning node id (KeysManager node secret m/0'), hex. Public. */
export function nodeId(bip39Seed: Uint8Array): string {
  return bytesToHex(HDKey.fromMasterSeed(ldkSeed(bip39Seed)).deriveChild(H).publicKey!)
}

/** Public BIP84 receive descriptor, safe to share: wpkh([fp/84h/ch/0h]xpub/0/*). */
export function bip84PublicDescriptor(bip39Seed: Uint8Array, network: Network): string {
  const coin = network === 'bitcoin' ? 0 : 1
  const root = HDKey.fromMasterSeed(bip39Seed, network === 'bitcoin' ? undefined : TESTNET_VERSIONS)
  const account = root.derive(`m/84'/${coin}'/0'`)
  const fp = root.fingerprint.toString(16).padStart(8, '0')
  return `wpkh([${fp}/84h/${coin}h/0h]${account.publicExtendedKey}/0/*)`
}
