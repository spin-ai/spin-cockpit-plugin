/**
 * Rendering configuration for `cockpit_office_render`.
 *
 * LibreOffice is a heavy, optional dependency: which binary to spawn, whether to
 * spawn it at all, and where conversion output is cached all differ per
 * deployment, so none of them may be hardcoded (AGENTS rule 10).
 */

import { homedir } from 'node:os'
import { join } from 'node:path'
import z from '@deepseek-ai/schemastery'
import { expandPath } from 'spin-cockpit-shared'

export interface Config {
  /** Cache root for rendered PDFs. Empty follows `~/.dsh/cockpit-plugin/docs`. */
  dataDir: string
  /** Explicit LibreOffice binary. Empty probes PATH and the usual install dirs. */
  sofficePath: string
  /** Spawn LibreOffice for layout-faithful PDF. Off keeps text rendering only. */
  enableLibreOffice: boolean
  /** Refuse documents above this size, in bytes. */
  maxFileBytes: number
  /** Cap on inline HTML, in bytes; anything larger is truncated and flagged. */
  maxHtmlBytes: number
}

export const Config: z<Config> = z.object({
  dataDir: z.string().default(''),
  sofficePath: z.string().default(''),
  enableLibreOffice: z.boolean().default(true),
  maxFileBytes: z.natural().default(30 * 1024 * 1024),
  maxHtmlBytes: z.natural().default(4 * 1024 * 1024),
})

/** The composed defaults, for callers that mount the bundle directly (tests). */
export function defaults(): Config {
  return {
    dataDir: '',
    sofficePath: '',
    enableLibreOffice: true,
    maxFileBytes: 30 * 1024 * 1024,
    maxHtmlBytes: 4 * 1024 * 1024,
  }
}

/** Fill a partial configuration with the composed defaults. */
export function withDefaults(config: Partial<Config> | undefined): Config {
  return { ...defaults(), ...(config ?? {}) }
}

/** Where LibreOffice PDFs are cached; the only directory this bundle writes. */
export function resolveSofficeCacheDir(config: Partial<Config> | undefined): string {
  const merged = withDefaults(config)
  const dir = String(merged.dataDir || '').trim()
  return dir ? expandPath(dir) : join(homedir(), '.dsh', 'cockpit-plugin', 'docs')
}
