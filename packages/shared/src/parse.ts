/**
 * Multi-format document extraction, ported from Cockpit Harness
 * `electron/knowledge/parse.mjs`.
 *
 * L1 direct extraction: md / txt / html / pdf text layer / docx / xlsx / pptx / epub.
 * L2+ (scanned pages, complex layouts) is deliberately left to a vision model;
 * `needsVlm()` reports when a document is likely to need it.
 */

import { existsSync, readFileSync } from 'node:fs'
import { extname } from 'node:path'

export interface ParsedPage {
  readonly pageNo: number
  readonly markdown: string
}

export interface ParsedDocument {
  readonly parser: string
  readonly pages: ParsedPage[]
}

export class ParseError extends Error {
  readonly code: 'not-found' | 'unsupported' | 'parser-missing'

  constructor(code: ParseError['code'], message: string) {
    super(message)
    this.name = 'ParseError'
    this.code = code
  }
}

const TEXT_EXT = new Set([
  '.md', '.markdown', '.txt', '.text', '.log', '.csv', '.json', '.yaml', '.yml', '.ini', '.toml', '.sql',
  '.js', '.mjs', '.ts', '.tsx', '.jsx', '.py', '.go', '.rs', '.java', '.c', '.h', '.cpp', '.sh', '.zsh',
  '.html', '.htm',
])
const CODE_EXT = new Set(['.js', '.mjs', '.ts', '.tsx', '.jsx', '.py', '.go', '.rs', '.java', '.c', '.h', '.cpp', '.sh', '.zsh', '.sql'])

function missing(parser: string): ParseError {
  return new ParseError('parser-missing', `parser is not installed: ${parser}`)
}

/** Minimal HTML-to-text conversion; intentionally not a readability engine. */
export function htmlToText(html: string): string {
  return String(html)
    .replace(/<script[\s\S]*?<\/script>/gi, '')
    .replace(/<style[\s\S]*?<\/style>/gi, '')
    .replace(/<\/(p|div|li|h[1-6]|tr|section|article)>/gi, '\n')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<[^>]+>/g, '')
    .replace(/&nbsp;/g, ' ')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&amp;/g, '&')
    .replace(/\n{3,}/g, '\n\n')
    .trim()
}

function asMarkdown(raw: string, ext: string): string {
  const body = String(raw).replace(/\r\n/g, '\n').trim()
  if (CODE_EXT.has(ext)) return `\`\`\`${ext.slice(1)}\n${body}\n\`\`\``
  return body
}

async function parsePdf(file: string): Promise<ParsedDocument> {
  let unpdf: any
  try {
    unpdf = await import('unpdf')
  } catch {
    throw missing('unpdf')
  }
  const { getDocumentProxy, extractText } = unpdf
  const doc = await getDocumentProxy(new Uint8Array(readFileSync(file)))
  const { text } = await extractText(doc, { mergePages: false })
  const pages = (Array.isArray(text) ? text : [text]).map((markdown: unknown, index: number) => ({
    pageNo: index + 1,
    markdown: String(markdown || '').trim(),
  }))
  return { pages, parser: 'unpdf' }
}

async function parseDocx(file: string): Promise<ParsedDocument> {
  let mammoth: any
  try {
    mammoth = await import('mammoth')
  } catch {
    throw missing('mammoth')
  }
  const { value } = await mammoth.convertToHtml({ path: file })
  return { pages: [{ pageNo: 1, markdown: htmlToText(value) }], parser: 'mammoth' }
}

async function parseXlsx(file: string): Promise<ParsedDocument> {
  let mod: any
  try {
    mod = await import('xlsx')
  } catch {
    throw missing('xlsx')
  }
  const XLSX = mod.default ?? mod
  const book = XLSX.readFile(file)
  const pages = book.SheetNames.map((name: string, index: number) => ({
    pageNo: index + 1,
    markdown: `## ${name}\n\n${XLSX.utils.sheet_to_csv(book.Sheets[name], { blankrows: false })}`,
  }))
  return { pages, parser: 'xlsx' }
}

async function parseOffice(file: string): Promise<ParsedDocument> {
  let mod: any
  try {
    mod = await import('officeparser')
  } catch {
    throw missing('officeparser')
  }
  const parse = mod.parseOfficeAsync ?? mod.default?.parseOfficeAsync
  if (typeof parse !== 'function') throw missing('officeparser')
  const text = await parse(file)
  return { pages: [{ pageNo: 1, markdown: String(text || '').trim() }], parser: 'officeparser' }
}

async function parseEpub(file: string): Promise<ParsedDocument> {
  let mod: any
  try {
    mod = await import('epub2')
  } catch {
    throw missing('epub2')
  }
  const EPub = mod.EPub ?? mod.default?.EPub
  const book = await EPub.createAsync(file)
  const pages: ParsedPage[] = []
  for (const chapter of book.flow || []) {
    const html = await book.getChapterRawAsync(chapter.id)
    pages.push({ pageNo: pages.length + 1, markdown: htmlToText(html) })
  }
  return { pages, parser: 'epub2' }
}

/** Extract every supported document into per-page textual markdown. */
export async function parseFile(file: string): Promise<ParsedDocument> {
  const ext = extname(file).toLowerCase()
  if (!existsSync(file)) throw new ParseError('not-found', `file does not exist: ${file}`)
  if (TEXT_EXT.has(ext)) {
    const raw = readFileSync(file, 'utf8')
    const markdown = ext === '.html' || ext === '.htm' ? htmlToText(raw) : asMarkdown(raw, ext)
    return { pages: [{ pageNo: 1, markdown }], parser: 'text' }
  }
  if (ext === '.pdf') return parsePdf(file)
  if (ext === '.docx') return parseDocx(file)
  if (ext === '.xlsx' || ext === '.xls') return parseXlsx(file)
  if (['.pptx', '.pptm', '.odt', '.ods', '.odp'].includes(ext)) return parseOffice(file)
  if (ext === '.epub') return parseEpub(file)
  throw new ParseError('unsupported', `unsupported format: ${ext || '(no extension)'}`)
}

/** Low character density means the document is probably scanned and needs a VLM. */
export function needsVlm(pages: readonly ParsedPage[]): boolean {
  if (pages.length === 0) return false
  const chars = pages.reduce((total, page) => total + String(page.markdown || '').replace(/\s/g, '').length, 0)
  return chars / pages.length < 100
}

/** Join pages for prompt-sized consumption without losing page boundaries. */
export function documentText(pages: readonly ParsedPage[], maxChars = Number.POSITIVE_INFINITY): string {
  const parts: string[] = []
  let used = 0
  for (const page of pages) {
    const header = pages.length > 1 ? `\n\n--- page ${page.pageNo} ---\n` : ''
    const body = page.markdown || ''
    const room = maxChars - used - header.length
    if (room <= 0) break
    parts.push(header + body.slice(0, room))
    used += header.length + Math.min(body.length, room)
  }
  return parts.join('').trim()
}
