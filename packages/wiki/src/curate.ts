/**
 * Model-assisted page curation, ported from Cockpit Harness
 * `electron/wiki-curate.mjs`.
 *
 * The model only rewrites the summary and the `## 要点` bullets. Every result
 * is checked against human claims and then queued as a suggestion; it never
 * writes a reviewed page directly.
 */

export const CURATE_SYSTEM = `You curate one page of a personal knowledge base. Output JSON only, no explanation.

Format: {"summary": "...", "bullets": ["...", "..."]}

Rules:
1. summary explains the page in one sentence, at most 60 characters; do not start with "This page" or "The article".
2. bullets contains 4–6 items, each at most 40 characters, and only facts visible in the page body or cited sources.
3. Do not invent numbers, conclusions, or dates; write fewer bullets when information is thin.
4. Do not output Markdown markers and do not repeat the page title.
5. Use the page's own language.`

const head = (text: unknown, size: number): string => String(text || '').slice(0, size)

export interface CurateInput {
  title: string
  summary?: string
  content: string
  citations?: Array<{ title?: string; sourceId: string; quote?: string }>
}

export function curateMessages(page: CurateInput, options: { maxContent?: number; maxSource?: number } = {}): Array<{ role: 'system' | 'user'; content: string }> {
  const maxContent = options.maxContent ?? 6000
  const maxSource = options.maxSource ?? 2500
  const sources = (page.citations || [])
    .map((citation) => `- ${citation.title || citation.sourceId}${citation.quote ? `: ${head(citation.quote, 300)}` : ''}`)
    .join('\n')
  const user = [
    `Title: ${page.title}`,
    page.summary ? `Current summary: ${head(page.summary, 300)}` : '',
    '',
    'Page body:',
    head(page.content, maxContent),
    sources ? `\nCited sources:\n${head(sources, maxSource)}` : '',
  ].filter(Boolean).join('\n')
  return [
    { role: 'system', content: CURATE_SYSTEM },
    { role: 'user', content: user },
  ]
}

export interface ParsedCurate {
  summary: string
  bullets: string[]
  ok: boolean
}

/** Tolerate code fences, surrounding prose, and list markers inside bullets. */
export function parseCurated(text: string): ParsedCurate {
  const raw = String(text || '').trim()
  const start = raw.indexOf('{')
  const end = raw.lastIndexOf('}')
  if (start < 0 || end <= start) return { summary: '', bullets: [], ok: false }
  let value: { summary?: unknown; bullets?: unknown }
  try {
    value = JSON.parse(raw.slice(start, end + 1)) as { summary?: unknown; bullets?: unknown }
  } catch {
    return { summary: '', bullets: [], ok: false }
  }
  const clean = (input: unknown): string => String(input || '')
    .replace(/^[-*•\d.\s]+/, '')
    .replace(/[*_`#]/g, '')
    .replace(/\s+/g, ' ')
    .trim()
  const summary = clean(value.summary).slice(0, 120)
  const bullets = (Array.isArray(value.bullets) ? value.bullets : [])
    .map((item) => clean(typeof item === 'string' ? item : (item as { text?: string })?.text))
    .filter((item) => item.length >= 2)
    .slice(0, 6)
  return { summary, bullets, ok: Boolean(summary || bullets.length) }
}

/** Replace only the quote summary and the `## 要点` section. */
export function spliceCurated(content: string, parsed: ParsedCurate): string {
  const body = String(content || '')
  if (!parsed.summary && parsed.bullets.length === 0) return body
  const lines = body.split('\n')

  if (parsed.summary) {
    const h1 = lines.findIndex((line) => /^#\s+\S/.test(line))
    const quote = lines.findIndex((line, index) => /^>\s*/.test(line) && (h1 < 0 || index > h1) && index < (h1 < 0 ? 6 : h1 + 4))
    if (quote >= 0) lines[quote] = `> ${parsed.summary}`
    else if (h1 >= 0) lines.splice(h1 + 1, 0, '', `> ${parsed.summary}`)
    else lines.unshift(`> ${parsed.summary}`, '')
  }

  const bulletText = parsed.bullets.map((bullet) => `- ${bullet}`)
  const startIndex = lines.findIndex((line) => /^##\s+要点\s*$/.test(line.trim()))
  if (startIndex >= 0) {
    let endIndex = lines.findIndex((line, index) => index > startIndex && /^##\s+/.test(line.trim()))
    if (endIndex < 0) endIndex = lines.length
    const kept = lines.slice(startIndex + 1, endIndex).filter((line) => !/^\s*[-*]\s+/.test(line) && line.trim() !== '')
    lines.splice(startIndex + 1, endIndex - startIndex - 1, '', ...(bulletText.length > 0 ? bulletText : ['- 待补充']), ...(kept.length > 0 ? ['', ...kept] : []), '')
  } else if (bulletText.length > 0) {
    const anchor = lines.findIndex((line) => /^##\s+原文摘录\s*$/.test(line.trim()))
    const block = ['## 要点', '', ...bulletText, '']
    if (anchor >= 0) lines.splice(anchor, 0, ...block)
    else lines.push('', ...block)
  }
  return lines.join('\n').replace(/\n{3,}/g, '\n\n').trimEnd() + '\n'
}
