/** Load MDK_* settings from process.env, falling back to .env.local / .env files. */
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'

/** Parses dotenv text: KEY=value, optional `export `, single/double quotes, # comments. */
export function parseDotenv(text: string): Record<string, string> {
  const out: Record<string, string> = {}
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim()
    if (!line || line.startsWith('#')) continue
    const m = /^(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/.exec(line)
    if (!m) continue
    let v = m[2].trim()
    if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) v = v.slice(1, -1)
    else v = v.replace(/\s+#.*$/, '')
    out[m[1]] = v
  }
  return out
}

/** Where a value came from, for messages. */
export type EnvSource = 'process.env' | string

/**
 * Returns process.env merged over the first existing files (later files never override earlier
 * ones or process.env), like Next.js: .env.local, then .env. `files` overrides the list.
 */
export function loadEnv(cwd: string, files = ['.env.local', '.env']): { env: Record<string, string | undefined>; sources: Record<string, EnvSource> } {
  const env: Record<string, string | undefined> = {}
  const sources: Record<string, EnvSource> = {}
  for (const f of files) {
    const path = join(cwd, f)
    if (!existsSync(path)) continue
    for (const [k, v] of Object.entries(parseDotenv(readFileSync(path, 'utf8')))) {
      if (!(k in env)) {
        env[k] = v
        sources[k] = f
      }
    }
  }
  for (const [k, v] of Object.entries(process.env)) {
    if (v !== undefined) {
      env[k] = v
      sources[k] = 'process.env'
    }
  }
  return { env, sources }
}
