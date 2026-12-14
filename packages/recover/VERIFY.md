# Verify the npm package matches this source

`@moneydevkit/recover@0.1.0` on npm is built from this folder. The build is reproducible: building it yourself gives a byte-identical package.

| | |
|---|---|
| npm shasum (0.1.0) | `6ee72cbde06288f7799fa818111c689bf4c434f0` |
| npm integrity | `sha512-SoWUHbn0qg0IL8Ueny7mYMrQnmWCF9wZOsxd03juO/Dz0iqfsDUGDbmy/IJgGWKs/FliRZRux6gYN9dHyV/EdA==` |
| Built with | Node 24, npm 11, pnpm 10 |

## 1. Rebuild and compare the package hash

```sh
git clone https://github.com/moneydevkit/mdk-checkout && cd mdk-checkout
npx -y pnpm@10 install --frozen-lockfile --filter "@moneydevkit/recover..."
cd packages/recover
npm run build
npm pack --json | grep shasum                  # your build
npm view @moneydevkit/recover@0.1.0 dist.shasum   # what npm serves
```

Both must print `6ee72cbde06288f7799fa818111c689bf4c434f0`.

## 2. Or compare the files directly

A different npm version can compress the tarball differently. The files inside must still be identical:

```sh
mkdir -p /tmp/recover-check && cd /tmp/recover-check
npm pack @moneydevkit/recover@0.1.0 && tar xzf moneydevkit-recover-0.1.0.tgz
diff -r package/dist <path-to>/mdk-checkout/packages/recover/dist && echo "dist identical"
```

`VERIFY.md` itself is not part of the published package, so adding it does not change the hash.
