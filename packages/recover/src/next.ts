/**
 * Next.js App Router route for apps whose MDK_MNEMONIC only lives on the server (e.g. a Vercel
 * "sensitive" variable). Funds can only go to MDK_RECOVERY_ADDRESS, set by the merchant in env:
 * the request never chooses the destination, so calling the route can't send funds anywhere else.
 *
 *   // app/api/mdk-recover/route.ts
 *   export { GET, POST } from '@moneydevkit/recover/next'
 *   export const maxDuration = 60 // a mainnet run takes ~10 s
 *
 *   GET  /api/mdk-recover?confirm=<address>    -> what can be recovered (no broadcast)
 *   POST /api/mdk-recover?confirm=<address>    -> sweep to MDK_RECOVERY_ADDRESS
 *
 * Both need `confirm` = MDK_RECOVERY_ADDRESS, so a stranger can neither start scans nor read
 * balances. Responses carry totals only: no outpoints, node id or signed transaction.
 */
import { parseNetwork, recover, serverFromEnv, type RecoverResult } from './recover.js'

/** Settings read from process.env on every request. */
interface RouteEnv {
  mnemonic?: string
  network: string | undefined
  address?: string
  server: string | undefined
  vss: { url?: string }
}

function readEnv(): RouteEnv {
  return {
    mnemonic: process.env.MDK_MNEMONIC,
    network: process.env.MDK_NETWORK,
    address: process.env.MDK_RECOVERY_ADDRESS?.trim(),
    server: process.env.MDK_RECOVER_SERVER,
    vss: { url: process.env.MDK_VSS_URL?.trim() || undefined },
  }
}

function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body, null, 2), { status, headers: { 'content-type': 'application/json' } })
}

/** Totals only: the full result (outpoints, node id, signed tx) would leak to anyone with the URL. */
function summary(r: RecoverResult) {
  return {
    total: r.total,
    coins: r.found.length,
    fee: r.fee,
    sent: r.sent,
    feeRate: r.feeRate,
    txid: r.broadcast ? r.txid : undefined,
    broadcast: r.broadcast,
    skippedUnconfirmed: r.skippedUnconfirmed,
    atDestination: r.atDestination,
    uneconomic: r.uneconomic,
    vss: r.vss && 'unreadable' in r.vss ? { channels: r.vss.channels, unreadable: r.vss.unreadable.length } : r.vss,
  }
}

/** Shared by GET (dry run) and POST (sweep). */
async function handle(request: Request, dryRun: boolean): Promise<Response> {
  const e = readEnv()
  if (!e.mnemonic) return json(500, { error: 'MDK_MNEMONIC is not set on this deployment' })
  if (!e.address) return json(400, { error: 'set MDK_RECOVERY_ADDRESS (your own bitcoin address) and redeploy' })
  const confirm = new URL(request.url).searchParams.get('confirm')?.trim()
  if (confirm !== e.address) return json(403, { error: 'add ?confirm=<MDK_RECOVERY_ADDRESS>' })
  try {
    const r = await recover({
      mnemonic: e.mnemonic,
      network: parseNetwork(e.network),
      to: e.address,
      ...serverFromEnv(e.server),
      vss: e.vss,
      dryRun,
      // Progress (outpoints, labels, node id; never keys) goes to the server log, which only the
      // project owner sees. The HTTP response stays totals-only.
      log: (l) => console.log(`[mdk-recover] ${l}`),
    })
    return json(200, summary(r))
  } catch (err) {
    return json(500, { error: err instanceof Error ? err.message : String(err) })
  }
}

/** GET ?confirm=<MDK_RECOVERY_ADDRESS>: scan and report what would be swept. Never broadcasts. */
export async function GET(request: Request): Promise<Response> {
  return handle(request, true)
}

/** POST ?confirm=<MDK_RECOVERY_ADDRESS>: sweep everything to MDK_RECOVERY_ADDRESS. */
export async function POST(request: Request): Promise<Response> {
  return handle(request, false)
}
