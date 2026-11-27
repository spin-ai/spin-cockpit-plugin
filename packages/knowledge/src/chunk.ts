/**
 * Structure-first chunking, ported from Cockpit Harness `electron/knowledge/chunk.mjs`.
 * Heading → page → sentence window; every chunk keeps a page and character
 * offset so a citation can point back to the source.
 */

import type { ParsedPage } from 'spin-cockpit-shared'

export interface ChunkOptions {
  maxChars?: number
  minChars?: number
  overlap?: number
}

export interface Chunk {
  pageNo: number
  heading: string
  charStart: number
  charEnd: number
  text: string
}

export const DEFAULT_CHUNK = { maxChars: 800, minChars: 120, overlap: 80 }
const HEADING_RE = /^(#{1,6})\s+(.+?)\s*$/
const SENTENCE_RE = /[^。！？!?；;\n]+[。！？!?；;]?/g

function clean(value: string): string {
  return String(value || '').replace(/\r\n/g, '\n').replace(/\u0000/g, '')
}

function sectionsOf(markdown: string): Array<{ heading: string; text: string; start: number; end: number }> {
  const text = clean(markdown)
  const out: Array<{ heading: string; text: string; start: number; end: number }> = []
  let heading = ''
  let start = 0
  let buf = ''
  let cursor = 0
  for (const line of text.split('\n')) {
    const lineStart = cursor
    cursor += line.length + 1
    const match = HEADING_RE.exec(line)
    if (match && buf.trim()) {
      out.push({ heading, text: buf, start, end: lineStart })
      buf = ''
      start = lineStart
    }
    if (match) heading = (match[2] || '').trim()
    buf += `${line}\n`
  }
  if (buf.trim()) out.push({ heading, text: buf, start, end: text.length })
  if (out.length === 0 && text.trim()) out.push({ heading: '', text, start: 0, end: text.length })
  return out
}

function windowSplit(text: string, start: number, cfg: { maxChars: number; overlap: number }): Array<{ text: string; start: number; end: number }> {
  const out: Array<{ text: string; start: number; end: number }> = []
  const sentences = text.match(SENTENCE_RE) || [text]
  let buf = ''
  let bufStart = start
  for (const sentence of sentences) {
    if (buf && buf.length + sentence.length > cfg.maxChars) {
      out.push({ text: buf, start: bufStart, end: bufStart + buf.length })
      const keep = buf.slice(Math.max(0, buf.length - cfg.overlap))
      bufStart = bufStart + buf.length - keep.length
      buf = keep + sentence
    } else {
      buf += sentence
    }
  }
  if (buf.trim()) out.push({ text: buf, start: bufStart, end: bufStart + buf.length })
  return out
}

/** Split parsed pages into citable chunks. */
export function chunkPages(pages: readonly ParsedPage[], options: ChunkOptions = {}): Chunk[] {
  const cfg = { ...DEFAULT_CHUNK, ...options }
  const chunks: Chunk[] = []
  for (const page of pages) {
    const pageNo = Number(page.pageNo) || 1
    for (const section of sectionsOf(page.markdown)) {
      const body = section.text.trim()
      if (!body) continue
      const pieces = body.length <= cfg.maxChars
        ? [{ text: section.text, start: section.start, end: section.end }]
        : windowSplit(section.text, section.start, cfg)
      for (const piece of pieces) {
        const text = piece.text.trim()
        if (text.length < 8) continue
        chunks.push({
          pageNo,
          heading: section.heading || '',
          charStart: piece.start,
          charEnd: piece.end,
          text,
        })
      }
    }
  }
  const merged: Chunk[] = []
  for (const chunk of chunks) {
    const prev = merged[merged.length - 1]
    if (prev && prev.pageNo === chunk.pageNo && prev.heading === chunk.heading && prev.text.length + chunk.text.length <= cfg.minChars) {
      prev.text = `${prev.text}\n${chunk.text}`
      prev.charEnd = chunk.charEnd
    } else {
      merged.push({ ...chunk })
    }
  }
  return merged
}
