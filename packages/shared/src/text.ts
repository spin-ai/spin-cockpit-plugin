import { createHash } from 'node:crypto'
import { homedir } from 'node:os'
import { isAbsolute, resolve } from 'node:path'

/** Expand a leading `~` and resolve the result against `cwd`. */
export function expandPath(input: string, cwd = process.cwd()): string {
  const value = String(input || '').trim()
  if (!value) throw new Error('path is required')
  if (value === '~') return homedir()
  if (value.startsWith('~/')) return resolve(homedir(), value.slice(2))
  return isAbsolute(value) ? value : resolve(cwd, value)
}

export function hashText(text: string): string {
  return createHash('sha256').update(String(text || '')).digest('hex')
}

/** Stable, readable id fragment for a title. Keeps CJK and drops path punctuation. */
export function slugify(text: string): string {
  return String(text || 'page')
    .toLowerCase()
    .trim()
    .replace(/[^\p{L}\p{N}]+/gu, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 80) || 'page'
}

export interface Token {
  readonly value: string
}

const LATIN = /[\p{Script=Latin}\p{N}]+/gu
const CJK = /[\p{Script=Han}]/gu

/**
 * Search tokens: latin words plus CJK unigrams and bigrams. Bigrams keep
 * Chinese search useful without a dictionary or an external index.
 */
export function tokens(text: string): string[] {
  const value = String(text || '').toLowerCase()
  const out = new Set<string>()
  for (const match of value.matchAll(LATIN)) {
    if (match[0].length >= 2) out.add(match[0])
  }
  const chars = [...value.matchAll(CJK)].map((match) => match[0])
  for (let index = 0; index < chars.length; index += 1) {
    const one = chars[index]
    if (one) out.add(one)
    const two = chars[index + 1]
    if (one && two) out.add(one + two)
  }
  return [...out]
}

/** Score a document against query tokens with field weights. */
export function scoreFields(fields: ReadonlyArray<{ text: string; weight: number }>, queryTokens: readonly string[]): number {
  if (queryTokens.length === 0) return 0
  let score = 0
  for (const field of fields) {
    const present = new Set(tokens(field.text))
    for (const token of queryTokens) {
      if (present.has(token)) score += field.weight * (token.length > 1 ? 2 : 1)
    }
  }
  return score
}

/** A short, readable excerpt around the first matching token. */
export function snippet(text: string, queryTokens: readonly string[], size = 160): string {
  const source = String(text || '').replace(/\s+/g, ' ').trim()
  if (!source) return ''
  const lower = source.toLowerCase()
  let at = -1
  for (const token of queryTokens) {
    const found = lower.indexOf(token)
    if (found >= 0 && (at < 0 || found < at)) at = found
  }
  if (at < 0) return source.slice(0, size)
  const start = Math.max(0, at - Math.floor(size / 3))
  return `${start > 0 ? '…' : ''}${source.slice(start, start + size)}${start + size < source.length ? '…' : ''}`
}

/** Normalize line endings and trailing spaces that make diffs noisy. */
export function normalizeMarkdown(text: string): string {
  return String(text || '')
    .replace(/\r\n?/g, '\n')
    .split('\n')
    .map((line) => line.replace(/[ \t]+$/g, ''))
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim()
}

/** Extract `- item` / `* item` bullets from one markdown section. */
export function bulletsInSection(markdown: string, heading: string): string[] {
  const lines = normalizeMarkdown(markdown).split('\n')
  const wanted = heading.replace(/^#+\s*/, '').trim().toLowerCase()
  let inside = false
  const out: string[] = []
  for (const line of lines) {
    const match = /^(#{1,6})\s+(.+)$/.exec(line)
    if (match) {
      inside = (match[2] || '').trim().toLowerCase() === wanted
      continue
    }
    if (!inside) continue
    const bullet = /^\s*[-*]\s+(.+)$/.exec(line)
    if (bullet?.[1]) out.push(bullet[1].trim())
  }
  return out
}
