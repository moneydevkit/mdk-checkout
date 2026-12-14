/**
 * Reads the start of a serialized LDK ChannelMonitor (`write_chanmon_internal`, unchanged from the
 * LDK used by the first lightning-js releases up to 0.2.9) far enough to get `channel_keys_id`
 * and the funding outpoint.
 */
import { bytesToHex } from '@noble/hashes/utils.js'

/** What we need from a monitor. */
export interface MonitorInfo {
  channelKeysId: Uint8Array
  /** Funding outpoint, txid in display (reversed) hex. */
  fundingTxid: string
  fundingVout: number
}

/** `MONITOR_UPDATING_PERSISTER_PREPEND_SENTINEL`: ldk-node's persister prefixes monitors with it. */
const SENTINEL = [0xff, 0xff]

export function parseMonitor(bytes: Uint8Array): MonitorInfo {
  let i = bytes[0] === SENTINEL[0] && bytes[1] === SENTINEL[1] ? 2 : 0
  const need = (n: number) => {
    if (i + n > bytes.length) throw new Error('monitor truncated')
  }
  const skip = (n: number) => {
    need(n)
    i += n
  }
  const take = (n: number) => {
    need(n)
    return bytes.subarray(i, (i += n))
  }
  const u16 = () => {
    const b = take(2)
    return (b[0] << 8) | b[1]
  }
  const script = () => take(u16())

  // write_ver_prefix!: (SERIALIZATION_VERSION, MIN_SERIALIZATION_VERSION). LDK refuses to read data
  // whose minimum reader version is above its own; this layout is the one for minimum version 1.
  if (bytes[i] < 1 || bytes[i + 1] !== 1) throw new Error(`unsupported ChannelMonitor version ${bytes[i]}/${bytes[i + 1]}`)
  skip(2) // SERIALIZATION_VERSION, MIN_SERIALIZATION_VERSION
  skip(8) // latest_update_id
  skip(6) // commitment number obscure factor (U48)
  script() // destination_script
  const flag = take(1)[0]
  if (flag === 0) {
    script() // broadcasted holder revokable script
    skip(33 + 33) // its pubkey + revocation key
  } else if (flag !== 1) throw new Error('not a ChannelMonitor (bad revokable script flag)')
  script() // counterparty_payment_script
  script() // shutdown_script (empty when none)
  const channelKeysId = take(32).slice()
  skip(33) // holder_revocation_basepoint
  const txid = take(32).slice().reverse()
  const fundingVout = u16()
  const fundingScript = script()
  if (fundingScript.length !== 34 || fundingScript[0] !== 0x00 || fundingScript[1] !== 0x20) {
    throw new Error('not a ChannelMonitor (funding script is not P2WSH)')
  }
  return { channelKeysId, fundingTxid: bytesToHex(txid), fundingVout }
}
