/**
 * Knowledge ingest and read layer, ported from Cockpit Harness
 * `electron/knowledge/ingest.mjs` and `index.mjs`.
 *
 * Status machine: parsing → indexing → ready / failed. A duplicate content hash
 * in the same knowledge base is reported instead of indexed twice.
 */

import { createHash } from 'node:crypto'
import { createReadStream } from 'node:fs'
import { mkdir, readFile, stat, writeFile } from 'node:fs/promises'
import { basename, extname, join } from 'node:path'
import type { DatabaseSync } from 'node:sqlite'
import { bigramText, expandPath, parseFile } from 'spin-cockpit-shared'
import type { ParsedPage } from 'spin-cockpit-shared'
import { chunkPages } from './chunk.js'
import type { Chunk } from './chunk.js'
import { openKnowledgeDb, packVector, setMeta, stats } from './db.js'
import type { EmbeddingResult } from './embed.js'
import { pageImage } from './pageimage.js'
import { search } from './search.js'
import type { KnowledgeHit, SearchOptions, SearchResult } from './search.js'

export type DocumentStatus = 'parsing' | 'indexing' | 'ready' | 'failed' | 'stale' | 'deleted'

export interface KnowledgeDocument {
  id: string
  kb: string
  uri: string
  title: string
  kind: string
  mime: string
  parser: string
  fileHash: string
  pagesTotal: number
  status: DocumentStatus
  indexMode: string
  errorCode: string
  errorText: string
  createdAt: number
  indexedAt: number | null
}

interface DocumentRow {
  id: string
  kb: string
  uri: string
  title: string | null
  kind: string | null
  mime: string | null
  parser: string | null
  file_hash: string | null
  pages_total: number | null
  status: string
  index_mode: string | null
  error_code: string | null
  error_text: string | null
  created_at: number | null
  indexed_at: number | null
}

export interface IngestResult {
  ok: true
  docId: string
  duplicate: boolean
  chunks: number
  pages: number
  parser: string
  title: string
  uri: string
  /** `cloud-vector` when every chunk got a vector, else `local-fts-only`. */
  embedding: 'cloud-vector' | 'local-fts-only'
  vectors: number
  /** Set when embedding was attempted and failed; the text index is still usable. */
  embeddingError?: string
}

/**
 * One embedding provider bound to this store.
 *
 * `available: false` means "configured but unusable" (a missing key); search
 * reports that as `degraded: 'no-key'` rather than pretending it was never set
 * up. No embedder at all is the privacy default and reports `no-vector`.
 */
export interface Embedder {
  available: boolean
  reason?: 'no-key'
  model: string
  embed(texts: readonly string[], signal?: AbortSignal): Promise<EmbeddingResult>
}

export interface ReadResult {
  document: KnowledgeDocument
  chunks: Array<Chunk & { id: number }>
  pages: number[]
  totalChunks: number
}

function now(): number {
  return Date.now()
}

function docId(): string {
  return `doc_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`
}

async function hashFile(file: string): Promise<string> {
  const hash = createHash('sha256')
  for await (const chunk of createReadStream(file)) hash.update(chunk as Buffer)
  return hash.digest('hex')
}

function hashText(text: string): string {
  return createHash('sha256').update(String(text || '')).digest('hex')
}

function mapDocument(row: DocumentRow): KnowledgeDocument {
  return {
    id: row.id,
    kb: row.kb,
    uri: row.uri,
    title: row.title || row.uri,
    kind: row.kind || 'file',
    mime: row.mime || '',
    parser: row.parser || '',
    fileHash: row.file_hash || '',
    pagesTotal: Number(row.pages_total) || 0,
    status: (row.status as DocumentStatus) || 'failed',
    indexMode: row.index_mode || 'local-fts-only',
    errorCode: row.error_code || '',
    errorText: row.error_text || '',
    createdAt: Number(row.created_at) || 0,
    indexedAt: row.indexed_at === null ? null : Number(row.indexed_at),
  }
}

export class KnowledgeStore {
  readonly dir: string
  readonly file: string
  readonly maxFileBytes: number
  private readonly embedder: Embedder | undefined
  private db: DatabaseSync | null = null

  constructor(dir: string, options: { maxFileBytes?: number; embedder?: Embedder } = {}) {
    this.dir = dir
    this.file = join(dir, 'kb.db')
    this.maxFileBytes = options.maxFileBytes ?? 100 * 1024 * 1024
    this.embedder = options.embedder
  }

  private connection(): DatabaseSync {
    if (!this.db) this.db = openKnowledgeDb(this.file)
    return this.db
  }

  close(): void {
    this.db?.close()
    this.db = null
  }

  private findDocument(id: string): KnowledgeDocument | undefined {
    const row = this.connection().prepare(
      'SELECT * FROM documents WHERE id = ? AND deleted_at IS NULL',
    ).get(id) as DocumentRow | undefined
    return row ? mapDocument(row) : undefined
  }

  private upsertDocument(doc: {
    id: string
    kb: string
    uri: string
    title: string
    kind: string
    mime: string
    parser?: string
    fileHash: string
    pagesTotal?: number
    status: DocumentStatus
    indexMode?: string
    errorCode?: string
    errorText?: string
    createdAt?: number
    indexedAt?: number | null
  }): void {
    this.connection().prepare(`
      INSERT INTO documents(id, kb, uri, title, kind, mime, parser, file_hash, pages_total,
                            status, index_mode, error_code, error_text, created_at, indexed_at, deleted_at)
      VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,NULL)
      ON CONFLICT(id) DO UPDATE SET
        kb=excluded.kb, uri=excluded.uri, title=excluded.title, kind=excluded.kind, mime=excluded.mime,
        parser=excluded.parser, file_hash=excluded.file_hash, pages_total=excluded.pages_total,
        status=excluded.status, index_mode=excluded.index_mode, error_code=excluded.error_code,
        error_text=excluded.error_text, indexed_at=excluded.indexed_at, deleted_at=NULL
    `).run(
      doc.id, doc.kb, doc.uri, doc.title, doc.kind, doc.mime, doc.parser ?? null, doc.fileHash,
      doc.pagesTotal ?? 0, doc.status, doc.indexMode ?? 'local-fts-only',
      doc.errorCode ?? null, doc.errorText ?? null, doc.createdAt ?? now(), doc.indexedAt ?? null,
    )
  }

  private clearChunks(id: string): void {
    const db = this.connection()
    db.prepare('DELETE FROM chunk_vec WHERE chunk_id IN (SELECT id FROM chunks WHERE doc_id = ?)').run(id)
    db.prepare('DELETE FROM chunk_fts WHERE rowid IN (SELECT id FROM chunks WHERE doc_id = ?)').run(id)
    db.prepare('DELETE FROM chunks WHERE doc_id = ?').run(id)
  }

  /** Insert chunks and their FTS rows; returns the new chunk ids in order. */
  private insertChunks(id: string, chunks: readonly Chunk[]): number[] {
    const db = this.connection()
    const insert = db.prepare('INSERT INTO chunks(doc_id, page_no, heading, char_start, char_end, text) VALUES(?,?,?,?,?,?)')
    const insertFts = db.prepare('INSERT INTO chunk_fts(rowid, bigram) VALUES(?, ?)')
    const ids: number[] = []
    for (const chunk of chunks) {
      const info = insert.run(id, chunk.pageNo, chunk.heading, chunk.charStart, chunk.charEnd, chunk.text)
      const chunkId = Number(info.lastInsertRowid)
      insertFts.run(chunkId, bigramText(`${chunk.heading}\n${chunk.text}`))
      ids.push(chunkId)
    }
    return ids
  }

  private replaceChunks(id: string, chunks: readonly Chunk[]): number[] {
    const db = this.connection()
    db.exec('BEGIN')
    try {
      this.clearChunks(id)
      const ids = this.insertChunks(id, chunks)
      db.exec('COMMIT')
      return ids
    } catch (error) {
      db.exec('ROLLBACK')
      throw error
    }
  }

  /**
   * Embed every chunk of one document, replacing its vectors.
   *
   * A provider failure is deliberately *not* fatal: the keyword index is already
   * committed and `kb.db` is rebuildable, so the document stays searchable and
   * the caller gets the reason instead of losing the ingest.
   */
  private async indexVectors(ids: readonly number[], chunks: readonly Chunk[], signal?: AbortSignal): Promise<{ mode: 'cloud-vector' | 'local-fts-only'; vectors: number; error?: string }> {
    if (!this.embedder?.available) return { mode: 'local-fts-only', vectors: 0, ...(this.embedder?.reason ? { error: `embedding unavailable: ${this.embedder.reason}` } : {}) }
    try {
      const { vectors, dim, model } = await this.embedder.embed(chunks.map((chunk) => `${chunk.heading}\n${chunk.text}`), signal)
      if (vectors.length !== ids.length) {
        return { mode: 'local-fts-only', vectors: 0, error: `embedding count mismatch: ${vectors.length}/${ids.length}` }
      }
      const db = this.connection()
      const insert = db.prepare('INSERT OR REPLACE INTO chunk_vec(chunk_id, dim, vec) VALUES(?,?,?)')
      db.exec('BEGIN')
      try {
        ids.forEach((chunkId, index) => insert.run(chunkId, dim, packVector(vectors[index] as Float32Array)))
        db.exec('COMMIT')
      } catch (error) {
        db.exec('ROLLBACK')
        throw error
      }
      setMeta(db, 'embedding_dim', String(dim))
      setMeta(db, 'embedding_model', model)
      return { mode: 'cloud-vector', vectors: vectors.length }
    } catch (error) {
      return { mode: 'local-fts-only', vectors: 0, error: String((error as Error)?.message || error).slice(0, 300) }
    }
  }

  private duplicate(kb: string, fileHash: string, id: string): KnowledgeDocument | undefined {
    const row = this.connection().prepare(
      'SELECT * FROM documents WHERE kb = ? AND file_hash = ? AND deleted_at IS NULL',
    ).get(kb, fileHash) as DocumentRow | undefined
    if (!row || row.id === id) return undefined
    return mapDocument(row)
  }

  private fail(doc: {
    id: string
    kb: string
    uri: string
    title: string
    kind: string
    mime: string
    fileHash: string
    createdAt: number
  }, error: unknown): never {
    const value = error as { code?: string; message?: string }
    this.upsertDocument({
      ...doc,
      status: 'failed',
      errorCode: value.code || 'parse-error',
      errorText: String(value.message || error).slice(0, 500),
    })
    throw error
  }

  async ingestFile(fileInput: string, options: { kb?: string | undefined; title?: string | undefined; id?: string | undefined } = {}): Promise<IngestResult> {
    const file = expandPath(fileInput)
    const info = await stat(file)
    if (!info.isFile()) throw new Error(`not a file: ${file}`)
    if (info.size > this.maxFileBytes) throw new Error(`file is too large: ${info.size} > ${this.maxFileBytes} bytes`)
    const kb = options.kb || 'default'
    const title = options.title || basename(file)
    const id = options.id || docId()
    const fileHash = await hashFile(file)
    const duplicate = this.duplicate(kb, fileHash, id)
    if (duplicate) {
      return {
        ok: true,
        docId: duplicate.id,
        duplicate: true,
        chunks: 0,
        pages: duplicate.pagesTotal,
        parser: duplicate.parser,
        title: duplicate.title,
        uri: duplicate.uri,
        embedding: duplicate.indexMode === 'cloud-vector' ? 'cloud-vector' : 'local-fts-only',
        vectors: 0,
      }
    }
    const createdAt = now()
    const doc = {
      id, kb, uri: file, title, kind: 'file', mime: extname(file).toLowerCase().slice(1), fileHash, createdAt,
    }
    this.upsertDocument({ ...doc, status: 'parsing' })
    try {
      const parsed = await parseFile(file)
      if (parsed.pages.length === 0) throw Object.assign(new Error('parser returned no pages'), { code: 'empty' })
      const chunks = chunkPages(parsed.pages)
      if (chunks.length === 0) throw Object.assign(new Error('no indexable chunks'), { code: 'no-chunks' })
      this.upsertDocument({ ...doc, parser: parsed.parser, pagesTotal: parsed.pages.length, status: 'indexing' })
      const ids = this.replaceChunks(id, chunks)
      const embedding = await this.indexVectors(ids, chunks)
      this.upsertDocument({
        ...doc,
        parser: parsed.parser,
        pagesTotal: parsed.pages.length,
        status: 'ready',
        indexMode: embedding.mode,
        indexedAt: now(),
      })
      return {
        ok: true,
        docId: id,
        duplicate: false,
        chunks: chunks.length,
        pages: parsed.pages.length,
        parser: parsed.parser,
        title,
        uri: file,
        embedding: embedding.mode,
        vectors: embedding.vectors,
        ...(embedding.error ? { embeddingError: embedding.error } : {}),
      }
    } catch (error) {
      return this.fail(doc, error)
    }
  }

  async ingestText(markdown: string, options: { kb?: string | undefined; title?: string | undefined; uri?: string | undefined; id?: string | undefined } = {}): Promise<IngestResult> {
    const content = String(markdown || '')
    if (!content.trim()) throw new Error('text is empty')
    const kb = options.kb || 'default'
    const id = options.id || docId()
    const title = options.title || 'Untitled'
    const uri = options.uri || `text:${id}`
    const fileHash = hashText(content)
    const duplicate = this.duplicate(kb, fileHash, id)
    if (duplicate) {
      return {
        ok: true,
        docId: duplicate.id,
        duplicate: true,
        chunks: 0,
        pages: duplicate.pagesTotal,
        parser: duplicate.parser,
        title: duplicate.title,
        uri: duplicate.uri,
        embedding: duplicate.indexMode === 'cloud-vector' ? 'cloud-vector' : 'local-fts-only',
        vectors: 0,
      }
    }
    const createdAt = now()
    const doc = { id, kb, uri, title, kind: 'text', mime: 'text/markdown', fileHash, createdAt }
    this.upsertDocument({ ...doc, parser: 'text', status: 'parsing' })
    try {
      const pages: ParsedPage[] = [{ pageNo: 1, markdown: content }]
      const chunks = chunkPages(pages)
      if (chunks.length === 0) throw Object.assign(new Error('no indexable chunks'), { code: 'no-chunks' })
      const ids = this.replaceChunks(id, chunks)
      const embedding = await this.indexVectors(ids, chunks)
      this.upsertDocument({ ...doc, parser: 'text', pagesTotal: 1, status: 'ready', indexMode: embedding.mode, indexedAt: now() })
      return {
        ok: true,
        docId: id,
        duplicate: false,
        chunks: chunks.length,
        pages: 1,
        parser: 'text',
        title,
        uri,
        embedding: embedding.mode,
        vectors: embedding.vectors,
        ...(embedding.error ? { embeddingError: embedding.error } : {}),
      }
    } catch (error) {
      return this.fail(doc, error)
    }
  }

  /** Render one PDF page (or return an image source) and cache it under dataDir/files. */
  async pageImage(docId: string, pageNo = 1, options: { scale?: number } = {}): Promise<Record<string, unknown>> {
    const document = this.findDocument(docId)
    if (!document) throw new Error(`document not found: ${docId}`)
    if (document.kind !== 'file') throw new Error('page images are only available for file documents')
    const page = Math.max(1, Number(pageNo) || 1)
    const source = document.uri
    const extension = source.toLowerCase().endsWith('.pdf') ? 'png' : (document.mime || 'png')
    const directory = join(this.dir, 'files', document.id)
    const cacheFile = join(directory, `p${page}.${extension}`)
    try {
      const cached = await readFile(cacheFile)
      return { path: cacheFile, bytes: cached.length, width: 0, height: 0, mime: `image/${extension}`, cached: true }
    } catch { /* render below */ }
    const image = await pageImage(source, page, options)
    await mkdir(directory, { recursive: true })
    await writeFile(cacheFile, image.buffer)
    return {
      path: cacheFile,
      bytes: image.buffer.length,
      width: image.width,
      height: image.height,
      mime: image.mime,
      pages: image.pages ?? document.pagesTotal,
      cached: false,
    }
  }

  /** Candidate chunks for a model-backed answer. */
  async askContext(question: string, options: SearchOptions = {}, signal?: AbortSignal): Promise<SearchResult> {
    return this.searchWithEmbedding(question, options, signal)
  }

  /** Extractive answer used when no model route is available. */
  async ask(question: string, options: SearchOptions = {}, signal?: AbortSignal): Promise<Record<string, unknown>> {
    const result = await this.searchWithEmbedding(question, options, signal)
    if (result.hits.length === 0) {
      return { found: false, answer: 'No matching knowledge chunks.', citations: [], hits: [], via: 'extractive', degraded: result.degraded, question }
    }
    const citations = result.hits.map((hit, index) => ({
      ref: index + 1,
      docId: hit.docId,
      title: hit.docTitle,
      chunkId: hit.chunkId,
      pageNo: hit.pageNo,
      locator: hit.locator,
      quote: hit.text.slice(0, 200),
    }))
    const answer = result.hits
      .map((hit, index) => `- [${index + 1}] ${hit.docTitle} ${hit.locator}${hit.heading ? ` (${hit.heading})` : ''}: ${hit.text.replace(/\s+/g, ' ').slice(0, 320)}`)
      .join('\n')
    return { found: true, answer, citations, hits: result.hits, via: 'extractive', degraded: result.degraded, question }
  }

  search(query: string, options: SearchOptions = {}): SearchResult {
    return search(this.connection(), query, options)
  }

  /** What the embedding path is doing, for status output and review. */
  embeddingInfo(): { configured: boolean; available: boolean; model: string; reason?: string } {
    if (!this.embedder) return { configured: false, available: false, model: '' }
    return {
      configured: true,
      available: this.embedder.available,
      model: this.embedder.model,
      ...(this.embedder.reason ? { reason: this.embedder.reason } : {}),
    }
  }

  /**
   * Hybrid search: embed the query when a provider is available, otherwise run
   * keyword search and say why.
   *
   * The reason codes are distinct on purpose: `no-vector` means this deployment
   * never configured embeddings, `no-key` means it was configured but cannot
   * authenticate, `embed-failed` means the provider errored right now.
   */
  async searchWithEmbedding(query: string, options: SearchOptions = {}, signal?: AbortSignal): Promise<SearchResult> {
    const keyword = (degraded: SearchResult['degraded']): SearchResult => ({
      ...search(this.connection(), query, { ...options, mode: 'fts' }),
      degraded,
    })
    if ((options.mode ?? 'hybrid') === 'fts') return keyword(null)
    if (!this.embedder) return keyword('no-vector')
    if (!this.embedder.available) return keyword(this.embedder.reason ?? 'no-key')
    try {
      const { vectors } = await this.embedder.embed([query], signal)
      const queryVec = vectors[0]
      if (!queryVec?.length) return keyword('no-vector')
      return search(this.connection(), query, { ...options, queryVec, mode: 'hybrid' })
    } catch {
      // A provider outage must not make the local index unusable.
      return keyword('embed-failed')
    }
  }

  list(options: { kb?: string | undefined; status?: string | undefined; limit?: number | undefined } = {}): Array<KnowledgeDocument & { chunks: number }> {
    const params: unknown[] = []
    let sql = `SELECT d.*, (SELECT COUNT(*) FROM chunks c WHERE c.doc_id = d.id) AS chunk_count
               FROM documents d WHERE d.deleted_at IS NULL`
    if (options.kb) {
      sql += ' AND d.kb = ?'
      params.push(options.kb)
    }
    if (options.status) {
      sql += ' AND d.status = ?'
      params.push(options.status)
    }
    sql += ' ORDER BY d.created_at DESC LIMIT ?'
    params.push(Math.max(1, Math.min(Number(options.limit) || 100, 500)))
    const rows = this.connection().prepare(sql).all(...params as never[]) as unknown as Array<DocumentRow & { chunk_count: number }>
    return rows.map((row) => ({ ...mapDocument(row), chunks: Number(row.chunk_count) || 0 }))
  }

  read(id: string, options: { page?: number | undefined; chunkId?: number | undefined; maxChars?: number | undefined } = {}): ReadResult {
    const document = this.findDocument(id)
    if (!document) throw new Error(`document not found: ${id}`)
    const params: unknown[] = [id]
    let sql = 'SELECT id, page_no, heading, char_start, char_end, text FROM chunks WHERE doc_id = ?'
    if (options.page) {
      sql += ' AND page_no = ?'
      params.push(options.page)
    }
    if (options.chunkId) {
      sql += ' AND id = ?'
      params.push(options.chunkId)
    }
    sql += ' ORDER BY COALESCE(page_no, 0), COALESCE(char_start, 0)'
    const rows = this.connection().prepare(sql).all(...params as never[]) as Array<{
      id: number
      page_no: number | null
      heading: string | null
      char_start: number | null
      char_end: number | null
      text: string
    }>
    const maxChars = Math.max(200, Math.min(Number(options.maxChars) || 20_000, 200_000))
    let used = 0
    const chunks: Array<Chunk & { id: number }> = []
    for (const row of rows) {
      const text = String(row.text || '').slice(0, Math.max(0, maxChars - used))
      if (!text) break
      chunks.push({
        id: Number(row.id),
        pageNo: Number(row.page_no) || 1,
        heading: row.heading || '',
        charStart: Number(row.char_start) || 0,
        charEnd: Number(row.char_end) || 0,
        text,
      })
      used += text.length
    }
    const totalRow = this.connection().prepare('SELECT COUNT(*) AS n FROM chunks WHERE doc_id = ?').get(id) as { n?: number } | undefined
    return {
      document,
      chunks,
      pages: [...new Set(rows.map((row) => Number(row.page_no) || 1))],
      totalChunks: Number(totalRow?.n) || 0,
    }
  }

  remove(id: string): { removed: boolean } {
    const document = this.findDocument(id)
    if (!document) return { removed: false }
    const db = this.connection()
    db.exec('BEGIN')
    try {
      db.prepare("UPDATE documents SET status = 'deleted', deleted_at = ? WHERE id = ?").run(now(), id)
      this.clearChunks(id)
      db.exec('COMMIT')
    } catch (error) {
      db.exec('ROLLBACK')
      throw error
    }
    return { removed: true }
  }

  async reparse(id: string): Promise<IngestResult> {
    const document = this.findDocument(id)
    if (!document) throw new Error(`document not found: ${id}`)
    if (document.kind !== 'file') throw new Error('only file documents can be reparsed')
    return this.ingestFile(document.uri, { id: document.id, kb: document.kb, title: document.title })
  }

  status(): Record<string, unknown> {
    return {
      dataDir: this.dir,
      dataFile: this.file,
      ...stats(this.connection()),
      embedding: this.embeddingInfo(),
    }
  }

  /** Expose hits for tests without leaking the connection type. */
  hits(query: string, options: SearchOptions = {}): KnowledgeHit[] {
    return this.search(query, options).hits
  }
}
