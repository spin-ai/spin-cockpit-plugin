/**
 * Knowledge index database, ported from Cockpit Harness `electron/knowledge/db.mjs`.
 *
 * `kb.db` is a rebuildable index. The source files and wiki pages are the
 * source of truth; deleting this database loses no user content.
 */

import { mkdirSync } from 'node:fs'
import { dirname } from 'node:path'
import { DatabaseSync } from 'node:sqlite'

export const SCHEMA_VERSION = 2

const SCHEMA = `
CREATE TABLE IF NOT EXISTS meta (k TEXT PRIMARY KEY, v TEXT);

CREATE TABLE IF NOT EXISTS documents (
  id TEXT PRIMARY KEY,
  kb TEXT NOT NULL DEFAULT 'default',
  uri TEXT NOT NULL,
  title TEXT,
  kind TEXT,
  mime TEXT,
  parser TEXT,
  file_hash TEXT,
  pages_total INTEGER DEFAULT 0,
  status TEXT NOT NULL,
  index_mode TEXT,
  error_code TEXT,
  error_text TEXT,
  created_at INTEGER,
  indexed_at INTEGER,
  deleted_at INTEGER
);
CREATE UNIQUE INDEX IF NOT EXISTS documents_hash
  ON documents(kb, file_hash) WHERE file_hash IS NOT NULL AND deleted_at IS NULL;

CREATE TABLE IF NOT EXISTS chunks (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  doc_id TEXT NOT NULL,
  page_no INTEGER,
  heading TEXT,
  char_start INTEGER,
  char_end INTEGER,
  text TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS chunks_doc ON chunks(doc_id);

CREATE VIRTUAL TABLE IF NOT EXISTS chunk_fts USING fts5(bigram, tokenize='unicode61');

-- Citation snapshots survive document deletion; the wiki owns page citations,
-- this table is reserved for knowledge-side references.
CREATE TABLE IF NOT EXISTS citations (
  id TEXT PRIMARY KEY,
  from_kind TEXT,
  from_id TEXT,
  to_kind TEXT,
  to_id TEXT,
  doc_id TEXT,
  page_no INTEGER,
  chunk_id INTEGER,
  quote TEXT,
  locator TEXT,
  created_at INTEGER
);
CREATE INDEX IF NOT EXISTS citations_to ON citations(to_kind, to_id);

-- Vectors are opt-in: with no embedding endpoint configured this table stays
-- empty and search keeps reporting degraded: no-vector. Losing it costs a
-- re-ingest, never user content.
CREATE TABLE IF NOT EXISTS chunk_vec (
  chunk_id INTEGER PRIMARY KEY,
  dim INTEGER NOT NULL,
  vec BLOB NOT NULL
);
`

export function openKnowledgeDb(file: string): DatabaseSync {
  mkdirSync(dirname(file), { recursive: true })
  const db = new DatabaseSync(file)
  db.exec('PRAGMA journal_mode = WAL')
  db.exec('PRAGMA synchronous = NORMAL')
  db.exec(SCHEMA)
  const current = Number(getMeta(db, 'schema_version') || 0)
  if (current !== SCHEMA_VERSION) setMeta(db, 'schema_version', String(SCHEMA_VERSION))
  return db
}

export function getMeta(db: DatabaseSync, key: string): string | null {
  const row = db.prepare('SELECT v FROM meta WHERE k = ?').get(key) as { v?: string } | undefined
  return row?.v ?? null
}

export function setMeta(db: DatabaseSync, key: string, value: string): void {
  db.prepare('INSERT INTO meta(k, v) VALUES(?, ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v').run(key, value)
}

export function stats(db: DatabaseSync): {
  documents: number
  ready: number
  failed: number
  chunks: number
  citations: number
  vectors: number
  dim: number
  embeddingModel: string
  schemaVersion: number
} {
  const one = (sql: string): number => Number((db.prepare(sql).get() as { n?: number } | undefined)?.n ?? 0)
  return {
    documents: one('SELECT COUNT(*) AS n FROM documents WHERE deleted_at IS NULL'),
    ready: one("SELECT COUNT(*) AS n FROM documents WHERE status = 'ready' AND deleted_at IS NULL"),
    failed: one("SELECT COUNT(*) AS n FROM documents WHERE status = 'failed' AND deleted_at IS NULL"),
    chunks: one('SELECT COUNT(*) AS n FROM chunks'),
    citations: one('SELECT COUNT(*) AS n FROM citations'),
    vectors: one('SELECT COUNT(*) AS n FROM chunk_vec'),
    dim: Number(getMeta(db, 'embedding_dim') || 0),
    embeddingModel: getMeta(db, 'embedding_model') || '',
    schemaVersion: Number(getMeta(db, 'schema_version') || SCHEMA_VERSION),
  }
}

/** Store one vector as raw Float32 bytes; endianness is per host, like the original. */
export function packVector(vec: Float32Array): Buffer {
  return Buffer.from(vec.buffer, vec.byteOffset, vec.byteLength)
}

export function unpackVector(buf: Uint8Array): Float32Array {
  const copy = Buffer.from(buf)
  return new Float32Array(copy.buffer, copy.byteOffset, Math.floor(copy.byteLength / 4))
}
