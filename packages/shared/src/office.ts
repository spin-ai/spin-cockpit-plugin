/**
 * Office rendering, ported from Cockpit Harness `electron/doc-preview.mjs`.
 *
 * Three paths, matching the harness exactly:
 *
 * - `.docx` → HTML through mammoth (semantic, safe tags only);
 * - spreadsheets → HTML tables we build ourselves, row / column capped, because
 *   `sheet_to_html` inlines styles and renders every row (`docs/arch` 2.5);
 * - the rest (`.pptx` / `.ppt` / `.odt` / legacy `.doc` / `.epub` / `.rtf`) →
 *   LibreOffice PDF when a binary is available (layout fidelity), otherwise
 *   extracted text in a `<pre>` (better than mojibake).
 *
 * Callers own the paths, the cache directory and the policy knobs; nothing here
 * knows about dsh, and nothing writes outside the cache directory it is given.
 */

import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, readdir, rename, rm, stat } from 'node:fs/promises'
import { extname, join } from 'node:path'

/** Harness defaults; callers may lower them, never silently raise them. */
export const MAX_OFFICE_BYTES = 30 * 1024 * 1024
export const MAX_HTML_BYTES = 4 * 1024 * 1024
export const MAX_TABLE_ROWS = 400
export const MAX_TABLE_COLS = 60
export const MAX_SHEETS = 12
export const CONVERT_TIMEOUT_MS = 60_000
/** A 1 KB floor keeps a truncated / failed conversion from being cached as a hit. */
const MIN_PDF_BYTES = 1024

const DOCX_EXT = new Set(['docx'])
const EXCEL_EXT = new Set(['xlsx', 'xlsm', 'xls', 'ods'])
const TEXT_OFFICE_EXT = new Set(['doc', 'pptx', 'pptm', 'odt', 'odp', 'odg', 'rtf', 'epub'])
/** Every extension the renderer accepts (`.docx` + sheets + text fallbacks). */
export const OFFICE_RENDER_EXT = new Set([...DOCX_EXT, ...EXCEL_EXT, ...TEXT_OFFICE_EXT])

export type OfficeKind = 'docx' | 'excel' | 'text'

export type OfficeRenderErrorCode =
  | 'unsupported'
  | 'too-large'
  | 'missing-dependency'
  | 'libreoffice-disabled'
  | 'libreoffice-missing'
  | 'convert-failed'

export type OfficeRender =
  | {
    ok: true
    /** `docx` | `excel` | `text:<ext>` | `pdf:<ext>`, so a caller can tell layout from text. */
    kind: string
    format: 'html' | 'pdf'
    html?: string
    pdfPath?: string
    truncated: boolean
    chars: number
  }
  | { ok: false; code: OfficeRenderErrorCode; error: string }

export interface RenderOptions {
  file: string
  /** Extension override; defaults to the file's own. */
  ext?: string
  /** `auto` prefers layout (PDF) for formats without a semantic HTML path. */
  format?: 'auto' | 'html' | 'pdf'
  /** Required for PDF output; conversions are cached here. */
  cacheDir?: string
  /** Explicit LibreOffice binary; empty probes PATH and the usual install dirs. */
  soffice?: string | null
  /** Off means "never spawn soffice", not "no PDF path at all". */
  enableLibreOffice?: boolean
  maxBytes?: number
  maxHtmlBytes?: number
  maxRows?: number
  maxCols?: number
  maxSheets?: number
  timeoutMs?: number
  signal?: AbortSignal
}

/** `docx` | `excel` | `text` | null, from an extension with or without a dot. */
export function officeKind(ext: string): OfficeKind | null {
  const name = String(ext || '').toLowerCase().replace(/^\./, '')
  if (DOCX_EXT.has(name)) return 'docx'
  if (EXCEL_EXT.has(name)) return 'excel'
  if (TEXT_OFFICE_EXT.has(name)) return 'text'
  return null
}

/**
 * Locate LibreOffice. Falls back to the bare name `soffice` so the OS resolves it
 * through PATH; a spawn failure then reads as "not installed", same as the
 * harness (`electron/doc-preview.mjs`).
 */
export function findSoffice(
  env: NodeJS.ProcessEnv = process.env,
  exists: (path: string) => boolean = existsSync,
): string {
  const candidates = [
    env.COCKPIT_SOFFICE,
    env.DSH_SOFFICE,
    '/Applications/LibreOffice.app/Contents/MacOS/soffice',
    '/usr/bin/soffice',
    '/usr/local/bin/soffice',
    '/usr/lib/libreoffice/program/soffice',
    'C:\\Program Files\\LibreOffice\\program\\soffice.exe',
  ].filter((value): value is string => Boolean(value && value.trim()))
  for (const candidate of candidates) {
    try {
      if (exists(candidate)) return candidate
    } catch { /* an unreadable path is just another miss */ }
  }
  return 'soffice'
}

function escapeHtml(value: unknown): string {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
}

function clip(html: string, maxHtmlBytes: number): { html: string; truncated: boolean } {
  if (Buffer.byteLength(html, 'utf8') <= maxHtmlBytes) return { html, truncated: false }
  return {
    html: `${html.slice(0, maxHtmlBytes)}<p class="doc-truncated">内容过大，已截断</p>`,
    truncated: true,
  }
}

/** Stable per file content: editing the document invalidates its cached PDF. */
export function pdfCacheKey(input: { file: string; mtimeMs: number; size: number }): string {
  return createHash('sha1')
    .update(`${input.file}|${input.mtimeMs}|${input.size}`)
    .digest('hex')
    .slice(0, 16)
}

export interface ConvertOptions {
  file: string
  cacheDir: string
  soffice?: string | null
  timeoutMs?: number
  signal?: AbortSignal
}

/**
 * Convert one document to PDF and return the cached path.
 *
 * Cache hit is keyed on path + mtime + size, so previewing the same file twice
 * does not start LibreOffice twice. Throws on failure; the caller decides
 * whether that means "fall back to text" or "report an error".
 */
export async function convertOfficeToPdf(options: ConvertOptions): Promise<string> {
  const binary = options.soffice || findSoffice()
  const info = await stat(options.file)
  const cached = join(options.cacheDir, `${pdfCacheKey({ file: options.file, mtimeMs: info.mtimeMs, size: info.size })}.pdf`)
  try {
    const hit = await stat(cached)
    if (hit.size > MIN_PDF_BYTES) return cached
  } catch { /* no usable cache entry */ }

  await mkdir(options.cacheDir, { recursive: true })
  const outDir = await mkdtemp(join(options.cacheDir, 'convert-'))
  try {
    await new Promise<void>((resolve, reject) => {
      const child = execFile(
        binary,
        ['--headless', '--norestore', '--nolockcheck', '--convert-to', 'pdf', '--outdir', outDir, options.file],
        { timeout: options.timeoutMs ?? CONVERT_TIMEOUT_MS, ...(options.signal ? { signal: options.signal } : {}) },
        (error, _stdout, stderr) => {
          if (error) reject(new Error(String(stderr || error.message || error).slice(0, 300)))
          else resolve()
        },
      )
      child.on('error', reject)
    })
    const produced = (await readdir(outDir)).find((name) => name.toLowerCase().endsWith('.pdf'))
    if (!produced) throw new Error('LibreOffice 没有产出 PDF')
    const pdf = join(outDir, produced)
    if ((await stat(pdf)).size < MIN_PDF_BYTES) throw new Error('转换结果为空')
    await rename(pdf, cached)
    return cached
  } finally {
    await rm(outDir, { recursive: true, force: true }).catch(() => undefined)
  }
}

async function renderDocx(file: string, maxHtmlBytes: number): Promise<{ kind: string; html: string; truncated: boolean }> {
  let mammoth: any
  try {
    mammoth = await import('mammoth')
  } catch {
    throw Object.assign(new Error('parser is not installed: mammoth'), { code: 'missing-dependency' as const })
  }
  const { value } = await mammoth.convertToHtml({ path: file })
  const { html, truncated } = clip(`<article class="doc-body">${value || '<p>（空文档）</p>'}</article>`, maxHtmlBytes)
  return { kind: 'docx', html, truncated }
}

async function renderExcel(
  file: string,
  options: { maxHtmlBytes: number; maxRows: number; maxCols: number; maxSheets: number },
): Promise<{ kind: string; html: string; truncated: boolean }> {
  let mod: any
  try {
    mod = await import('xlsx')
  } catch {
    throw Object.assign(new Error('parser is not installed: xlsx'), { code: 'missing-dependency' as const })
  }
  const XLSX = mod.default ?? mod
  const book = XLSX.readFile(file, { cellDates: true, sheetRows: options.maxRows + 1 })
  const parts: string[] = []
  let truncated = false
  for (const name of book.SheetNames.slice(0, options.maxSheets)) {
    const sheet = book.Sheets[name]
    if (!sheet) continue
    const rows = XLSX.utils.sheet_to_json(sheet, { header: 1, raw: false, blankrows: false, defval: '' }) as unknown[][]
    if (rows.length > options.maxRows) truncated = true
    const body = rows.slice(0, options.maxRows).map((row) => {
      const cells = (Array.isArray(row) ? row : []).slice(0, options.maxCols)
      if ((Array.isArray(row) ? row.length : 0) > options.maxCols) truncated = true
      return `<tr>${cells.map((cell) => `<td>${escapeHtml(cell)}</td>`).join('')}</tr>`
    }).join('')
    parts.push(`<section class="doc-sheet"><h4>${escapeHtml(name)}</h4><table class="doc-table">${body}</table></section>`)
  }
  if (book.SheetNames.length > options.maxSheets) truncated = true
  const clipped = clip(`<div class="doc-body">${parts.join('') || '<p>（空工作簿）</p>'}</div>`, options.maxHtmlBytes)
  return { kind: 'excel', html: clipped.html, truncated: truncated || clipped.truncated }
}

async function renderText(file: string, ext: string, maxHtmlBytes: number): Promise<{ kind: string; html: string; truncated: boolean }> {
  let mod: any
  try {
    mod = await import('officeparser')
  } catch {
    throw Object.assign(new Error('parser is not installed: officeparser'), { code: 'missing-dependency' as const })
  }
  const parse = mod.parseOfficeAsync ?? mod.default?.parseOfficeAsync ?? mod.default
  if (typeof parse !== 'function') {
    throw Object.assign(new Error('parser is not installed: officeparser'), { code: 'missing-dependency' as const })
  }
  const text = String((await parse(file)) || '').trim()
  const { html, truncated } = clip(
    `<article class="doc-body"><pre class="doc-text">${escapeHtml(text || '（没有可提取的文字）')}</pre></article>`,
    maxHtmlBytes,
  )
  return { kind: `text:${ext}`, html, truncated }
}

/**
 * Render one Office document to HTML or PDF.
 *
 * Never throws for an expected condition: unsupported extension, oversize input,
 * missing LibreOffice and missing parsers all come back as `ok: false` with a
 * code, so a tool can report the reason instead of a stack trace.
 */
export async function renderOffice(options: RenderOptions): Promise<OfficeRender> {
  const ext = String(options.ext || extname(options.file)).toLowerCase().replace(/^\./, '')
  const kind = officeKind(ext)
  if (!kind) {
    return { ok: false, code: 'unsupported', error: `${ext || 'this file'} is not an Office document` }
  }
  const maxBytes = options.maxBytes ?? MAX_OFFICE_BYTES
  const info = await stat(options.file)
  if (info.size > maxBytes) {
    return { ok: false, code: 'too-large', error: `document is ${info.size} bytes, above the ${maxBytes} byte limit` }
  }
  options.signal?.throwIfAborted()

  const format = options.format ?? 'auto'
  const maxHtmlBytes = Math.max(1024, Math.min(options.maxHtmlBytes ?? MAX_HTML_BYTES, MAX_HTML_BYTES))
  const wantPdf = format === 'pdf' || (format === 'auto' && kind === 'text')
  if (wantPdf) {
    if (options.enableLibreOffice === false) {
      if (format === 'pdf') {
        return { ok: false, code: 'libreoffice-disabled', error: 'LibreOffice rendering is disabled in this deployment' }
      }
    } else if (options.cacheDir) {
      try {
        const pdfPath = await convertOfficeToPdf({
          file: options.file,
          cacheDir: options.cacheDir,
          ...(options.soffice ? { soffice: options.soffice } : {}),
          ...(options.timeoutMs ? { timeoutMs: options.timeoutMs } : {}),
          ...(options.signal ? { signal: options.signal } : {}),
        })
        return { ok: true, kind: `pdf:${ext}`, format: 'pdf', pdfPath, truncated: false, chars: 0 }
      } catch (reason) {
        if (format === 'pdf') {
          const message = String((reason as Error)?.message || reason)
          const missing = /ENOENT|not found|Cannot find/i.test(message)
          return {
            ok: false,
            code: missing ? 'libreoffice-missing' : 'convert-failed',
            error: missing
              ? 'LibreOffice is not installed; install it or set a soffice path to render this format as PDF'
              : `PDF conversion failed: ${message.slice(0, 200)}`,
          }
        }
        // `auto` keeps going: a text render beats no preview at all.
      }
    } else if (format === 'pdf') {
      return { ok: false, code: 'convert-failed', error: 'PDF output needs a cache directory' }
    }
  }

  try {
    const rendered = kind === 'docx'
      ? await renderDocx(options.file, maxHtmlBytes)
      : kind === 'excel'
        ? await renderExcel(options.file, {
          maxHtmlBytes,
          maxRows: Math.max(1, options.maxRows ?? MAX_TABLE_ROWS),
          maxCols: Math.max(1, options.maxCols ?? MAX_TABLE_COLS),
          maxSheets: Math.max(1, options.maxSheets ?? MAX_SHEETS),
        })
        : await renderText(options.file, ext, maxHtmlBytes)
    return { ok: true, kind: rendered.kind, format: 'html', html: rendered.html, truncated: rendered.truncated, chars: rendered.html.length }
  } catch (reason) {
    const error = reason as Error & { code?: string }
    const message = String(error?.message || reason)
    if (error?.code === 'missing-dependency') return { ok: false, code: 'missing-dependency', error: message }
    return { ok: false, code: 'convert-failed', error: `document render failed: ${message.slice(0, 200)}` }
  }
}
