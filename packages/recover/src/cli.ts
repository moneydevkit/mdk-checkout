#!/usr/bin/env node
/**
 * mdk-recover: sweep a moneydevkit node's on-chain funds to an address you own.
 *
 *   npx @moneydevkit/recover --to bc1q...     # reads MDK_MNEMONIC from env, .env.local or .env
 */
import { parseArgs } from 'node:util'
import { createInterface } from 'node:readline/promises'
import { loadEnv } from './env.js'
import { backendFor, broadcastChecked, parseNetwork, recover, serverFromEnv } from './recover.js'

const HELP = `Usage: npx @moneydevkit/recover [--to <address>] [--dry-run] [--yes]

Finds every bitcoin your moneydevkit node can still claim and sends all of it to <address>.
Run it in the folder of your app: MDK_MNEMONIC is read from the environment, .env.local or .env.
The mnemonic never leaves this machine: keys are derived and the transaction signed locally.

  --to <address>   where to send the funds (or MDK_RECOVERY_ADDRESS)
  --dry-run        only show what would be recovered
  --yes            do not ask for confirmation`

/** Entry point; returns the process exit code (0 done/nothing, 1 error, 2 incomplete, 3 unconfirmed). */
export async function main(argv = process.argv.slice(2)): Promise<number> {
  const { values } = parseArgs({
    args: argv,
    options: {
      to: { type: 'string' },
      'dry-run': { type: 'boolean' },
      yes: { type: 'boolean' },
      help: { type: 'boolean', short: 'h' },
    },
  })
  if (values.help) {
    console.log(HELP)
    return 0
  }
  const { env, sources } = loadEnv(process.cwd())
  const mnemonic = env.MDK_MNEMONIC
  if (!mnemonic) {
    console.error('MDK_MNEMONIC not found in the environment, .env.local or .env.')
    console.error('If it only exists on Vercel as a sensitive variable, use the Next.js route instead (see README).')
    return 1
  }
  const network = parseNetwork(env.MDK_NETWORK)
  const to = values.to ?? env.MDK_RECOVERY_ADDRESS
  console.error(`mnemonic from ${sources.MDK_MNEMONIC}, network ${network}${to ? `, destination ${to}` : ''}`)

  const common = {
    mnemonic,
    network,
    to,
    ...serverFromEnv(env.MDK_RECOVER_SERVER),
    vss: { url: env.MDK_VSS_URL },
    log: (l: string) => console.error(l),
  }
  const preview = await recover({ ...common, dryRun: true })
  if (preview.vss && 'error' in preview.vss) {
    console.error(`WARNING: reading channel data from VSS failed: ${preview.vss.error}`)
    console.error('Funds from older channels may be missing. Run again later.')
  }
  if (preview.vss && 'unreadable' in preview.vss && preview.vss.unreadable.length) {
    console.error(`WARNING: ${preview.vss.unreadable.length} channel records could not be read:`)
    for (const u of preview.vss.unreadable) console.error(`  ${u}`)
  }
  if (preview.total === 0) {
    if (preview.skippedUnconfirmed) {
      console.error(`Nothing confirmed yet (${preview.skippedUnconfirmed} sats unconfirmed). Run again later.`)
      return 3
    }
    const incomplete = preview.vss && ('error' in preview.vss || ('unreadable' in preview.vss && preview.vss.unreadable.length))
    console.error(incomplete ? 'Nothing found, but the VSS step was incomplete.' : 'Nothing to recover.')
    return incomplete ? 2 : 0
  }
  if (!to || values['dry-run']) {
    if (!to) console.error('Pass --to <address> to sweep.')
    return 0
  }
  if (!values.yes) {
    const rl = createInterface({ input: process.stdin, output: process.stderr })
    const answer = await rl.question(`Send ${preview.sent} sats to ${to} (fee ${preview.fee} sats)? Type "yes": `)
    rl.close()
    if (answer.trim().toLowerCase() !== 'yes') {
      console.error('Aborted.')
      return 1
    }
  }
  // Broadcast the exact transaction that was shown, instead of scanning again.
  await broadcastChecked(backendFor(network, common).backend, preview.hex!, preview.txid!)
  console.log(preview.txid)
  return 0
}

main().then(
  (code) => process.exit(code),
  (e) => {
    console.error(`error: ${e instanceof Error ? e.message : String(e)}`)
    process.exit(1)
  },
)
