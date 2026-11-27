/**
 * `spin-cockpit-docs` — document extraction and Office rendering as model tools.
 *
 * Ported from Cockpit Harness `electron/knowledge/parse.mjs` and
 * `electron/doc-preview.mjs`. The plugin owns no document storage: it reads one
 * path, returns canonical page-bounded markdown, or renders that document to
 * HTML / a cached PDF. The only directory it writes is the configured render
 * cache, and LibreOffice is opt-out per deployment.
 */

import type { Context } from '@deepseek-ai/cordis'
import { defineTool } from '@deepseek-ai/dsh-tools'
import {
  classifyFile,
  documentText,
  expandPath,
  needsVlm,
  parseFile,
  renderOffice,
} from 'spin-cockpit-shared'
import { readFile, stat } from 'node:fs/promises'
import { extname } from 'node:path'
import { Config, resolveSofficeCacheDir, withDefaults } from './config.js'
import type { Config as ConfigShape } from './config.js'

export { Config }
export type { Config as CockpitDocsConfig } from './config.js'

export const name = 'cockpit-docs'
export const inject = ['tools']

const MAX_CHARS = 120_000

interface DocPage {
  pageNo: number
  markdown: string
}

function render(args: { path: string; maxChars?: number }, value: { path: string; parser: string; pages: DocPage[]; chars: number; needsVlm: boolean; truncated: boolean }) {
  const header = [
    `Document: ${value.path}`,
    `Parser: ${value.parser} · pages: ${value.pages.length} · characters: ${value.chars}${value.truncated ? ' (truncated)' : ''}`,
    value.needsVlm ? 'Warning: low text density; this document may be scanned and need a vision model.' : '',
  ].filter(Boolean).join('\n')
  const body = value.pages.map((page) => (value.pages.length > 1 ? `\n--- page ${page.pageNo} ---\n${page.markdown}` : page.markdown)).join('\n')
  return [{ type: 'text' as const, text: `${header}\n\n${body}`.trim() }]
}

function renderOfficeCard(_args: { path: string; format?: string }, value: { path: string; kind: string; format: 'html' | 'pdf'; html?: string; pdfPath?: string; truncated: boolean; chars: number }) {
  const head = [
    `Office render: ${value.path}`,
    `Kind: ${value.kind} · format: ${value.format}${value.truncated ? ' · truncated' : ''}`,
  ]
  if (value.pdfPath) head.push(`PDF: ${value.pdfPath}`)
  if (typeof value.html === 'string') {
    head.push(`HTML: ${value.chars} characters`)
    head.push(value.html.slice(0, 6_000))
  }
  return [{ type: 'text' as const, text: head.join('\n') }]
}

export function apply(ctx: Context, partial?: Partial<ConfigShape>): void {
  const config = withDefaults(partial)
  const cacheDir = resolveSofficeCacheDir(config)
  ctx.tools.register(defineTool({
    name: 'cockpit_doc_read',
    description: 'Read a local PDF, Word (.docx), Excel (.xlsx/.xls), PowerPoint (.pptx), EPUB, or text file and return its text as markdown pages. Use this before summarizing or ingesting a document.',
    parameters: {
      path: { type: 'string', required: true, description: 'Absolute path, or a path relative to the current working directory.' },
      maxChars: { type: 'number', description: `Maximum characters to return (default ${MAX_CHARS}).` },
    },
    output: {
      schema: {
        type: 'object',
        properties: {
          path: { type: 'string' },
          parser: { type: 'string' },
          pages: {
            type: 'array',
            items: {
              type: 'object',
              properties: {
                pageNo: { type: 'number' },
                markdown: { type: 'string' },
              },
              additionalProperties: false,
            },
          },
          chars: { type: 'number' },
          needsVlm: { type: 'boolean' },
          truncated: { type: 'boolean' },
        },
        additionalProperties: false,
      },
      render,
    },
    async execute(args, exec) {
      exec.signal.throwIfAborted()
      const file = expandPath(args.path)
      const info = await stat(file)
      const ext = extname(file)
      const buf = info.size <= 2 * 1024 * 1024 ? await readFile(file) : undefined
      const kind = classifyFile({ ext, size: info.size, ...(buf ? { buf } : {}) })
      if (kind.kind === 'binary') {
        throw new Error(`${file} looks binary (${kind.reason}); use a dedicated viewer or cockpit_vision_parse for images`)
      }
      const parsed = await parseFile(file)
      exec.signal.throwIfAborted()
      const limit = Math.max(1, Math.min(Number(args.maxChars) || MAX_CHARS, 2_000_000))
      const full = documentText(parsed.pages)
      let remaining = limit
      const pages = []
      for (const page of parsed.pages) {
        if (remaining <= 0) break
        const markdown = page.markdown.slice(0, remaining)
        remaining -= markdown.length
        pages.push({ pageNo: page.pageNo, markdown })
      }
      return {
        path: file,
        parser: parsed.parser,
        pages,
        chars: full.length,
        needsVlm: needsVlm(parsed.pages),
        truncated: pages.length < parsed.pages.length || pages.some((page, index) => page.markdown.length < (parsed.pages[index]?.markdown.length || 0)),
      }
    },
  }))

  ctx.tools.register(defineTool({
    name: 'cockpit_office_render',
    description: 'Render a local Office file (.docx / .xlsx / .xlsm / .xls / .ods / .pptx / .ppt / .doc / .odt / .epub / .rtf) to HTML, or to a cached PDF when LibreOffice is available. Use this when layout matters (spreadsheet rows, slide formatting); use cockpit_doc_read when only the text matters.',
    parameters: {
      path: { type: 'string', required: true, description: 'Absolute path, or a path relative to the current working directory.' },
      format: {
        type: 'string',
        enum: ['auto', 'html', 'pdf'],
        description: 'auto (default) renders docx and sheets as HTML, other formats as PDF when LibreOffice exists; html never spawns LibreOffice; pdf requires it.',
      },
    },
    output: {
      schema: { type: 'json' },
      render: renderOfficeCard,
    },
    async execute(args, exec) {
      exec.signal.throwIfAborted()
      const file = expandPath(args.path)
      const format = args.format === 'html' || args.format === 'pdf' ? args.format : 'auto'
      const value = await renderOffice({
        file,
        format,
        cacheDir,
        soffice: config.sofficePath ? expandPath(config.sofficePath) : null,
        enableLibreOffice: config.enableLibreOffice,
        maxBytes: config.maxFileBytes,
        maxHtmlBytes: config.maxHtmlBytes,
        signal: exec.signal,
      })
      if (!value.ok) throw new Error(`${file}: ${value.error}`)
      exec.signal.throwIfAborted()
      return {
        path: file,
        kind: value.kind,
        format: value.format,
        ...(value.html === undefined ? {} : { html: value.html }),
        ...(value.pdfPath === undefined ? {} : { pdfPath: value.pdfPath }),
        truncated: value.truncated,
        chars: value.chars,
      }
    },
  }))
}
