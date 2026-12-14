/** Build and sign one transaction that sends every found coin to a single address. */
import * as btc from '@scure/btc-signer'
import { secp256k1 } from '@noble/curves/secp256k1.js'
import { hash160 } from '@scure/btc-signer/utils.js'
import { NETWORKS, type Network, type Owned } from './keys.js'
import type { Utxo } from './esplora.js'

/** Dust limit that is safe for every output type. */
export const DUST = 546

/** A coin to sweep and the key that owns it. */
export interface Found {
  utxo: Utxo
  owner: Owned
}

/** The signed sweep. */
export interface Sweep {
  hex: string
  txid: string
  fee: number
  sent: number
  vbytes: number
}

/** vbytes: ~11 overhead + one output (<= 43 for P2TR/P2WSH) + 68 per P2WPKH input, 70 per anchor input. */
export function estimateVbytes(found: Found[], destScript: Uint8Array): number {
  return 11 + 9 + destScript.length + found.reduce((s, f) => s + (f.owner.kind === 'anchor' ? 70 : 68), 0)
}

/** BIP143 scriptCode for a P2WPKH input. */
function p2wpkhScriptCode(publicKey: Uint8Array): Uint8Array {
  return btc.Script.encode(['DUP', 'HASH160', hash160(publicKey), 'EQUALVERIFY', 'CHECKSIG'])
}

/** Builds and signs the sweep. Throws if nothing is left above dust after the fee. */
export function buildSweep(found: Found[], to: string, network: Network, feeRate: number): Sweep {
  if (found.length === 0) throw new Error('nothing to sweep')
  const net = NETWORKS[network]
  const destScript = btc.OutScript.encode(btc.Address(net).decode(to))
  const total = found.reduce((s, f) => s + f.utxo.value, 0)
  const vbytes = estimateVbytes(found, destScript)
  const fee = Math.ceil(vbytes * feeRate)
  if (total <= fee + DUST) throw new Error(`${total} sats found, fee ${fee}: nothing left above dust`)

  // version 2: the anchor inputs use OP_CHECKSEQUENCEVERIFY (relative lock of 1 block).
  const tx = new btc.Transaction({ version: 2, allowUnknownInputs: true, allowUnknownOutputs: true })
  for (const f of found) {
    tx.addInput({
      txid: f.utxo.txid,
      index: f.utxo.vout,
      witnessUtxo: { script: f.owner.script, amount: BigInt(f.utxo.value) },
      sequence: f.owner.kind === 'anchor' ? 1 : 0xfffffffd,
    })
  }
  tx.addOutput({ script: destScript, amount: BigInt(total - fee) })

  // Sign by hand: btc-signer does not know LDK's anchor to_remote script.
  found.forEach((f, i) => {
    const scriptCode = f.owner.kind === 'anchor' ? f.owner.witnessScript! : p2wpkhScriptCode(f.owner.publicKey)
    const hash = tx.preimageWitnessV0(i, scriptCode, btc.SigHash.ALL, BigInt(f.utxo.value))
    const der = secp256k1.sign(hash, f.owner.privateKey, { prehash: false, lowS: true, format: 'der' })
    const sig = new Uint8Array([...der, btc.SigHash.ALL])
    const witness = f.owner.kind === 'anchor' ? [sig, f.owner.witnessScript!] : [sig, f.owner.publicKey]
    tx.updateInput(i, { finalScriptWitness: witness }, true)
  })
  return { hex: tx.hex, txid: tx.id, fee, sent: total - fee, vbytes }
}
