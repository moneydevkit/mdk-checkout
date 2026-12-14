# @moneydevkit/recover

Recover the bitcoin your moneydevkit node holds on-chain, using its mnemonic (`MDK_MNEMONIC`).
No Lightning node needed: keys are derived and the transaction is signed locally.

It works in two steps and sweeps everything it finds in one transaction:

1. **Mnemonic only** (fast): the node's on-chain wallet (BIP84: cooperative closes, earlier sweeps) and
   channels force-closed by the moneydevkit LSP (LDK static remote keys, plain and anchor).
2. **VSS** (slower): channels opened before 2026-01-22 used a per-channel key. The tool reads the node's
   channel data from the moneydevkit VSS server, decrypts it locally with the mnemonic, and derives those
   keys. If VSS is unreachable, step 1 results are still swept and the tool tells you to run it again.

## Option 1: you have the mnemonic (CLI)

Put `MDK_MNEMONIC` in `.env` or `.env.local` (or the environment), then in that folder:

```sh
npx @moneydevkit/recover --dry-run            # show what can be recovered
npx @moneydevkit/recover --to bc1q...         # sweep everything to your address
```

Nothing to configure: only `MDK_MNEMONIC` is needed. Defaults: mainnet, the moneydevkit VSS,
Blockstream's Electrum server. If your app already sets `MDK_NETWORK` or `MDK_VSS_URL` (test setups),
those are used too.

## Option 2: the mnemonic is only in your hosting provider

**Replit, Railway, Render, Fly.io or a VPS:** open the shell of your app (on Replit: the Shell tab). Your
secrets are already environment variables there, so run Option 1 in that shell:

```sh
npx @moneydevkit/recover --dry-run
npx @moneydevkit/recover --to bc1q...
```

**Vercel (or any host where secrets can't be read, like Vercel "sensitive" variables):** add one file to
your Next.js app and redeploy:

```ts
// app/api/mdk-recover/route.ts
export { GET, POST } from '@moneydevkit/recover/next'
export const maxDuration = 60
```

Set `MDK_RECOVERY_ADDRESS` to your own bitcoin address in the Vercel project, and redeploy. Then:

```sh
curl "https://your-app.com/api/mdk-recover?confirm=<MDK_RECOVERY_ADDRESS>"           # preview
curl -X POST "https://your-app.com/api/mdk-recover?confirm=<MDK_RECOVERY_ADDRESS>"   # sweep
```

Funds can only go to `MDK_RECOVERY_ADDRESS`; the request cannot choose another destination. Both calls
need `confirm`, so someone who doesn't know your address can't start scans or see balances. Responses
contain totals only. Remove the route afterwards.

## Safety limits

- Fees use the network's 6-block estimate, capped at 50 sat/vB. If the fee would be over 25% of the
  amount, nothing is sent: run it again when fees are lower.
- Only confirmed coins are swept. Wallet addresses are discovered from on-chain history.
- Coins already at the destination, and coins worth less than their own fee, are left alone.
- Exit codes: 0 done or nothing found, 1 error, 2 VSS step incomplete, 3 only unconfirmed coins.
