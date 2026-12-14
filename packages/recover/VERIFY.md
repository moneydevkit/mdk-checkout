# Verify the npm package matches this source

Every published version of `@moneydevkit/recover` has a signed tag `recover-v<version>` in this repo, and
GitHub shows the tag as Verified. The build is reproducible: building the package at that tag gives a byte-identical package.

| Version | Tag | npm shasum |
|---|---|---|
| 0.1.0 | `recover-v0.1.0` | `6ee72cbde06288f7799fa818111c689bf4c434f0` |
| 0.1.1 | `recover-v0.1.1` | `0e2c5e540bb20383164e317969cd8d0720a124ce` |

Built with Node 24, npm 11, pnpm 10.

## 1. Rebuild and compare the package hash

```sh
V=0.1.1
git clone --branch recover-v$V https://github.com/moneydevkit/mdk-checkout && cd mdk-checkout
npx -y pnpm@10 install --frozen-lockfile --filter "@moneydevkit/recover..."
cd packages/recover
npm run build
npm pack --json | grep shasum                  # your build
npm view @moneydevkit/recover@$V dist.shasum   # what npm serves
```

Both must print the same shasum.

## 2. Or compare the files directly

A different npm version can compress the tarball differently. The files inside must still be identical:

```sh
mkdir -p /tmp/recover-check && cd /tmp/recover-check
npm pack @moneydevkit/recover@$V && tar xzf moneydevkit-recover-$V.tgz
diff -r package/dist <path-to>/mdk-checkout/packages/recover/dist && echo "dist identical"
```

`VERIFY.md` itself is not part of the published package.
