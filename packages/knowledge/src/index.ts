/**
 * `spin-cockpit-knowledge` — local document index and page-level search.
 *
 * Ported from Cockpit Harness `electron/knowledge/`. Keyword search is the
 * default; vector search plus RRF is opt-in through an explicit embedding
 * endpoint, so a default deployment never sends document text off the host.
 */

import { homedir } from 'node:os'
import { join } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import { defineTool } from '@deepseek-ai/dsh-tools'
import z from '@deepseek-ai/schemastery'
import { expandPath } from 'spin-cockpit-shared'
import { embedTexts } from './embed.js'
import { KnowledgeStore } from './store.js'
import type { Embedder } from './store.js'
import type { KnowledgeHit } from './search.js'

export const name = 'cockpit-knowledge'
export const inject = ['tools']

export interface Config {
  /** Directory holding kb.db. Empty follows `~/.dsh/cockpit-plugin/knowledge`. */
  dataDir: string
  /** Default knowledge-base name used when a tool omits `kb`. */
  defaultKb: string
  /** Maximum source file size accepted by ingest. */
  maxFileBytes: number
  /** OpenAI-compatible embeddings endpoint. Empty keeps the index keyword-only. */
  embeddingUrl: string
  /** Embedding model id passed to that endpoint. */
  embeddingModel: string
  /** Literal bearer token. Prefer `embeddingApiKeyEnv` so keys stay out of files. */
  embeddingApiKey: string
  /** Environment variable holding the bearer token. */
  embeddingApiKeyEnv: string
  /** Inputs per embedding request. */
  embeddingBatch: number
  /** Embedding request timeout, in milliseconds. */
  embeddingTimeoutMs: number
  /** Use vectors for queries when a provider is configured. */
  vectorSearch: boolean
  /** RRF constant; 60 is the value the harness ships with. */
  rrfK: number
}

export const Config: z<Config> = z.object({
  dataDir: z.string().default(''),
  defaultKb: z.string().default('default'),
  maxFileBytes: z.number().default(100 * 1024 * 1024),
  embeddingUrl: z.string().default(''),
  embeddingModel: z.string().default(''),
  embeddingApiKey: z.string().default(''),
  embeddingApiKeyEnv: z.string().default('COCKPIT_EMBEDDING_KEY'),
  embeddingBatch: z.natural().default(16),
  embeddingTimeoutMs: z.natural().default(60_000),
  vectorSearch: z.boolean().default(true),
  rrfK: z.natural().default(60),
})

/** The composed defaults, for callers that mount the bundle directly (smoke, tests). */
export function defaults(): Config {
  return {
    dataDir: '',
    defaultKb: 'default',
    maxFileBytes: 100 * 1024 * 1024,
    embeddingUrl: '',
    embeddingModel: '',
    embeddingApiKey: '',
    embeddingApiKeyEnv: 'COCKPIT_EMBEDDING_KEY',
    embeddingBatch: 16,
    embeddingTimeoutMs: 60_000,
    vectorSearch: true,
    rrfK: 60,
  }
}

/** Fill a partial configuration with the composed defaults. */
export function withDefaults(partial: Partial<Config> | undefined): Config {
  return { ...defaults(), ...(partial ?? {}) }
}

/** Keys may come from config (discouraged) or from a named environment variable. */
function resolveEmbeddingKey(config: Config): string {
  if (config.embeddingApiKey) return config.embeddingApiKey
  const name = config.embeddingApiKeyEnv
  return name ? String(process.env[name] || '') : ''
}

/**
 * Build the store's embedding provider, or `undefined` when vectors are off.
 *
 * `available: false` (endpoint without a key) is kept rather than dropped: the
 * difference between "never configured" and "configured but unusable" is what
 * `degraded` reports to the user.
 */
function buildEmbedder(config: Config): Embedder | undefined {
  if (!config.embeddingUrl.trim() || !config.embeddingModel.trim()) return undefined
  const url = config.embeddingUrl.trim()
  const model = config.embeddingModel.trim()
  const apiKey = resolveEmbeddingKey(config)
  return {
    available: Boolean(apiKey),
    ...(apiKey ? {} : { reason: 'no-key' as const }),
    model,
    embed: (texts, signal) => embedTexts(texts, {
      url,
      model,
      apiKey,
      batch: config.embeddingBatch,
      timeoutMs: config.embeddingTimeoutMs,
      ...(signal ? { signal } : {}),
    }),
  }
}

function json(value: unknown): any {
  return JSON.parse(JSON.stringify(value))
}

function pretty(value: unknown, maxChars = 24_000): string {
  return JSON.stringify(value, null, 2).slice(0, maxChars)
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

function resolveDataDir(config: Config): string {
  return config.dataDir ? expandPath(config.dataDir) : join(homedir(), '.dsh', 'cockpit-plugin', 'knowledge')
}

function renderHits(hits: KnowledgeHit[]): string {
  if (hits.length === 0) return 'No matching knowledge chunks.'
  return hits.map((hit) => {
    const heading = hit.heading ? ` · ${hit.heading}` : ''
    return `- [${hit.docTitle} ${hit.locator}]${heading}\n  doc: ${hit.docId} · chunk: ${hit.chunkId}\n  ${hit.text.replace(/\s+/g, ' ').slice(0, 500)}`
  }).join('\n')
}

export function apply(ctx: Context, partial?: Partial<Config>): void {
  const config = withDefaults(partial)
  const embedder = buildEmbedder(config)
  const store = new KnowledgeStore(resolveDataDir(config), {
    maxFileBytes: config.maxFileBytes,
    ...(embedder ? { embedder } : {}),
  })
  const kb = (value?: string) => value || config.defaultKb
  const searchMode = (value?: string) => value === 'fts' ? 'fts' as const : (config.vectorSearch ? 'hybrid' as const : 'fts' as const)

  ctx.tools.register(defineTool({
    name: 'cockpit_kb_status',
    description: 'Show knowledge-base counts, vector-index state, schema version, and the database path.',
    parameters: {},
    output: {
      schema: { type: 'json' },
      render: (_args, value) => [{ type: 'text', text: pretty(value) }],
    },
    async execute(_args, exec) {
      exec.signal.throwIfAborted()
      return json(store.status())
    },
  }))

  ctx.tools.register(defineTool({
    name: 'cockpit_kb_ingest',
    description: 'Parse a local document (PDF, Office, EPUB, text) or raw text, split it into citable chunks, add it to the local keyword index, and embed the chunks when an embedding endpoint is configured. Duplicate content is reported instead of indexed twice.',
    parameters: {
      path: { type: 'string', description: 'Local file to ingest.' },
      text: { type: 'string', description: 'Raw markdown/text to ingest instead of a file.' },
      title: { type: 'string', description: 'Display title; defaults to the file name.' },
      uri: { type: 'string', description: 'Stable URI for text sources.' },
      kb: { type: 'string', description: 'Knowledge-base name; defaults to the plugin default.' },
    },
    output: {
      schema: { type: 'json' },
      render: (_args, value) => [{ type: 'text', text: pretty(value) }],
    },
    async execute(args, exec) {
      exec.signal.throwIfAborted()
      const targetKb = kb(args.kb)
      if (args.path) {
        const result = await store.ingestFile(args.path, { kb: targetKb, ...(args.title ? { title: args.title } : {}) })
        exec.signal.throwIfAborted()
        return json({ ...result, kb: targetKb })
      }
      if (args.text) {
        const result = await store.ingestText(args.text, { kb: targetKb, ...(args.title ? { title: args.title } : {}), ...(args.uri ? { uri: args.uri } : {}) })
        exec.signal.throwIfAborted()
        return json({ ...result, kb: targetKb })
      }
      throw new Error('provide path or text')
    },
  }))

  ctx.tools.register(defineTool({
    name: 'cockpit_kb_search',
    description: 'Search indexed documents. Uses keyword (bigram FTS) search plus vector search with reciprocal rank fusion when an embedding endpoint is configured. Returns citable chunks with document id, page locator, and text. Use cockpit_kb_read to read a whole page or document.',
    parameters: {
      query: { type: 'string', required: true, description: 'Words or a natural-language question.' },
      limit: { type: 'number', description: 'Maximum hits (default 8, capped at 50).' },
      kb: { type: 'string', description: 'Knowledge-base name; defaults to the plugin default.' },
      docIds: { type: 'array', items: { type: 'string' }, description: 'Restrict search to these document ids.' },
      mode: { type: 'string', enum: ['hybrid', 'fts'], description: 'hybrid (default) fuses keyword and vector hits; fts stays local and never calls the embedding endpoint.' },
    },
    output: {
      schema: { type: 'json' },
      render(_args, value) {
        const result = value as { hits?: KnowledgeHit[]; degraded?: string; mode?: string; ftsCount?: number; vecCount?: number }
        const body = renderHits(result.hits || [])
        const note = result.degraded === 'no-vector'
          ? '(search mode: local keyword only; vector search is not configured)'
          : result.degraded === 'no-key'
            ? '(search mode: local keyword only; embedding endpoint is configured but has no key)'
            : result.degraded === 'embed-failed'
              ? '(search mode: local keyword only; the embedding endpoint failed, the local index was used)'
              : `(search mode: ${result.mode} · keyword ${result.ftsCount ?? 0} · vector ${result.vecCount ?? 0})`
        return [{ type: 'text', text: `${body}\n\n${note}` }]
      },
    },
    async execute(args, exec) {
      exec.signal.throwIfAborted()
      return json(await store.searchWithEmbedding(args.query, {
        limit: Math.max(1, Math.min(Number(args.limit) || 8, 50)),
        kb: kb(args.kb),
        mode: searchMode(args.mode),
        rrfK: config.rrfK,
        ...(args.docIds ? { docIds: args.docIds } : {}),
      }, exec.signal))
    },
  }))

  ctx.tools.register(defineTool({
    name: 'cockpit_kb_read',
    description: 'Read indexed chunks for one document, optionally limited to one page or one chunk. Includes document metadata and page locators.',
    parameters: {
      docId: { type: 'string', required: true, description: 'Document id returned by ingest/search/list.' },
      page: { type: 'number', description: 'Only this page number.' },
      chunkId: { type: 'number', description: 'Only this chunk id.' },
      maxChars: { type: 'number', description: 'Maximum characters to return (default 20000).' },
    },
    output: {
      schema: { type: 'json' },
      render(_args, value) {
        const result = value as { document?: { title?: string; uri?: string; parser?: string; status?: string }; chunks?: Array<{ pageNo: number; heading: string; text: string; id: number }>; totalChunks?: number }
        const doc = result.document || {}
        const header = `Document: ${doc.title || ''}\nURI: ${doc.uri || ''}\nParser: ${doc.parser || ''} · status: ${doc.status || ''} · chunks: ${result.totalChunks ?? 0}`
        const body = (result.chunks || []).map((chunk) => `\n--- p${chunk.pageNo}${chunk.heading ? ` · ${chunk.heading}` : ''} (chunk ${chunk.id}) ---\n${chunk.text}`).join('')
        return [{ type: 'text', text: `${header}${body}` }]
      },
    },
    async execute(args, exec) {
      exec.signal.throwIfAborted()
      return json(store.read(args.docId, {
        ...(args.page !== undefined ? { page: args.page } : {}),
        ...(args.chunkId !== undefined ? { chunkId: args.chunkId } : {}),
        ...(args.maxChars !== undefined ? { maxChars: args.maxChars } : {}),
      }))
    },
  }))

  ctx.tools.register(defineTool({
    name: 'cockpit_kb_list',
    description: 'List indexed documents without their text, optionally filtered by knowledge base or status.',
    parameters: {
      kb: { type: 'string', description: 'Knowledge-base name; defaults to all.' },
      status: { type: 'string', enum: ['parsing', 'indexing', 'ready', 'failed', 'stale'], description: 'Only this status.' },
      limit: { type: 'number', description: 'Maximum documents (default 100).' },
    },
    output: {
      schema: { type: 'json' },
      render(_args, value) {
        const docs = (value as { documents?: Array<Record<string, unknown>> }).documents || []
        if (docs.length === 0) return [{ type: 'text', text: 'No indexed documents.' }]
        return [{
          type: 'text',
          text: docs.map((doc) => `- ${String(doc.title)} (${String(doc.id)})\n  ${String(doc.status)} · ${String(doc.chunks)} chunks · ${String(doc.pagesTotal)} pages · ${String(doc.uri)}`).join('\n'),
        }]
      },
    },
    async execute(args, exec) {
      exec.signal.throwIfAborted()
      return json({ documents: store.list({
        ...(args.kb ? { kb: args.kb } : {}),
        ...(args.status ? { status: args.status } : {}),
        ...(args.limit !== undefined ? { limit: args.limit } : {}),
      }) })
    },
  }))

  ctx.tools.register(defineTool({
    name: 'cockpit_kb_remove',
    description: 'Remove a document from the knowledge index. The source file is not deleted.',
    parameters: {
      docId: { type: 'string', required: true, description: 'Document id.' },
    },
    output: {
      schema: { type: 'json' },
      render: (_args, value) => [{ type: 'text', text: pretty(value) }],
    },
    async execute(args, exec) {
      exec.signal.throwIfAborted()
      return json(store.remove(args.docId))
    },
  }))

  ctx.tools.register(defineTool({
    name: 'cockpit_kb_reparse',
    description: 'Re-read and re-index one file document in place. Use after the source file changed or a parser was fixed.',
    parameters: {
      docId: { type: 'string', required: true, description: 'Document id.' },
    },
    output: {
      schema: { type: 'json' },
      render: (_args, value) => [{ type: 'text', text: pretty(value) }],
    },
    async execute(args, exec) {
      exec.signal.throwIfAborted()
      const result = await store.reparse(args.docId)
      exec.signal.throwIfAborted()
      return json(result)
    },
  }))

  ctx.tools.register(defineTool({
    name: 'cockpit_kb_page_image',
    description: 'Render one PDF page (or return an image source) as a cached PNG/JPEG file and return its path. Pass that path to cockpit_vision_parse for layout-aware parsing.',
    parameters: {
      docId: { type: 'string', required: true, description: 'Document id.' },
      pageNo: { type: 'number', description: '1-based page number (default 1).' },
      scale: { type: 'number', description: 'PDF render scale (default 1.6).' },
    },
    output: {
      schema: { type: 'json' },
      render(_args, value) {
        const result = value as { path?: string; bytes?: number; width?: number; height?: number; mime?: string; cached?: boolean }
        return [{ type: 'text', text: `Page image: ${result.path}\n${result.mime || 'image/png'} · ${result.bytes || 0} bytes${result.width ? ` · ${result.width}×${result.height}` : ''}${result.cached ? ' · cached' : ''}\nUse cockpit_vision_parse { image: "${result.path}" } to parse it.` }]
      },
    },
    async execute(args, exec) {
      exec.signal.throwIfAborted()
      return json(await store.pageImage(args.docId, args.pageNo, args.scale !== undefined ? { scale: args.scale } : {}))
    },
  }))

  ctx.tools.register(defineTool({
    name: 'cockpit_kb_ask',
    description: 'Answer a question from indexed documents with page/chunk citations. Tries the current session model; falls back to an extractive, citation-bearing answer when no model route is available.',
    parameters: {
      question: { type: 'string', required: true, description: 'Question to answer from the knowledge base.' },
      limit: { type: 'number', description: 'Maximum candidate chunks (default 6).' },
      kb: { type: 'string', description: 'Knowledge-base name; defaults to the plugin default.' },
      docIds: { type: 'array', items: { type: 'string' }, description: 'Restrict to these document ids.' },
      useModel: { type: 'boolean', description: 'Set false to force the extractive answer.' },
    },
    output: {
      schema: { type: 'json' },
      render(_args, value) {
        const result = value as { answer?: string; found?: boolean; via?: string; citations?: unknown[] }
        return [{ type: 'text', text: `${result.answer || ''}\n\n(${result.via || 'extractive'}, ${result.found ? `${(result.citations || []).length} citation(s)` : 'no supporting chunks'})` }]
      },
    },
    async execute(args, exec) {
      exec.signal.throwIfAborted()
      const limit = Math.max(1, Math.min(Number(args.limit) || 6, 20))
      const searchOptions = {
        limit,
        kb: kb(args.kb),
        mode: searchMode(undefined),
        rrfK: config.rrfK,
        ...(args.docIds ? { docIds: args.docIds } : {}),
      }
      const result = await store.searchWithEmbedding(args.question, searchOptions, exec.signal)
      if (args.useModel !== false && result.hits.length > 0) {
        try {
          const text = await modelText(
            ctx,
            exec,
            'Answer only from the candidate knowledge chunks. Put [n] after each conclusion, matching the chunk number. If the chunks do not support an answer, say no relevant material was found; never use outside knowledge.',
            `Candidate chunks:\n${result.hits.map((hit, index) => `[${index + 1}] ${hit.docTitle} ${hit.locator}${hit.heading ? ` (${hit.heading})` : ''}\n${hit.text}`).join('\n\n')}\n\nQuestion: ${args.question}`,
          )
          if (text) {
            const used = new Set<number>()
            for (const match of text.matchAll(/\[(\d+)\]/g)) {
              const index = Number(match[1])
              if (index >= 1 && index <= result.hits.length) used.add(index)
            }
            const citations = [...used].sort((a, b) => a - b).map((index) => {
              const hit = result.hits[index - 1]
              return hit ? {
                ref: index,
                docId: hit.docId,
                title: hit.docTitle,
                chunkId: hit.chunkId,
                pageNo: hit.pageNo,
                locator: hit.locator,
                quote: hit.text.slice(0, 200),
              } : null
            }).filter(Boolean)
            return json({
              found: citations.length > 0,
              answer: citations.length > 0 ? text : `No indexed material supports this question.\n\n${text}`,
              citations,
              hits: result.hits,
              via: 'model',
              degraded: result.degraded,
              question: args.question,
            })
          }
        } catch { /* fall back to extractive */ }
      }
      return json(await store.ask(args.question, searchOptions, exec.signal))
    },
  }))

  ctx.effect(() => () => store.close())
  ctx.logger.info(`[cockpit-knowledge] db ${store.file}`)
}
