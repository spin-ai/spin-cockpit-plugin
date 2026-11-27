/**
 * Search over the local index: BM25 keyword hits, optional cosine vector hits,
 * fused with Reciprocal Rank Fusion. Ported from Cockpit Harness
 * `electron/knowledge/search.mjs`.
 *
 * The vector half is opt-in and pass-through: this module only sees a query
 * vector. Deciding whether to embed at all belongs to the caller (and to the
 * deployment's configuration), so a build without an endpoint still reports
 * `degraded: 'no-vector'` instead of pretending hybrid search happened.
 */

import type { DatabaseSync } from 'node:sqlite'
import { queryText } from 'spin-cockpit-shared'
import { cosine } from './embed.js'
import { unpackVector } from './db.js'

export const DEFAULTS = { ftsLimit: 30, vecLimit: 30, topK: 8, rrfK: 60 }

/** Why a hybrid request came back keyword-only; `null` means vectors were used. */
export type SearchDegraded = 'no-vector' | 'no-key' | 'embed-failed' | null

export interface KnowledgeHit {
  chunkId: number
  docId: string
  docTitle: string
  pageNo: number
  heading: string
  text: string
  score: number
  locator: string
  /** Which retrieval path produced (or ranked) this hit. */
  sources?: Array<'fts' | 'vec'>
}

export interface SearchOptions {
  limit?: number | undefined
  kb?: string | undefined
  docIds?: string[] | undefined
  /** Query embedding; presence switches the request to hybrid. */
  queryVec?: Float32Array | undefined
  /** `fts` skips the vector half even when a query vector is supplied. */
  mode?: 'hybrid' | 'fts' | undefined
  rrfK?: number | undefined
}

export interface SearchResult {
  hits: KnowledgeHit[]
  ftsCount: number
  vecCount: number
  mode: 'fts' | 'hybrid'
  degraded: SearchDegraded
}

export function ftsSearch(db: DatabaseSync, query: string, options: SearchOptions = {}): KnowledgeHit[] {
  const tokens = queryText(query).split(' ').filter(Boolean).slice(0, 24)
  // FTS5 treats space-separated terms as AND; a natural-language question would
  // then match nothing. OR lets bm25 do the ranking, as in the harness.
  const match = tokens.length > 1 ? tokens.join(' OR ') : tokens[0] || ''
  if (!match) return []
  const params: unknown[] = [match]
  let sql = `
    SELECT c.id, c.doc_id, c.page_no, c.heading, c.text, bm25(chunk_fts) AS rank,
           d.title AS doc_title
    FROM chunk_fts
    JOIN chunks c ON c.id = chunk_fts.rowid
    JOIN documents d ON d.id = c.doc_id
    WHERE chunk_fts MATCH ? AND d.deleted_at IS NULL`
  if (options.kb) {
    sql += ' AND d.kb = ?'
    params.push(options.kb)
  }
  if (options.docIds?.length) {
    sql += ` AND c.doc_id IN (${options.docIds.map(() => '?').join(',')})`
    params.push(...options.docIds)
  }
  sql += ' ORDER BY rank LIMIT ?'
  params.push(options.limit ?? DEFAULTS.ftsLimit)
  const rows = db.prepare(sql).all(...params as never[]) as Array<{
    id: number
    doc_id: string
    page_no: number | null
    heading: string | null
    text: string
    rank: number
    doc_title: string | null
  }>
  return rows.map((row) => ({
    chunkId: Number(row.id),
    docId: row.doc_id,
    docTitle: row.doc_title || row.doc_id,
    pageNo: Number(row.page_no) || 1,
    heading: row.heading || '',
    text: row.text,
    // bm25 is "smaller is better"; flip it so every score reads "bigger is better".
    score: -Number(row.rank || 0),
    locator: `p${Number(row.page_no) || 1}`,
    sources: ['fts' as const],
  }))
}

/**
 * Brute-force cosine over every stored vector of matching dimension.
 *
 * Measured in the harness at ~15ms for 20k × 1024 per query, which is fine up to
 * ~100k chunks; beyond that this becomes the obvious thing to replace.
 */
export function vectorSearch(db: DatabaseSync, queryVec: Float32Array | undefined, options: SearchOptions = {}): KnowledgeHit[] {
  if (!queryVec?.length) return []
  const params: unknown[] = [queryVec.length]
  let sql = `
    SELECT v.chunk_id, v.vec, c.doc_id, c.page_no, c.heading, c.text, d.title AS doc_title
    FROM chunk_vec v
    JOIN chunks c ON c.id = v.chunk_id
    JOIN documents d ON d.id = c.doc_id
    WHERE v.dim = ? AND d.deleted_at IS NULL`
  if (options.kb) {
    sql += ' AND d.kb = ?'
    params.push(options.kb)
  }
  if (options.docIds?.length) {
    sql += ` AND c.doc_id IN (${options.docIds.map(() => '?').join(',')})`
    params.push(...options.docIds)
  }
  const rows = db.prepare(sql).all(...params as never[]) as Array<{
    chunk_id: number
    vec: Uint8Array
    doc_id: string
    page_no: number | null
    heading: string | null
    text: string
    doc_title: string | null
  }>
  const scored = rows.map((row) => ({
    row,
    score: cosine(queryVec, unpackVector(row.vec)),
  }))
  scored.sort((a, b) => b.score - a.score)
  return scored.slice(0, options.limit ?? DEFAULTS.vecLimit).map(({ row, score }) => ({
    chunkId: Number(row.chunk_id),
    docId: row.doc_id,
    docTitle: row.doc_title || row.doc_id,
    pageNo: Number(row.page_no) || 1,
    heading: row.heading || '',
    text: row.text,
    score,
    locator: `p${Number(row.page_no) || 1}`,
    sources: ['vec' as const],
  }))
}

/** Reciprocal Rank Fusion: fuses lists without aligning score scales. */
export function rrf(lists: ReadonlyArray<readonly KnowledgeHit[]>, options: { k?: number } = {}): KnowledgeHit[] {
  const k = options.k ?? DEFAULTS.rrfK
  const merged = new Map<number, KnowledgeHit & { best: number }>()
  for (const list of lists) {
    list.forEach((hit, rank) => {
      const add = 1 / (k + rank + 1)
      const previous = merged.get(hit.chunkId)
      if (previous) {
        previous.score += add
        previous.best = Math.max(previous.best, hit.score)
        for (const source of hit.sources || []) {
          if (!previous.sources?.includes(source)) previous.sources?.push(source)
        }
        return
      }
      merged.set(hit.chunkId, { ...hit, score: add, best: hit.score, sources: [...(hit.sources || [])] })
    })
  }
  return [...merged.values()]
    .sort((a, b) => b.score - a.score)
    .map(({ best: _best, ...hit }) => hit)
}

/** Merge adjacent hits from the same document, and cap three hits per document. */
export function mergeAdjacent(hits: readonly KnowledgeHit[], limit: number): KnowledgeHit[] {
  const out: KnowledgeHit[] = []
  const seenDocs = new Map<string, number>()
  for (const hit of hits) {
    const prev = out[out.length - 1]
    const sameDoc = prev && prev.docId === hit.docId && Math.abs(prev.pageNo - hit.pageNo) <= 1
    if (sameDoc && out.length <= limit * 2) {
      prev.text = `${prev.text}\n…\n${hit.text}`
      prev.locator = prev.pageNo === hit.pageNo ? prev.locator : `${prev.locator}–p${hit.pageNo}`
      for (const source of hit.sources || []) {
        if (!prev.sources?.includes(source)) prev.sources?.push(source)
      }
      continue
    }
    const count = seenDocs.get(hit.docId) || 0
    if (count >= 3) continue
    seenDocs.set(hit.docId, count + 1)
    out.push({ ...hit })
    if (out.length >= limit) break
  }
  return out.slice(0, limit)
}

/**
 * Fuse the two lists and return the top hits.
 *
 * `degraded` is only set when the caller asked for hybrid and no vector was
 * available; an intentionally keyword-only request is not a degradation.
 */
export function search(db: DatabaseSync, query: string, options: SearchOptions = {}): SearchResult {
  const fts = ftsSearch(db, query, { ...options, limit: DEFAULTS.ftsLimit })
  const mode = options.mode ?? 'hybrid'
  const useVec = mode !== 'fts' && Boolean(options.queryVec?.length)
  const vec = useVec ? vectorSearch(db, options.queryVec, { ...options, limit: DEFAULTS.vecLimit }) : []
  const fused = vec.length ? rrf([fts, vec], { k: options.rrfK ?? DEFAULTS.rrfK }) : fts
  return {
    hits: mergeAdjacent(fused, options.limit ?? DEFAULTS.topK),
    ftsCount: fts.length,
    vecCount: vec.length,
    mode: useVec ? 'hybrid' : 'fts',
    degraded: mode === 'hybrid' && !useVec ? 'no-vector' : null,
  }
}
