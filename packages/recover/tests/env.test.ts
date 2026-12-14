import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { loadEnv, parseDotenv } from '../src/env.js'

test('parseDotenv handles quotes, export, comments', () => {
  const env = parseDotenv([
    '# comment',
    'export MDK_NETWORK=signet',
    'MDK_MNEMONIC="word1 word2 word3"',
    "MDK_RECOVERY_ADDRESS='tb1qxyz' ",
    'MDK_ACCESS_TOKEN=abc # trailing comment',
    'BROKEN LINE',
  ].join('\n'))
  assert.deepEqual(env, {
    MDK_NETWORK: 'signet',
    MDK_MNEMONIC: 'word1 word2 word3',
    MDK_RECOVERY_ADDRESS: 'tb1qxyz',
    MDK_ACCESS_TOKEN: 'abc',
  })
})

test('loadEnv: .env.local wins over .env, process.env wins over both (like Next.js)', () => {
  const dir = mkdtempSync(join(tmpdir(), 'mdk-recover-'))
  writeFileSync(join(dir, '.env'), 'A=from-env\nB=from-env\nC=from-env\n')
  writeFileSync(join(dir, '.env.local'), 'A=from-local\n')
  process.env.C = 'from-process'
  try {
    const { env, sources } = loadEnv(dir)
    assert.equal(env.A, 'from-local')
    assert.equal(sources.A, '.env.local')
    assert.equal(env.B, 'from-env')
    assert.equal(env.C, 'from-process')
    assert.equal(sources.C, 'process.env')
  } finally {
    delete process.env.C
  }
})
