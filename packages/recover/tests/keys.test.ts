// Derivation must match the Rust tool, which is cross-checked against LDK's KeysManager
// (possible_v2_counterparty_closed_balance_spks, node id) and the BIP84 spec vectors.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { bytesToHex } from '@noble/hashes/utils.js'
import { bip84, bip84PublicDescriptor, ldkSeed, nodeId, seedFromMnemonic, staticPaymentKeys } from '../src/keys.js'

const fx = JSON.parse(readFileSync(new URL('./fixtures/abandon.json', import.meta.url), 'utf8'))
const ABANDON = 'abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about'
const seed = seedFromMnemonic(ABANDON)

test('all 2000 force-close scripts match LDK (via Rust fixture)', () => {
  const ours = staticPaymentKeys(ldkSeed(seed)).map((o) => bytesToHex(o.script))
  assert.equal(ours.length, 2000)
  assert.deepEqual(ours, fx.static_spks)
})

test('BIP84 scripts, node id and public descriptor match per network', () => {
  for (const net of ['bitcoin', 'regtest'] as const) {
    const ours = bip84(seed, net, 3).map((o) => `${o.label}:${bytesToHex(o.script)}`)
    assert.deepEqual(ours, fx[net].bip84)
    assert.equal(nodeId(seed), fx[net].node_id) // node id does not depend on the network
    assert.equal(bip84PublicDescriptor(seed, net), fx[net].descriptor)
  }
})

test('BIP84 spec vector: first address of the abandon mnemonic', () => {
  // bc1qcr8te4kr609gcawutmrza0j4xv80jy8z306fyu = 0014c0cebcd6c3d3ca8c75dc5ec62ebe55330ef910e2
  assert.equal(bytesToHex(bip84(seed, 'bitcoin', 1)[0].script), '0014c0cebcd6c3d3ca8c75dc5ec62ebe55330ef910e2')
})

test('mnemonic: whitespace and case are normalized, bad words rejected', () => {
  const messy = `  ${ABANDON.toUpperCase().replace(/ /g, '   ')}\n`
  assert.deepEqual(seedFromMnemonic(messy), seed)
  assert.throws(() => seedFromMnemonic('abandon abandon'), /invalid mnemonic/)
  assert.throws(() => seedFromMnemonic(ABANDON.replace('about', 'abandon')), /invalid mnemonic/) // bad checksum
})
