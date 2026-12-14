/**
 * BYOK token resolution shared by the Agent tools and the settings routes.
 *
 * The plugin ships without a vendor: every endpoint names its own credential
 * reference, so nothing here assumes where the token came from.
 */
import { readFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { credentialRef, isCredentialRefName } from '@deepseek-ai/dsh-credentials'
import type { Context } from '@deepseek-ai/cordis'
import { DEFAULT_API_KEY_REF } from './shared.js'

const AUTODL_ENV_KEY_REFS = new Set(['AUTODL_TOKEN', 'AUTODL_ART_TOKEN'])

/** Read AUTODL_TOKEN / AUTODL_ART_TOKEN from ~/.dsh/film-apis.env without leaking it. */
async function readAutoDLTokenFromEnvFile(): Promise<string | undefined> {
  const candidates = [join(homedir(), '.dsh', 'film-apis.env')]
  for (const filePath of candidates) {
    let content: string
    try {
      content = await readFile(filePath, 'utf8')
    } catch {
      continue
    }
    let artFallback: string | undefined
    for (const rawLine of content.split(/\r?\n/)) {
      const line = rawLine.trim()
      if (line.length === 0 || line.startsWith('#')) continue
      const normalized = line.startsWith('export ') ? line.slice(7).trim() : line
      const eq = normalized.indexOf('=')
      if (eq <= 0) continue
      const key = normalized.slice(0, eq).trim()
      if (key !== 'AUTODL_TOKEN' && key !== 'AUTODL_ART_TOKEN') continue
      let val = normalized.slice(eq + 1).trim()
      if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
        val = val.slice(1, -1).trim()
      }
      if (val.length === 0) continue
      if (key === 'AUTODL_TOKEN') return val
      artFallback ??= val
    }
    if (artFallback !== undefined) return artFallback
  }
  return undefined
}

/** True when a raw string can be used as a credential reference at all. */
export function validKeyRef(value: string): boolean {
  return isCredentialRefName(value.trim())
}

/** Where a user manages this plugin's keys, for every error message. */
export const KEY_SETTINGS_HINT = 'Settings > Plugins > Video generation'

/**
 * Resolve the stored token to a non-blank value. Blank never counts as
 * configured: the host treats an empty stored value as absent, and a
 * whitespace-only token is never sent upstream.
 */
export async function resolveApiKey(ctx: Context, keyRef: string = DEFAULT_API_KEY_REF): Promise<string | undefined> {
  const name = keyRef.trim()
  if (!validKeyRef(name)) return undefined
  const credential = await ctx.credentials.resolve(credentialRef(name))
  const value = credential?.value.trim() ?? ''
  if (value.length > 0) return value
  if (AUTODL_ENV_KEY_REFS.has(name)) {
    const envPrimary = process.env.AUTODL_TOKEN?.trim() ?? ''
    if (envPrimary.length > 0) return envPrimary
    const envAlt = process.env.AUTODL_ART_TOKEN?.trim() ?? ''
    if (envAlt.length > 0) return envAlt
    return await readAutoDLTokenFromEnvFile()
  }
  return undefined
}

/**
 * Resolve the token or fail with a message naming the fix. Passing `tool`
 * selects the Agent-facing English wording; without it the browser-facing
 * route reports the same problem.
 */
export async function requireApiKey(ctx: Context, tool?: string, keyRef: string = DEFAULT_API_KEY_REF): Promise<string> {
  const value = await resolveApiKey(ctx, keyRef)
  if (value !== undefined) return value
  const name = keyRef.trim() || DEFAULT_API_KEY_REF
  if (!validKeyRef(name)) {
    throw new Error(`"${name}" is not a valid credential name. Use an upper-case name such as VIDEO_GEN_KEY_MYENDPOINT in ${KEY_SETTINGS_HINT}.`)
  }
  throw new Error(tool === undefined
    ? `no API key is stored under ${name}. Paste the key into ${KEY_SETTINGS_HINT} and save it, or point the endpoint at a credential that already exists.`
    : `${tool} needs an API key: nothing is stored under ${name}. Save it in ${KEY_SETTINGS_HINT}, or set the endpoint's credential name to one that is already configured.`)
}
