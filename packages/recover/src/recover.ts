/** Scan everything a merchant mnemonic can own and sweep it to one address. */
import { bip84Range, channelV1Keys, ldkSeed, nodeId, normalizeMnemonic, seedFromMnemonic, staticPaymentKeys, type Network, type Owned } from './keys.js'
import { DEFAULT_VSS, Vss, vssSeed, vssStoreId } from './vss.js'
import { parseMonitor } from './monitor.js'
import { Esplora, type Utxo } from './esplora.js'
import { Electrum } from './electrum.js'
import { buildSweep, type Found } from './sweep.js'
import * as btc from '@scure/btc-signer'
import { bytesToHex } from '@noble/hashes/utils.js'
import { NETWORKS } from './keys.js'

/** Where coins are looked up and the sweep is broadcast: an Electrum or an Esplora server. */
export interface Backend {
  scan(scripts: Uint8Array[]): Promise<Utxo[][]>
  used(scripts: Uint8Array[]): Promise<boolean[]>
  feeRate(target?: number): Promise<number>
  broadcast(txHex: string): Promise<string>
}

/**
 * Public servers used when none is given. Mainnet uses Electrum: public Esplora APIs rate-limit
 * a 2200-script scan (blockstream.info answers 429 after ~20 req/s), Electrum batches do it in ~2s.
 */
export const DEFAULT_SERVER: Record<Network, { electrum?: string; esplora?: string[] }> = {
  bitcoin: { electrum: 'ssl://electrum.blockstream.info:50002' },
  testnet: { electrum: 'ssl://electrum.blockstream.info:60002' },
  signet: { esplora: ['https://mutinynet.com/api'] },
  regtest: {},
}

/** Server selection: `electrum` wins over `esplora`; neither given means the network default. */
export interface ServerOptions {
  /** ssl://host:port or tcp://host:port */
  electrum?: string
  /** Esplora base URL(s), e.g. https://blockstream.info/api */
  esplora?: string[]
  /** Injected for tests (Esplora only). */
  fetchFn?: typeof fetch
}

/** Test/regtest hook (`MDK_RECOVER_SERVER`, not documented): ssl:// or tcp:// = Electrum, else Esplora. */
export function serverFromEnv(value: string | undefined): ServerOptions {
  const v = value?.trim()
  if (!v) return {}
  return /^(ssl|tcp):\/\//.test(v) ? { electrum: v } : { esplora: [v] }
}

/** Builds the backend for a network; returns it with a printable name. */
export function backendFor(network: Network, o: ServerOptions = {}): { backend: Backend; name: string } {
  const pick = o.electrum || o.esplora?.length ? { electrum: o.electrum, esplora: o.esplora } : DEFAULT_SERVER[network]
  if (pick.electrum) return { backend: new Electrum(pick.electrum), name: pick.electrum }
  if (pick.esplora?.length) return { backend: new Esplora(pick.esplora, o.fetchFn), name: pick.esplora.join(', ') }
  throw new Error(`no default server for ${network}; pass an Electrum or Esplora URL`)
}

/** Inputs for {@link recover}. */
export interface RecoverOptions extends ServerOptions {
  /** MDK_MNEMONIC (12 or 24 words). Never logged. */
  mnemonic: string
  network: Network
  /** Destination address. Required unless dryRun. */
  to?: string
  /** Scan and build, but do not broadcast. */
  dryRun?: boolean
  /**
   * Second step: read the node's channel monitors from VSS to find force-closed channels with
   * per-channel keys (older SDKs). Default: the moneydevkit VSS for the network. `false` skips it.
   */
  vss?: { url?: string } | false
  /** Progress lines (no secrets). */
  log?: (line: string) => void
}

/** What was found and what happened. Contains no secrets. */
export interface RecoverResult {
  nodeId: string
  scanned: number
  found: { outpoint: string; value: number; label: string; confirmed: boolean }[]
  total: number
  skippedUnconfirmed: number
  fee?: number
  sent?: number
  feeRate?: number
  txid?: string
  /** Signed sweep (hex). Present once a sweep was built, also on dry runs; not secret. */
  hex?: string
  broadcast: boolean
  /** Coins already at the destination (not swept again). */
  atDestination: number
  /** Coins worth less than the fee to spend them (left alone). */
  uneconomic: number
  /** VSS step: channels read (and monitors it could not use), or why it was skipped/failed. */
  vss?: { channels: number; url: string; unreadable: string[] } | { skipped: string } | { error: string }
}

/** A server fee estimate above this (sat/vB) is treated as wrong and capped. */
const MAX_FEE_RATE = 50
/** A sweep whose fee is above this share of the amount is refused: better to wait for lower fees. */
const MAX_FEE_SHARE = 0.25
/** BIP84 discovery stops after this many unused addresses in a row (BDK looks ahead 25). */
const GAP = 100

/** BIP84 keys that were ever used, found by walking each chain until GAP unused in a row. */
async function usedWalletKeys(seed: Uint8Array, network: Network, backend: Backend): Promise<{ keys: Owned[]; checked: number }> {
  const keys: Owned[] = []
  let checked = 0
  for (const chain of [0, 1] as const) {
    let lastUsed = -1
    for (let start = 0; start <= lastUsed + GAP; start += GAP) {
      const batch = bip84Range(seed, network, chain, start, GAP)
      const used = await backend.used(batch.map((o) => o.script))
      checked += batch.length
      used.forEach((u, i) => {
        if (!u) return
        keys.push(batch[i])
        lastUsed = start + i
      })
    }
  }
  return { keys, checked }
}

/** Accepts MDK_NETWORK values ("mainnet", "signet", ...) as well as bitcoin-style names. */
export function parseNetwork(value: string | undefined): Network {
  const v = (value ?? 'mainnet').toLowerCase()
  if (v === 'mainnet' || v === 'bitcoin') return 'bitcoin'
  if (v === 'testnet' || v === 'signet' || v === 'regtest') return v
  if (v === 'mutinynet') return 'signet'
  throw new Error(`unknown network "${value}"`)
}

/** Finds every coin the mnemonic owns and, unless dryRun, sweeps all of it to `to`. */
export async function recover(opts: RecoverOptions): Promise<RecoverResult> {
  const log = opts.log ?? (() => {})
  const seed = seedFromMnemonic(opts.mnemonic)
  const { backend, name } = backendFor(opts.network, opts)
  const id = nodeId(seed)
  const scan = async (owned: Owned[]) =>
    (await backend.scan(owned.map((o) => o.script))).flatMap((utxos, i) => utxos.map((utxo) => ({ utxo, owner: owned[i] })))
  const destScript = opts.to ? btc.OutScript.encode(btc.Address(NETWORKS[opts.network]).decode(opts.to)) : undefined

  // Step 1 (cheap): everything the mnemonic alone can derive: the used part of the BIP84 wallet,
  // and all 2000 static force-close scripts.
  log(`node ${id}: scanning on ${name}`)
  const wallet = await usedWalletKeys(seed, opts.network, backend)
  const owned = [...wallet.keys, ...staticPaymentKeys(ldkSeed(seed))]
  log(`  ${wallet.keys.length} used wallet addresses (${wallet.checked} checked), ${owned.length - wallet.keys.length} force-close scripts`)
  const perScript = await scan(owned)

  // Step 2 (expensive): per-channel keys from the channel monitors stored in VSS.
  const vssUrl = opts.vss === false ? undefined : (opts.vss?.url ?? DEFAULT_VSS[opts.network])
  let vssInfo: RecoverResult['vss'] = { skipped: opts.vss === false ? 'disabled' : `no VSS URL for ${opts.network}` }
  if (vssUrl) {
    try {
      const { owned: fromVss, channels, unreadable } = await channelKeysFromVss(
        opts.mnemonic, seed, vssUrl, log, opts.fetchFn,
      )
      log(`VSS: ${channels} channels, scanning their force-close scripts`)
      perScript.push(...(await scan(fromVss)))
      vssInfo = { channels, url: vssUrl, unreadable }
    } catch (e) {
      vssInfo = { error: e instanceof Error ? e.message : String(e) }
      log(`VSS step failed (continuing with step 1 results): ${vssInfo.error}`)
    }
  }

  const quoted = await backend.feeRate(6)
  if (quoted > MAX_FEE_RATE) log(`  server quoted ${quoted} sat/vB; capped at ${MAX_FEE_RATE}`)
  const feeRate = Math.min(quoted, MAX_FEE_RATE)
  const usable: Found[] = []
  const seen = new Set<string>()
  let skippedUnconfirmed = 0
  let atDestination = 0
  let uneconomic = 0
  for (const f of perScript) {
    const op = `${f.utxo.txid}:${f.utxo.vout}`
    if (seen.has(op)) continue // e.g. a monitor present both live and archived
    seen.add(op)
    if (destScript && bytesToHex(f.owner.script) === bytesToHex(destScript)) {
      atDestination += f.utxo.value // a destination inside this wallet must not be swept again and again
      continue
    }
    if (f.utxo.value <= Math.ceil((f.owner.kind === 'anchor' ? 70 : 68) * feeRate)) {
      uneconomic += f.utxo.value
      continue
    }
    if (f.utxo.confirmed) usable.push(f)
    else skippedUnconfirmed += f.utxo.value
  }
  const result: RecoverResult = {
    nodeId: id,
    scanned: wallet.checked + owned.length - wallet.keys.length,
    found: usable.map((f) => ({
      outpoint: `${f.utxo.txid}:${f.utxo.vout}`,
      value: f.utxo.value,
      label: f.owner.label,
      confirmed: f.utxo.confirmed,
    })),
    total: usable.reduce((s, f) => s + f.utxo.value, 0),
    skippedUnconfirmed,
    atDestination,
    uneconomic,
    broadcast: false,
    vss: vssInfo,
  }
  for (const f of result.found) log(`  found ${f.value} sats at ${f.outpoint} (${f.label})`)
  if (skippedUnconfirmed) log(`  skipped ${skippedUnconfirmed} unconfirmed sats; run again after they confirm`)
  if (atDestination) log(`  ${atDestination} sats already at the destination address`)
  if (uneconomic) log(`  left ${uneconomic} sats in coins worth less than their fee at ${feeRate} sat/vB`)
  if (usable.length === 0) return result
  if (!opts.to) {
    if (opts.dryRun) return result
    throw new Error('a destination address is required')
  }

  const sweep = buildSweep(usable, opts.to, opts.network, feeRate)
  if (sweep.fee > result.total * MAX_FEE_SHARE) {
    throw new Error(`network fees are high right now: ${sweep.fee} sats would be over ${MAX_FEE_SHARE * 100}% of ${result.total}. Try again later.`)
  }
  Object.assign(result, { fee: sweep.fee, sent: sweep.sent, feeRate, txid: sweep.txid, hex: sweep.hex })
  log(`sweep ${result.total} sats -> ${sweep.sent} to ${opts.to} (fee ${sweep.fee}, ${feeRate} sat/vB)`)
  if (opts.dryRun) return result
  await broadcastChecked(backend, sweep.hex, sweep.txid)
  result.broadcast = true
  log(`broadcast ${result.txid}`)
  return result
}

/** Broadcasts and requires the server to acknowledge the txid we computed. */
export async function broadcastChecked(backend: Backend, hex: string, txid: string): Promise<void> {
  const ack = (await backend.broadcast(hex)).trim()
  if (ack !== txid) throw new Error(`broadcast not acknowledged (server said: ${ack.slice(0, 200)})`)
}

/**
 * Reads every (also archived) channel monitor from VSS and derives its v1 force-close scripts.
 * A monitor that can't be parsed is reported, never fatal: other channels still get recovered.
 */
async function channelKeysFromVss(
  mnemonic: string,
  seed: Uint8Array,
  url: string,
  log: (l: string) => void,
  fetchFn?: typeof fetch,
): Promise<{ owned: Owned[]; channels: number; unreadable: string[] }> {
  const vss = new Vss(url, vssStoreId(normalizeMnemonic(mnemonic)), vssSeed(seed), fetchFn)
  log(`VSS: reading channel monitors from ${url}`)
  const objects = [...(await vss.readNamespace('monitors')), ...(await vss.readNamespace('archived_monitors'))]
  const ldk = ldkSeed(seed)
  const byKeysId = new Map<string, Owned[]>()
  const unreadable: string[] = []
  for (const o of objects) {
    try {
      const m = parseMonitor(o.value)
      // The stored name is the FIRST funding outpoint; after a splice the parsed one differs. Fine:
      // channel_keys_id (and so the payment key) survives splices.
      const id = bytesToHex(m.channelKeysId)
      if (!byKeysId.has(id)) byKeysId.set(id, channelV1Keys(ldk, m.channelKeysId, `channel/${o.key}`))
    } catch (e) {
      unreadable.push(`${o.namespace}/${o.key}: ${e instanceof Error ? e.message : String(e)}`)
      log(`VSS: could not read monitor ${o.namespace}/${o.key}`)
    }
  }
  return { owned: [...byKeysId.values()].flat(), channels: byKeysId.size, unreadable }
}
