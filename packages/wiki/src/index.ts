/**
 * `spin-cockpit-wiki` — Source → Page → Citation → Review knowledge base.
 *
 * Ported from Cockpit Harness `plugins/notes`. The data model and review
 * invariants are preserved; the Cockpit UI/API surface is replaced by model
 * tools, and storage lives in the dsh home instead of a plugin runtime.
 */

import { homedir } from 'node:os'
import { join } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import { defineTool } from '@deepseek-ai/dsh-tools'
import z from '@deepseek-ai/schemastery'
import { bulletsInSection, classifyFile, documentText, expandPath, hashText, parseFile } from 'spin-cockpit-shared'
import { curateMessages, parseCurated, spliceCurated } from './curate.js'
import { readFile, stat } from 'node:fs/promises'
import { extname } from 'node:path'
import { WikiStore } from './store.js'

export const name = 'cockpit-wiki'
export const inject = ['tools']

export interface Config {
  /** Directory holding wiki.json. Empty follows `~/.dsh/cockpit-plugin/wiki`. */
  dataDir: string
}

export const Config: z<Config> = z.object({
  dataDir: z.string().default(''),
})

function json(value: unknown): any {
  return JSON.parse(JSON.stringify(value))
}

function pretty(value: unknown, maxChars = 20_000): string {
  return JSON.stringify(value, null, 2).slice(0, maxChars)
}

function resolveDataDir(config: Config): string {
  return config.dataDir ? expandPath(config.dataDir) : join(homedir(), '.dsh', 'cockpit-plugin', 'wiki')
}

/** Call the current session's model when available; return null so callers can fall back. */
async function modelText(ctx: Context, exec: unknown, system: string, user: string): Promise<string | null> {
  const llm = (ctx as unknown as { llm?: { stream(options: unknown): AsyncIterable<any> } }).llm
  const agent = (exec as { agent?: { session?: { id?: string; requestHeader?: () => { config?: { provider?: string; model?: string } } } } }).agent
  const session = agent?.session
  const header = session?.requestHeader?.()
  const provider = header?.config?.provider
  const model = header?.config?.model
  if (!llm || !session?.id || !provider || !model) return null
  let text = ''
  let finished = false
  for await (const chunk of llm.stream({
    provider,
    model,
    system,
    messages: [{ role: 'user', content: [{ type: 'text', text: user }] }],
    sessionId: session.id,
    signal: (exec as { signal?: AbortSignal }).signal,
  })) {
    if (chunk?.type === 'text-delta') text += String(chunk.text || '')
    if (chunk?.type === 'finish') {
      finished = true
      const reason = chunk.reason
      if (reason?.kind === 'error' || reason?.kind === 'aborted') {
        throw new Error(`model stream ended with ${reason.kind}: ${reason.failure?.message || reason.failure?.code || 'unknown'}`)
      }
    }
  }
  if (!finished) throw new Error('model stream ended without a terminal finish')
  return text
}

export function apply(ctx: Context, config: Config): void {
  const store = new WikiStore(resolveDataDir(config))
  const curateCache = new Set<string>()

  ctx.tools.register(defineTool({
    name: 'cockpit_wiki_status',
    description: 'Show wiki counts and the data file path.',
    parameters: {},
    output: {
      schema: { type: 'json' },
      render(_args, value) {
        return [{ type: 'text', text: Object.entries(value as Record<string, unknown>).map(([key, item]) => `${key}: ${String(item)}`).join('\n') }]
      },
    },
    async execute(_args, exec) {
      exec.signal.throwIfAborted()
      return json(await store.status())
    },
  }))

  ctx.tools.register(defineTool({
    name: 'cockpit_wiki_search',
    description: 'Search wiki pages by title, summary, and body. Use before writing to avoid duplicating knowledge.',
    parameters: {
      query: { type: 'string', required: true, description: 'Words or a phrase to search for.' },
      limit: { type: 'number', description: 'Maximum hits (default 20, capped at 200).' },
    },
    output: {
      schema: { type: 'json' },
      render(_args, value) {
        const hits = (value as { hits?: Array<Record<string, unknown>> }).hits || []
        if (hits.length === 0) return [{ type: 'text', text: 'No matching wiki pages.' }]
        return [{
          type: 'text',
          text: hits.map((hit) => `- [${String(hit.status)}] ${String(hit.title)} (${String(hit.id)})\n  ${String(hit.snippet)}`).join('\n'),
        }]
      },
    },
    async execute(args, exec) {
      exec.signal.throwIfAborted()
      const hits = await store.search(args.query, args.limit)
      return json({ query: args.query, hits })
    },
  }))

  ctx.tools.register(defineTool({
    name: 'cockpit_wiki_page_get',
    description: 'Read one wiki page with its citations, sources, backlinks, and review status.',
    parameters: {
      id: { type: 'string', required: true, description: 'Page id, slug, or exact title.' },
    },
    output: {
      schema: { type: 'json' },
      render: (_args, value) => [{ type: 'text', text: pretty(value) }],
    },
    async execute(args, exec) {
      exec.signal.throwIfAborted()
      return json(await store.getPage(args.id))
    },
  }))

  ctx.tools.register(defineTool({
    name: 'cockpit_wiki_page_write',
    description: 'Create or update a draft wiki page. Reviewed and stale pages are never overwritten: the write becomes a pending human suggestion. A draft write that would drop a human-owned claim is refused.',
    parameters: {
      title: { type: 'string', required: true, description: 'Page title; used as the identity when no page id is given.' },
      content: { type: 'string', required: true, description: 'Full page markdown. Keep the H1 title and the 要点 / 原文摘录 / 相关 sections when updating.' },
      summary: { type: 'string', description: 'One-sentence summary shown in lists and search.' },
      sourceIds: { type: 'array', items: { type: 'string' }, description: 'Source ids backing this page.' },
      confidence: { type: 'string', enum: ['low', 'medium', 'high'], description: 'Author confidence in this page.' },
    },
    output: {
      schema: { type: 'json' },
      render: (_args, value) => [{ type: 'text', text: pretty(value) }],
    },
    async execute(args, exec) {
      exec.signal.throwIfAborted()
      const result = await store.writePage(args)
      return json(result)
    },
  }))

  ctx.tools.register(defineTool({
    name: 'cockpit_wiki_source_add',
    description: 'Add a source document to the wiki from text or a local file. PDF, Office, EPUB, and text files are extracted automatically. Duplicate content is reported instead of added twice.',
    parameters: {
      text: { type: 'string', description: 'Source text to import.' },
      path: { type: 'string', description: 'Local file to extract and import.' },
      title: { type: 'string', description: 'Source title; defaults to the file name or a generated label.' },
      uri: { type: 'string', description: 'Stable source URI used for de-duplication.' },
    },
    output: {
      schema: { type: 'json' },
      render: (_args, value) => [{ type: 'text', text: pretty(value) }],
    },
    async execute(args, exec) {
      exec.signal.throwIfAborted()
      let content = String(args.text || '').trim()
      let uri = String(args.uri || '').trim()
      let title = String(args.title || '').trim()
      if (args.path) {
        const file = expandPath(args.path)
        const info = await stat(file)
        const ext = extname(file)
        const buf = info.size <= 2 * 1024 * 1024 ? await readFile(file) : undefined
        const kind = classifyFile({ ext, size: info.size, ...(buf ? { buf } : {}) })
        if (kind.kind === 'binary') throw new Error(`${file} looks binary (${kind.reason})`)
        const parsed = await parseFile(file)
        content = documentText(parsed.pages)
        uri = uri || `file:${file}`
        title = title || (file.split('/').pop() || file)
        if (!content.trim()) throw new Error(`no text extracted from ${file} (${parsed.parser})`)
      }
      if (!content) throw new Error('provide text or path')
      exec.signal.throwIfAborted()
      return json(await store.importSource({ title, content, uri, kind: uri.startsWith('http') ? 'url' : args.path ? 'file' : 'text' }))
    },
  }))

  ctx.tools.register(defineTool({
    name: 'cockpit_wiki_source_list',
    description: 'List imported wiki sources without their full text.',
    parameters: {},
    output: {
      schema: { type: 'json' },
      render: (_args, value) => [{ type: 'text', text: pretty(value) }],
    },
    async execute(_args, exec) {
      exec.signal.throwIfAborted()
      return json({ sources: await store.listSources() })
    },
  }))

  ctx.tools.register(defineTool({
    name: 'cockpit_wiki_generate',
    description: 'Generate one draft page per source that does not have a page yet, with a citation and a deterministic skeleton. No model call.',
    parameters: {
      sourceIds: { type: 'array', items: { type: 'string' }, description: 'Only these sources; omit for all.' },
      limit: { type: 'number', description: 'Maximum pages to create (default 20).' },
    },
    output: {
      schema: { type: 'json' },
      render: (_args, value) => [{ type: 'text', text: pretty(value) }],
    },
    async execute(args, exec) {
      exec.signal.throwIfAborted()
      return json(await store.generateFromSources(args))
    },
  }))

  ctx.tools.register(defineTool({
    name: 'cockpit_wiki_curate',
    description: 'Normalize draft page outlines (要点 / 原文摘录 / 相关), add links between pages that share a source, and report pages that are protected or would lose a human claim. Reviewed and stale pages are never modified.',
    parameters: {
      dryRun: { type: 'boolean', description: 'Report what would change without writing (default false).' },
    },
    output: {
      schema: { type: 'json' },
      render: (_args, value) => [{ type: 'text', text: pretty(value) }],
    },
    async execute(args, exec) {
      exec.signal.throwIfAborted()
      return json(await store.curate({ dryRun: Boolean(args.dryRun) }))
    },
  }))

  ctx.tools.register(defineTool({
    name: 'cockpit_wiki_claim_check',
    description: 'Check whether a proposed page body still contains every human-owned claim. Use before a large rewrite.',
    parameters: {
      id: { type: 'string', required: true, description: 'Page id, slug, or exact title.' },
      content: { type: 'string', required: true, description: 'Proposed full page markdown.' },
    },
    output: {
      schema: { type: 'json' },
      render: (_args, value) => [{ type: 'text', text: pretty(value) }],
    },
    async execute(args, exec) {
      exec.signal.throwIfAborted()
      return json(await store.claimCheck(args.id, args.content))
    },
  }))

  ctx.tools.register(defineTool({
    name: 'cockpit_wiki_context',
    description: 'Return reviewed pages first, or the pages most relevant to a query, as compact prompt-ready markdown.',
    parameters: {
      query: { type: 'string', description: 'Optional topic. Omit for the general wiki index.' },
      maxChars: { type: 'number', description: 'Budget in characters (default 12000).' },
    },
    output: {
      schema: { type: 'string' },
      render: (_args, value) => [{ type: 'text', text: value }],
    },
    async execute(args, exec) {
      exec.signal.throwIfAborted()
      return store.context(args.query, args.maxChars)
    },
  }))

  ctx.tools.register(defineTool({
    name: 'cockpit_wiki_graph',
    description: 'Return wiki page/source nodes and citation/link edges for a graph view or duplicate analysis.',
    parameters: {},
    output: {
      schema: { type: 'json' },
      render: (_args, value) => [{ type: 'text', text: pretty(value) }],
    },
    async execute(_args, exec) {
      exec.signal.throwIfAborted()
      return json(await store.graph())
    },
  }))

  ctx.tools.register(defineTool({
    name: 'cockpit_wiki_ask',
    description: 'Answer a question from wiki pages. Tries the current session model with page citations; falls back to an extractive, page-referenced answer when no model route is available.',
    parameters: {
      question: { type: 'string', required: true, description: 'Question to answer from the wiki.' },
      limit: { type: 'number', description: 'Maximum pages considered (default 4).' },
      useModel: { type: 'boolean', description: 'Set false to force the extractive answer.' },
    },
    output: {
      schema: { type: 'json' },
      render(_args, value) {
        const result = value as { answer?: string; found?: boolean; via?: string; citations?: unknown[] }
        return [{ type: 'text', text: `${result.answer || ''}\n\n(${result.via || 'extractive'}, ${result.found ? `${(result.citations || []).length} citation(s)` : 'no supporting pages'})` }]
      },
    },
    async execute(args, exec) {
      exec.signal.throwIfAborted()
      const context = await store.askContext(args.question, Math.max(1, Math.min(Number(args.limit) || 4, 12)))
      if (args.useModel !== false && context.pages.length > 0) {
        try {
          const text = await modelText(
            ctx,
            exec,
            'Answer only from the candidate wiki pages. Cite each conclusion with [[page title]]. If the pages do not support an answer, say the wiki has no supporting content; never invent facts.',
            `Candidate pages:\n${context.pages.map((page, index) => `[${index + 1}] ${page.title}\n${page.content}`).join('\n\n')}\n\nQuestion: ${args.question}`,
          )
          if (text) {
            const cited = context.pages.filter((page) => text.includes(`[[${page.title}`))
            return json({
              found: cited.length > 0,
              answer: cited.length > 0 ? text : `The wiki has no content supporting this question.\n\n${text}`,
              citations: cited.map((page) => ({ pageId: page.id, title: page.title })),
              hits: context.hits,
              via: 'model',
              question: args.question,
            })
          }
        } catch {
          // Fall through to the deterministic answer instead of failing the tool.
        }
      }
      return json(await store.ask(args.question, Math.max(1, Math.min(Number(args.limit) || 4, 12))))
    },
  }))

  ctx.tools.register(defineTool({
    name: 'cockpit_wiki_curate_llm',
    description: 'Suggest a rewritten summary and bullet list for draft pages. The model only touches the summary and 要点; human claims are checked, and the result is queued as a suggestion rather than written to the page. Without a model route it produces a deterministic suggestion from the existing page.',
    parameters: {
      ids: { type: 'array', items: { type: 'string' }, description: 'Only these page ids.' },
      limit: { type: 'number', description: 'Maximum pages (default 8).' },
      force: { type: 'boolean', description: 'Ignore this session curate cache.' },
      dryRun: { type: 'boolean', description: 'Preview suggestions without writing them.' },
    },
    output: {
      schema: { type: 'json' },
      render: (_args, value) => [{ type: 'text', text: pretty(value) }],
    },
    async execute(args, exec) {
      exec.signal.throwIfAborted()
      const all = await store.listPages({ status: 'draft' })
      const wanted = args.ids?.length ? all.filter((page) => args.ids?.includes(page.id)) : all
      const picked = wanted.slice(0, Math.max(1, Math.min(Number(args.limit) || 8, 30)))
      const errors: string[] = []
      const queued: Array<Record<string, unknown>> = []
      let skipped = 0
      let via: 'model' | 'extractive' = 'extractive'
      for (const summary of picked) {
        try {
          const page = await store.getPage(summary.id)
          const hash = hashText(page.content)
          if (!args.force && curateCache.has(hash)) { skipped += 1; continue }
          let parsed: { summary: string; bullets: string[]; ok: boolean } | null = null
          try {
            const messages = curateMessages({
              title: page.title,
              summary: page.summary,
              content: page.content,
              citations: page.citations.map((citation) => ({ title: citation.sourceTitle, sourceId: citation.sourceId, quote: citation.quote })),
            })
            const text = await modelText(ctx, exec, messages[0]?.content || '', messages[1]?.content || '')
            if (text) {
              parsed = parseCurated(text)
              if (parsed.ok) via = 'model'
            }
          } catch { /* deterministic fallback */ }
          if (!parsed?.ok) {
            const paragraphs = page.content.split(/\n{2,}/).map((part) => part.replace(/^#+\s*/, '').replace(/\s+/g, ' ').trim()).filter((part) => part.length >= 8)
            const bullets = bulletsInSection(page.content, '要点').filter((point) => point !== '待整理').slice(0, 6)
            const fallbackBullets = bullets.length > 0 ? bullets : paragraphs.slice(1, 5).map((part) => part.slice(0, 60))
            parsed = {
              summary: page.summary || paragraphs[0]?.slice(0, 120) || '',
              bullets: fallbackBullets,
              ok: Boolean(page.summary || fallbackBullets.length > 0),
            }
          }
          if (!parsed || !parsed.ok) { errors.push(`${page.title}: no usable summary or bullets`); continue }
          const nextContent = spliceCurated(page.content, parsed)
          if (nextContent === page.content && parsed.summary === (page.summary || '')) { skipped += 1; continue }
          const claimCheck = await store.claimCheck(page.id, nextContent)
          if (!claimCheck.ok) {
            errors.push(`${page.title}: would lose ${String((claimCheck.missing as string[]).length)} human claim(s); skipped`)
            continue
          }
          if (args.dryRun) {
            queued.push({ pageId: page.id, title: page.title, summary: parsed.summary, bullets: parsed.bullets })
          } else {
            const result = await store.suggestSummary({
              pageId: page.id,
              content: nextContent,
              summary: parsed.summary,
              confidence: parsed.bullets.length >= 3 ? 'medium' : 'low',
              evidence: [{ kind: 'rule', id: 'curate.llm', quote: `rewrote summary and ${parsed.bullets.length} bullets` }],
            })
            curateCache.add(hash)
            queued.push(result)
          }
        } catch (error) {
          errors.push(`${summary.title}: ${String((error as Error).message || error)}`)
        }
      }
      return json({ candidates: all.length, picked: picked.length, queued: queued.length, skipped, via, dryRun: Boolean(args.dryRun), items: queued, errors })
    },
  }))

  ctx.tools.register(defineTool({
    name: 'cockpit_wiki_maintenance',
    description: 'Create pending suggestions for missing citations and duplicate pages. Similar pages are never merged automatically; accepting a merge creates a new draft page.',
    parameters: {
      dryRun: { type: 'boolean', description: 'Preview candidates without writing suggestions.' },
    },
    output: {
      schema: { type: 'json' },
      render(_args, value) {
        const result = value as { count?: number; dryRun?: boolean; created?: Array<Record<string, unknown>> }
        return [{ type: 'text', text: `${result.dryRun ? 'Dry run' : 'Queued'} ${result.count ?? 0} suggestion(s)\n${pretty(result.created || [])}` }]
      },
    },
    async execute(args, exec) {
      exec.signal.throwIfAborted()
      return json(await store.maintenance({ dryRun: Boolean(args.dryRun) }))
    },
  }))

  ctx.tools.register(defineTool({
    name: 'cockpit_wiki_suggestions',
    description: 'List wiki suggestions by status (pending by default).',
    parameters: {
      status: { type: 'string', enum: ['pending', 'accepted', 'rejected', 'needs_rebase'], description: 'Suggestion status.' },
      limit: { type: 'number', description: 'Maximum rows (default 100).' },
    },
    output: {
      schema: { type: 'json' },
      render(_args, value) {
        const items = (value as { suggestions?: Array<Record<string, unknown>> }).suggestions || []
        if (items.length === 0) return [{ type: 'text', text: 'No suggestions.' }]
        return [{ type: 'text', text: items.map((item) => `- [${String(item.kind)}/${String(item.status)}] ${String(item.title)} · ${String(item.id)}`).join('\n') }]
      },
    },
    async execute(args, exec) {
      exec.signal.throwIfAborted()
      return json({ suggestions: await store.suggestionList({ ...(args.status ? { status: args.status as 'pending' | 'accepted' | 'rejected' | 'needs_rebase' } : {}), limit: args.limit }) })
    },
  }))

  ctx.tools.register(defineTool({
    name: 'cockpit_wiki_vault_open',
    description: 'Open a local Markdown directory as a vault. Returns the indexed .md files; the path is remembered in wiki.json.',
    parameters: {
      path: { type: 'string', required: true, description: 'Directory path (supports ~).' },
    },
    output: {
      schema: { type: 'json' },
      render(_args, value) {
        const result = value as { path?: string; files?: unknown[]; error?: string }
        return [{ type: 'text', text: `Vault: ${result.path}\n${(result.files || []).length} Markdown file(s)${result.error ? `\nError: ${result.error}` : ''}` }]
      },
    },
    async execute(args, exec) {
      exec.signal.throwIfAborted()
      return json(await store.vaultOpen(args.path))
    },
  }))

  ctx.tools.register(defineTool({
    name: 'cockpit_wiki_vault_index',
    description: 'Refresh and list the currently open Markdown vault. Dot-directories and node_modules are ignored; files over 5MB are skipped.',
    parameters: {},
    output: {
      schema: { type: 'json' },
      render(_args, value) {
        const result = value as { path?: string; files?: Array<{ path: string; title: string; size: number }>; error?: string }
        if (!result.path) return [{ type: 'text', text: 'No vault is open.' }]
        return [{ type: 'text', text: `Vault: ${result.path}\n${(result.files || []).map((file) => `- ${file.path} · ${file.title} · ${file.size}B`).join('\n')}${result.error ? `\nError: ${result.error}` : ''}` }]
      },
    },
    async execute(_args, exec) {
      exec.signal.throwIfAborted()
      return json(await store.vaultIndex(true))
    },
  }))

  ctx.tools.register(defineTool({
    name: 'cockpit_wiki_vault_read',
    description: 'Read one Markdown file inside the open vault. Paths are relative to the vault root.',
    parameters: {
      path: { type: 'string', required: true, description: 'Relative Markdown path.' },
    },
    output: {
      schema: { type: 'json' },
      render(_args, value) {
        const result = value as { path?: string; title?: string; content?: string; mtime?: number }
        return [{ type: 'text', text: `# ${result.title || result.path}\n\n${result.content || ''}` }]
      },
    },
    async execute(args, exec) {
      exec.signal.throwIfAborted()
      return json(await store.vaultRead(args.path))
    },
  }))

  ctx.tools.register(defineTool({
    name: 'cockpit_wiki_vault_write',
    description: 'Write a Markdown file inside the open vault. Pass the mtime from a previous read to refuse overwriting an externally changed file.',
    parameters: {
      path: { type: 'string', required: true, description: 'Relative Markdown path.' },
      content: { type: 'string', required: true, description: 'Full file content.' },
      mtime: { type: 'number', description: 'Optional last-read mtime for conflict detection.' },
    },
    output: {
      schema: { type: 'json' },
      render: (_args, value) => [{ type: 'text', text: pretty(value) }],
    },
    async execute(args, exec) {
      exec.signal.throwIfAborted()
      return json(await store.vaultWrite({
        path: args.path,
        content: args.content,
        ...(args.mtime !== undefined ? { mtime: args.mtime } : {}),
      }))
    },
  }))

  ctx.tools.register(defineTool({
    name: 'cockpit_wiki_vault_import',
    description: 'Import one or all Markdown files from the open vault as wiki sources. Duplicate content is reported.',
    parameters: {
      path: { type: 'string', description: 'One relative Markdown path; omit to import all files.' },
      limit: { type: 'number', description: 'Maximum files to import (default 200).' },
    },
    output: {
      schema: { type: 'json' },
      render: (_args, value) => [{ type: 'text', text: pretty(value) }],
    },
    async execute(args, exec) {
      exec.signal.throwIfAborted()
      return json(await store.vaultImport({
        ...(args.path ? { path: args.path } : {}),
        ...(args.limit !== undefined ? { limit: args.limit } : {}),
      }))
    },
  }))

  ctx.tools.register(defineTool({
    name: 'cockpit_wiki_export',
    description: 'Export all wiki pages as Markdown files plus an index into a local export directory. Returns the directory path.',
    parameters: {},
    output: {
      schema: { type: 'json' },
      render: (_args, value) => [{ type: 'text', text: pretty(value) }],
    },
    async execute(_args, exec) {
      exec.signal.throwIfAborted()
      return json(await store.exportMarkdown())
    },
  }))

  ctx.tools.register(defineTool({
    name: 'cockpit_wiki_trash',
    description: 'List, restore, or permanently purge deleted wiki pages. Restore keeps the original page id and citations.',
    parameters: {
      action: { type: 'string', required: true, enum: ['list', 'restore', 'purge'], description: 'Trash operation.' },
      id: { type: 'string', description: 'Trash entry id for restore/purge; omit to purge all.' },
    },
    output: {
      schema: { type: 'json' },
      render: (_args, value) => [{ type: 'text', text: pretty(value) }],
    },
    async execute(args, exec) {
      exec.signal.throwIfAborted()
      if (args.action === 'list') return json({ entries: await store.trashList() })
      if (args.action === 'restore') {
        if (!args.id) throw new Error('id is required to restore')
        return json(await store.restoreTrash(args.id))
      }
      return json(await store.purgeTrash(args.id))
    },
  }))

  ctx.tools.register(defineTool({
    name: 'cockpit_wiki_revisions',
    description: 'List, read, or diff page revisions. `diff` compares the selected revision with the current page body.',
    parameters: {
      action: { type: 'string', required: true, enum: ['list', 'get', 'diff'], description: 'Revision operation.' },
      pageId: { type: 'string', description: 'Page id/slug/title for list.' },
      id: { type: 'string', description: 'Revision id for get/diff.' },
      limit: { type: 'number', description: 'Maximum revisions (default 50).' },
    },
    output: {
      schema: { type: 'json' },
      render: (_args, value) => [{ type: 'text', text: pretty(value) }],
    },
    async execute(args, exec) {
      exec.signal.throwIfAborted()
      if (args.action === 'list') {
        if (!args.pageId) throw new Error('pageId is required to list revisions')
        return json({ revisions: await store.revisionList(args.pageId, args.limit) })
      }
      if (!args.id) throw new Error('id is required')
      if (args.action === 'get') return json(await store.revisionGet(args.id))
      return json(await store.revisionDiff(args.id))
    },
  }))

  ctx.tools.register(defineTool({
    name: 'cockpit_wiki_review',
    description: 'Record a human review decision for a draft page. The agent must ask the user explicitly and must not call this on its own initiative.',
    parameters: {
      id: { type: 'string', required: true, description: 'Page id, slug, or exact title.' },
      decision: { type: 'string', required: true, enum: ['accept', 'reject', 'stale'], description: 'accept = reviewed, reject = back to draft, stale = source changed.' },
      feedback: { type: 'string', description: 'Review notes.' },
    },
    output: {
      schema: { type: 'json' },
      render: (_args, value) => [{ type: 'text', text: pretty(value) }],
    },
    async execute(args, exec) {
      exec.signal.throwIfAborted()
      return json(await store.reviewPage({ idOrSlug: args.id, decision: args.decision, feedback: args.feedback }))
    },
  }))

  ctx.tools.register(defineTool({
    name: 'cockpit_wiki_suggestion_resolve',
    description: 'Accept or reject a pending suggestion produced by writing to a reviewed page. Only use after the user explicitly decides.',
    parameters: {
      id: { type: 'string', required: true, description: 'Suggestion id.' },
      decision: { type: 'string', required: true, enum: ['accept', 'reject'], description: 'Human decision.' },
      feedback: { type: 'string', description: 'Optional note.' },
    },
    output: {
      schema: { type: 'json' },
      render: (_args, value) => [{ type: 'text', text: pretty(value) }],
    },
    async execute(args, exec) {
      exec.signal.throwIfAborted()
      return json(await store.resolveSuggestion(args))
    },
  }))

  ctx.logger.info(`[cockpit-wiki] data file ${store.file}`)
}
