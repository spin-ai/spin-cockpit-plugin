/**
 * Browser-face configuration.
 *
 * The browser half cannot call Cordis tools, so this bundle serves a small
 * JSON surface from the same stores the tool bundles use. Every directory is
 * configurable so a deployment can point the browser at the data the tool
 * bundles actually write; nothing here may hardcode a path (AGENTS rule 10).
 */

import { homedir } from 'node:os'
import { join } from 'node:path'
import z from '@deepseek-ai/schemastery'
import { expandPath } from 'spin-cockpit-shared'

export interface Config {
  /** Root above the four stores. Empty follows `~/.dsh/cockpit-plugin`. */
  dataDir: string
  /** Wiki store directory. Empty follows `<dataDir>/wiki`. */
  wikiDir: string
  /** Knowledge store directory. Empty follows `<dataDir>/knowledge`. */
  knowledgeDir: string
  /** Memory store directory. Empty follows `<dataDir>/memory`. */
  memoryDir: string
  /** Persona store directory. Empty follows `<dataDir>/persona`. */
  personaDir: string
  /** Largest accepted JSON request body, in bytes. */
  maxBodyBytes: number
  /** Comment kept alive on an idle event stream, in milliseconds. */
  heartbeatMs: number
}

export const Config: z<Config> = z.object({
  dataDir: z.string().default(''),
  wikiDir: z.string().default(''),
  knowledgeDir: z.string().default(''),
  memoryDir: z.string().default(''),
  personaDir: z.string().default(''),
  maxBodyBytes: z.natural().default(1_000_000),
  heartbeatMs: z.natural().default(25_000),
})

export interface StoreDirs {
  wiki: string
  knowledge: string
  memory: string
  persona: string
}

function one(value: string, fallback: string): string {
  const text = String(value || '').trim()
  return text ? expandPath(text) : fallback
}

/** Resolve the four store directories; the root default matches the tool bundles. */
/** The composed defaults, for callers that mount the bundle directly (tests, smoke). */
export function defaults(): Config {
  return { dataDir: '', wikiDir: '', knowledgeDir: '', memoryDir: '', personaDir: '', maxBodyBytes: 1_000_000, heartbeatMs: 25_000 }
}

/** Fill a partial configuration with the composed defaults. */
export function withDefaults(config: Partial<Config> | undefined): Config {
  return { ...defaults(), ...(config ?? {}) }
}

export function resolveDirs(input: Partial<Config> | undefined): StoreDirs {
  const config = withDefaults(input)
  const root = one(config.dataDir, join(homedir(), '.dsh', 'cockpit-plugin'))
  return {
    wiki: one(config.wikiDir, join(root, 'wiki')),
    knowledge: one(config.knowledgeDir, join(root, 'knowledge')),
    memory: one(config.memoryDir, join(root, 'memory')),
    persona: one(config.personaDir, join(root, 'persona')),
  }
}
