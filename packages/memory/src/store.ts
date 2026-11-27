/**
 * Memory store, ported from Cockpit Harness `electron/memory/index.mjs`.
 *
 * Scope: L2 observations (notes), L2–L4 entries, injection budget, the four
 * kinds of forgetting, and Dream maintenance suggestions. L1 transcript search
 * is deliberately left to the host's session query; `mem.db` only stores
 * pointers and conclusions, never the source transcript.
 */

import { mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { bigramTokens } from 'spin-cockpit-shared'

export const LAYERS = ['L1', 'L2', 'L3', 'L4'] as const
export type Layer = (typeof LAYERS)[number]
export const NOTE_KINDS = ['rule', 'gotcha', 'guess', 'preference', 'decision'] as const
export type NoteKind = (typeof NOTE_KINDS)[number]
export type NoteStatus = 'new' | 'verified' | 'stale' | 'rejected'
export type SuggestionAction = 'fix' | 'build' | 'fill' | 'promote' | 'prune' | 'merge' | 'correct' | 'rewrite'
export type SuggestionStatus = 'pending' | 'accepted' | 'rejected'

const NOTE_TTL_DAYS: Record<NoteKind, number | null> = { rule: null, decision: null, gotcha: 180, preference: 90, guess: 14 }
const INJECT = { verifiedNotes: 8, pendingNotes: 4, noteRatio: 0.25, noteMax: 2000, noteChars: 120, entryChars: 160 }
const DAY = 86_400_000
const NOTE_MAX_CHARS = 400
const DREAM_DAY_LIMIT = 200
const MERGE_CONTAINMENT = 0.9
const MERGE_MIN_TOKENS = 4

const SCHEMA = `
CREATE TABLE IF NOT EXISTS meta (k TEXT PRIMARY KEY, v TEXT);
CREATE TABLE IF NOT EXISTS notes (
  id TEXT PRIMARY KEY,
  body TEXT NOT NULL,
  kind TEXT NOT NULL DEFAULT 'guess',
  confidence REAL NOT NULL DEFAULT 0.4,
  source_kind TEXT,
  source_ref TEXT,
  status TEXT NOT NULL,
  tags TEXT,
  expires_at INTEGER,
  dedupe_key TEXT,
  created_at INTEGER,
  updated_at INTEGER
);
CREATE INDEX IF NOT EXISTS notes_status ON notes(status, expires_at);
CREATE INDEX IF NOT EXISTS notes_dedupe ON notes(dedupe_key);
CREATE TABLE IF NOT EXISTS entries (
  id TEXT PRIMARY KEY,
  layer TEXT NOT NULL,
  title TEXT NOT NULL,
  body TEXT NOT NULL,
  source_refs TEXT,
  status TEXT NOT NULL,
  valid_from INTEGER,
  invalid_at INTEGER,
  superseded_by TEXT,
  supersedes TEXT,
  hit_count INTEGER DEFAULT 0,
  last_hit_at INTEGER,
  sort_order INTEGER,
  created_at INTEGER,
  updated_at INTEGER
);
CREATE INDEX IF NOT EXISTS entries_layer ON entries(layer, status);
CREATE INDEX IF NOT EXISTS entries_valid ON entries(invalid_at, valid_from);
CREATE TABLE IF NOT EXISTS suggestions (
  id TEXT PRIMARY KEY,
  action TEXT NOT NULL,
  title TEXT NOT NULL,
  detail TEXT,
  payload TEXT,
  target_kind TEXT,
  target_id TEXT,
  sources TEXT,
  sig TEXT NOT NULL,
  status TEXT NOT NULL,
  created_at INTEGER,
  resolved_at INTEGER
);
CREATE INDEX IF NOT EXISTS suggestions_status ON suggestions(status);
CREATE TABLE IF NOT EXISTS rejects (sig TEXT PRIMARY KEY, at INTEGER, times INTEGER DEFAULT 1);
CREATE TABLE IF NOT EXISTS inject_log (
  id TEXT PRIMARY KEY,
  run_id TEXT,
  at INTEGER,
  budget INTEGER,
  chars INTEGER,
  version INTEGER,
  dropped INTEGER,
  items TEXT,
  cited TEXT
);
CREATE TABLE IF NOT EXISTS note_revisions (
  id TEXT PRIMARY KEY,
  note_id TEXT NOT NULL,
  body TEXT NOT NULL,
  at INTEGER,
  source TEXT
);
CREATE INDEX IF NOT EXISTS note_revisions_note ON note_revisions(note_id, at);
`

export interface Note {
  id: string
  body: string
  kind: NoteKind
  confidence: number
  sourceKind: string
  sourceRef: string
  status: NoteStatus
  tags: string[]
  expiresAt: number
  expired: boolean
  createdAt: number
  updatedAt: number
}

export interface Entry {
  id: string
  layer: Layer
  title: string
  body: string
  sourceRefs: string[]
  status: 'active' | 'archived'
  validFrom: number
  invalidAt: number
  supersededBy: string
  supersedes: string[]
  hitCount: number
  lastHitAt: number
  sortOrder: number | null
  pinned: boolean
  createdAt: number
  updatedAt: number
}

export interface Suggestion {
  id: string
  action: SuggestionAction
  title: string
  detail: string
  payload: unknown
  targetKind: string
  targetId: string
  sources: string[]
  sig: string
  status: SuggestionStatus
  createdAt: number
  resolvedAt: number | null
}

export interface InjectItem {
  id: string
  layer: string
  title: string
  chars: number
  included: boolean
  reason: string
  score: number
}

const uid = (prefix: string) => `${prefix}${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`
const now = () => Date.now()
const clip = (value: unknown, length: number): string => {
  const text = String(value ?? '').replace(/\s+/g, ' ').trim()
  return text.length > length ? `${text.slice(0, length - 1)}…` : text
}
const clamp = (value: unknown, low = 0, high = 1): number => Math.min(high, Math.max(low, Number.isFinite(Number(value)) ? Number(value) : 0))
const J = <T>(value: string | null | undefined, fallback: T): T => {
  try { return value ? JSON.parse(value) as T : fallback } catch { return fallback }
}
const normalize = (value: unknown): string => String(value ?? '').toLowerCase()
  .replace(/[\s\u3000]+/g, '')
  .replace(/[，。！？；：、“”‘’（）《》【】…—·,.!?;:'"()[\]<>_\-~`|/\\]+/g, '')

function dedupeKey(text: string): string {
  const value = normalize(text)
  let hash = 0x811c9dc5
  for (let index = 0; index < value.length; index += 1) {
    hash ^= value.charCodeAt(index)
    hash = Math.imul(hash, 0x01000193) >>> 0
  }
  return `${value.length}:${hash.toString(36)}`
}

function expiryFor(kind: NoteKind, at: number): number | null {
  const days = NOTE_TTL_DAYS[kind]
  return days === null ? null : at + days * DAY
}

function dayKey(date = new Date()): string {
  return `${date.getFullYear()}-${date.getMonth() + 1}-${date.getDate()}`
}

function containment(a: Set<string>, b: Set<string>): number {
  if (a.size === 0 || b.size === 0) return 0
  let intersection = 0
  for (const token of a) if (b.has(token)) intersection += 1
  return intersection / Math.min(a.size, b.size)
}

function signatureTokens(text: string): string[] {
  const raw = String(text ?? '').match(/`[^`]{3,40}`|[a-zA-Z][a-zA-Z0-9_.:/-]{4,}/g) || []
  const out: string[] = []
  for (const token of raw) {
    const value = normalize(token.replace(/`/g, ''))
    if (value.length >= 5 && !out.includes(value)) out.push(value)
  }
  return out.slice(0, 6)
}

function scoreEntry(entry: Entry, at: number): number {
  let score = 0
  if (entry.pinned) score += 50
  if (entry.sourceRefs.length > 0) score += 30
  score += entry.layer === 'L4' ? 15 : entry.layer === 'L3' ? 8 : 0
  if (at - entry.updatedAt < 14 * DAY) score += 10
  score += Math.log1p(entry.hitCount || 0)
  return score
}

function scoreNote(note: Note, at: number): number {
  let score = (note.status === 'verified' ? 20 : 6) + note.confidence * 10
  if (at - note.updatedAt < 7 * DAY) score += 5
  return score
}

interface NoteRow {
  id: string
  body: string
  kind: string
  confidence: number
  source_kind: string | null
  source_ref: string | null
  status: string
  tags: string | null
  expires_at: number | null
  dedupe_key: string | null
  created_at: number
  updated_at: number
}

interface EntryRow {
  id: string
  layer: string
  title: string
  body: string
  source_refs: string | null
  status: string
  valid_from: number | null
  invalid_at: number | null
  superseded_by: string | null
  supersedes: string | null
  hit_count: number | null
  last_hit_at: number | null
  sort_order: number | null
  created_at: number
  updated_at: number
}

interface SuggestionRow {
  id: string
  action: string
  title: string
  detail: string | null
  payload: string | null
  target_kind: string | null
  target_id: string | null
  sources: string | null
  sig: string
  status: string
  created_at: number
  resolved_at: number | null
}

export class MemoryStore {
  readonly dir: string
  readonly file: string
  private db: DatabaseSync | null = null

  constructor(dir: string) {
    this.dir = dir
    this.file = join(dir, 'mem.db')
    mkdirSync(dir, { recursive: true })
  }

  private connection(): DatabaseSync {
    if (!this.db) {
      const db = new DatabaseSync(this.file)
      db.exec('PRAGMA journal_mode = WAL')
      db.exec('PRAGMA synchronous = NORMAL')
      db.exec(SCHEMA)
      this.db = db
    }
    return this.db
  }

  close(): void {
    this.db?.close()
    this.db = null
  }

  private rows<T>(sql: string, params: unknown[] = []): T[] {
    return this.connection().prepare(sql).all(...params as never[]) as T[]
  }

  private one<T>(sql: string, params: unknown[] = []): T | undefined {
    return this.connection().prepare(sql).get(...params as never[]) as T | undefined
  }

  private run(sql: string, params: unknown[] = []): void {
    this.connection().prepare(sql).run(...params as never[])
  }

  private metaGet<T>(key: string): T | null {
    const row = this.one<{ v?: string }>('SELECT v FROM meta WHERE k = ?', [key])
    return J<T | null>(row?.v, null)
  }

  private metaSet(key: string, value: unknown): void {
    this.run('INSERT INTO meta(k, v) VALUES(?, ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v', [key, JSON.stringify(value)])
  }

  private bumpVersion(): number {
    const next = (Number(this.metaGet<number>('memory_version')) || 0) + 1
    this.metaSet('memory_version', next)
    return next
  }

  version(): number {
    return Number(this.metaGet<number>('memory_version')) || 0
  }

  private noteRow(row: NoteRow): Note {
    return {
      id: row.id,
      body: row.body,
      kind: NOTE_KINDS.includes(row.kind as NoteKind) ? row.kind as NoteKind : 'guess',
      confidence: Number(row.confidence ?? 0.4),
      sourceKind: row.source_kind || '',
      sourceRef: row.source_ref || '',
      status: row.status as NoteStatus,
      tags: J<string[]>(row.tags, []),
      expiresAt: Number(row.expires_at) || 0,
      expired: Boolean(row.expires_at && row.expires_at <= now()),
      createdAt: Number(row.created_at) || 0,
      updatedAt: Number(row.updated_at) || 0,
    }
  }

  private entryRow(row: EntryRow): Entry {
    return {
      id: row.id,
      layer: row.layer as Layer,
      title: row.title,
      body: row.body,
      sourceRefs: J<string[]>(row.source_refs, []),
      status: row.status as Entry['status'],
      validFrom: Number(row.valid_from || row.created_at) || 0,
      invalidAt: Number(row.invalid_at) || 0,
      supersededBy: row.superseded_by || '',
      supersedes: J<string[]>(row.supersedes, []),
      hitCount: Number(row.hit_count) || 0,
      lastHitAt: Number(row.last_hit_at) || 0,
      sortOrder: row.sort_order === null ? null : Number(row.sort_order),
      pinned: row.sort_order !== null,
      createdAt: Number(row.created_at) || 0,
      updatedAt: Number(row.updated_at) || 0,
    }
  }

  private suggestionRow(row: SuggestionRow): Suggestion {
    return {
      id: row.id,
      action: row.action as SuggestionAction,
      title: row.title,
      detail: row.detail || '',
      payload: J<unknown>(row.payload, null),
      targetKind: row.target_kind || '',
      targetId: row.target_id || '',
      sources: J<string[]>(row.sources, []),
      sig: row.sig,
      status: row.status as SuggestionStatus,
      createdAt: Number(row.created_at) || 0,
      resolvedAt: row.resolved_at === null ? null : Number(row.resolved_at),
    }
  }

  // ── observations (L2 notes) ───────────────────────────────────────────
  noteAdd(input: {
    body: string
    kind?: NoteKind
    confidence?: number
    sourceKind?: string
    sourceRef: string
    tags?: string[]
    expiresAt?: number | null
  }): Note & { deduped: boolean } {
    const text = String(input.body || '').trim()
    if (!text) throw new Error('observation body is required')
    if (!String(input.sourceRef || '').trim()) throw new Error('an observation needs sourceKind + sourceRef')
    if (text.length > NOTE_MAX_CHARS) throw new Error(`observation is too long (${text.length} > ${NOTE_MAX_CHARS}); write an entry or page instead`)
    const kind = NOTE_KINDS.includes(input.kind as NoteKind) ? input.kind as NoteKind : 'guess'
    const confidence = clamp(input.confidence ?? (kind === 'guess' ? 0.4 : 0.6))
    const at = now()
    const expires = input.expiresAt === undefined ? expiryFor(kind, at) : (Number(input.expiresAt) || null)
    const key = dedupeKey(text)
    const duplicate = this.one<NoteRow>('SELECT * FROM notes WHERE dedupe_key = ?', [key])
    if (duplicate) {
      const refreshed = duplicate.status === 'verified' ? null : (expires ?? duplicate.expires_at)
      this.run(
        'UPDATE notes SET confidence=?, source_kind=?, source_ref=?, expires_at=?, updated_at=? WHERE id=?',
        [clamp(Math.max(Number(duplicate.confidence) || 0, confidence) + 0.1), input.sourceKind || duplicate.source_kind, input.sourceRef, refreshed, at, duplicate.id],
      )
      this.bumpVersion()
      return { ...this.noteRow(this.one<NoteRow>('SELECT * FROM notes WHERE id = ?', [duplicate.id]) as NoteRow), deduped: true }
    }
    const id = uid('n')
    this.run(
      'INSERT INTO notes(id, body, kind, confidence, source_kind, source_ref, status, tags, expires_at, dedupe_key, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)',
      [id, text, kind, confidence, input.sourceKind || 'manual', input.sourceRef, 'new', JSON.stringify(input.tags || []), expires, key, at, at],
    )
    this.bumpVersion()
    return { ...this.noteRow(this.one<NoteRow>('SELECT * FROM notes WHERE id = ?', [id]) as NoteRow), deduped: false }
  }

  noteList(options: { status?: NoteStatus | undefined; kind?: NoteKind | undefined; limit?: number | undefined } = {}): Note[] {
    const where: string[] = []
    const params: unknown[] = []
    if (options.status) { where.push('status = ?'); params.push(options.status) }
    if (options.kind) { where.push('kind = ?'); params.push(options.kind) }
    const limit = Math.max(1, Math.min(Number(options.limit) || 100, 500))
    const sql = `SELECT * FROM notes ${where.length ? `WHERE ${where.join(' AND ')}` : ''} ORDER BY created_at DESC LIMIT ?`
    return this.rows<NoteRow>(sql, [...params, limit]).map((row) => this.noteRow(row))
  }

  noteSetStatus(id: string, status: NoteStatus): Note {
    if (!['new', 'verified', 'stale', 'rejected'].includes(status)) throw new Error('invalid note status')
    const at = now()
    if (status === 'verified') this.run('UPDATE notes SET status=?, expires_at=NULL, updated_at=? WHERE id=?', [status, at, id])
    else this.run('UPDATE notes SET status=?, updated_at=? WHERE id=?', [status, at, id])
    this.bumpVersion()
    const row = this.one<NoteRow>('SELECT * FROM notes WHERE id = ?', [id])
    if (!row) throw new Error(`note not found: ${id}`)
    return this.noteRow(row)
  }

  noteRewrite(input: { id: string; body: string; source?: string }): Note {
    const row = this.one<NoteRow>('SELECT * FROM notes WHERE id = ?', [input.id])
    if (!row) throw new Error('note not found')
    const next = String(input.body || '').trim()
    if (!next) throw new Error('rewritten body is empty')
    if (next.length > NOTE_MAX_CHARS) throw new Error(`rewritten body is too long (${next.length} > ${NOTE_MAX_CHARS})`)
    if (next === row.body) throw new Error('rewrite made no change')
    const at = now()
    this.run('INSERT INTO note_revisions(id, note_id, body, at, source) VALUES (?,?,?,?,?)', [uid('rv'), input.id, row.body, at, input.source || 'human'])
    this.run('UPDATE notes SET body=?, dedupe_key=?, updated_at=? WHERE id=?', [next, dedupeKey(next), at, input.id])
    this.bumpVersion()
    return this.noteRow(this.one<NoteRow>('SELECT * FROM notes WHERE id = ?', [input.id]) as NoteRow)
  }

  noteRevisions(id: string, limit = 20): Array<{ id: string; body: string; at: number; source: string }> {
    return this.rows<{ id: string; body: string; at: number; source: string }>(
      'SELECT id, body, at, source FROM note_revisions WHERE note_id = ? ORDER BY at DESC LIMIT ?',
      [id, Math.max(1, Math.min(limit, 100))],
    )
  }

  /** Decay keeps the row but stops injecting it. */
  noteDecay(id: string): Note {
    this.run('UPDATE notes SET expires_at=?, updated_at=? WHERE id=?', [now(), now(), id])
    this.bumpVersion()
    return this.noteRow(this.one<NoteRow>('SELECT * FROM notes WHERE id = ?', [id]) as NoteRow)
  }

  noteRemove(id: string): { removed: boolean } {
    this.run('DELETE FROM notes WHERE id = ?', [id])
    this.bumpVersion()
    return { removed: true }
  }

  // ── entries (L2–L4) ──────────────────────────────────────────────────
  entryUpsert(input: { id?: string; layer?: Layer; title: string; body?: string; sources?: string[] }): Entry {
    const layer = input.layer || 'L4'
    if (!LAYERS.includes(layer)) throw new Error('layer must be L1–L4')
    const title = String(input.title || '').trim()
    if (!title) throw new Error('entry title is required')
    const at = now()
    if (input.id) {
      const existing = this.one<EntryRow>('SELECT * FROM entries WHERE id = ?', [input.id])
      if (existing) {
        this.run(
          "UPDATE entries SET layer=?, title=?, body=?, source_refs=?, status='active', updated_at=? WHERE id=?",
          [layer, title, String(input.body || '').slice(0, 8000), JSON.stringify(input.sources || []), at, input.id],
        )
        this.bumpVersion()
        return this.entryRow(this.one<EntryRow>('SELECT * FROM entries WHERE id = ?', [input.id]) as EntryRow)
      }
    }
    const id = input.id || uid('m')
    this.run(
      "INSERT INTO entries(id, layer, title, body, source_refs, status, valid_from, supersedes, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?,?,?)",
      [id, layer, title, String(input.body || '').slice(0, 8000), JSON.stringify(input.sources || []), 'active', at, '[]', at, at],
    )
    this.bumpVersion()
    return this.entryRow(this.one<EntryRow>('SELECT * FROM entries WHERE id = ?', [id]) as EntryRow)
  }

  entryList(options: {
    layer?: Layer | undefined
    status?: 'active' | 'archived' | undefined
    includeInvalidated?: boolean | undefined
    asOf?: number | undefined
    query?: string | undefined
    limit?: number | undefined
  } = {}): Entry[] {
    const limit = Math.max(1, Math.min(Number(options.limit) || 200, 500))
    if (options.asOf) return this.entryAsOf({ at: options.asOf, layer: options.layer, limit })
    const where: string[] = ['status = ?']
    const params: unknown[] = [options.status || 'active']
    if (!options.includeInvalidated) where.push('invalid_at IS NULL')
    if (options.layer) { where.push('layer = ?'); params.push(options.layer) }
    if (options.query) {
      const tokens = [...new Set(bigramTokens(options.query, { maxTokens: 8 }))]
      if (tokens.length > 0) {
        where.push(tokens.map(() => '(title LIKE ? OR body LIKE ?)').join(' AND '))
        for (const token of tokens) params.push(`%${token}%`, `%${token}%`)
      }
    }
    const sql = `SELECT * FROM entries WHERE ${where.join(' AND ')} ORDER BY COALESCE(sort_order, 1e12), updated_at DESC LIMIT ?`
    return this.rows<EntryRow>(sql, [...params, limit]).map((row) => this.entryRow(row))
  }

  entryAsOf(options: { at: number; layer?: Layer | undefined; limit?: number | undefined }): Entry[] {
    const at = Number(options.at) || now()
    const params: unknown[] = [at, at]
    let sql = 'SELECT * FROM entries WHERE (valid_from IS NULL OR valid_from <= ?) AND (invalid_at IS NULL OR invalid_at > ?)'
    if (options.layer) { sql += ' AND layer = ?'; params.push(options.layer) }
    sql += ' ORDER BY layer, COALESCE(sort_order, 1e12), updated_at DESC LIMIT ?'
    params.push(Math.max(1, Math.min(Number(options.limit) || 200, 500)))
    return this.rows<EntryRow>(sql, params).map((row) => this.entryRow(row))
  }

  entryInvalidate(id: string, supersededBy = ''): Entry {
    const existing = this.one<EntryRow>('SELECT * FROM entries WHERE id = ?', [id])
    if (!existing) throw new Error('entry not found')
    const at = now()
    this.run('UPDATE entries SET invalid_at=?, superseded_by=?, updated_at=? WHERE id=?', [at, supersededBy || null, at, id])
    this.bumpVersion()
    return this.entryRow(this.one<EntryRow>('SELECT * FROM entries WHERE id = ?', [id]) as EntryRow)
  }

  entryArchive(id: string): Entry {
    this.run("UPDATE entries SET status='archived', updated_at=? WHERE id=?", [now(), id])
    this.bumpVersion()
    const row = this.one<EntryRow>('SELECT * FROM entries WHERE id = ?', [id])
    if (!row) throw new Error('entry not found')
    return this.entryRow(row)
  }

  entryRestore(id: string): Entry {
    const existing = this.one<EntryRow>('SELECT * FROM entries WHERE id = ?', [id])
    if (!existing) throw new Error('entry not found')
    const at = now()
    this.run("UPDATE entries SET status='active', invalid_at=NULL, superseded_by=NULL, updated_at=? WHERE id=?", [at, id])
    if (existing.superseded_by) {
      const newer = this.one<EntryRow>('SELECT * FROM entries WHERE id = ?', [existing.superseded_by])
      if (newer) {
        const keep = J<string[]>(newer.supersedes, []).filter((value) => value !== id)
        this.run('UPDATE entries SET supersedes=?, updated_at=? WHERE id=?', [JSON.stringify(keep), at, newer.id])
      }
    }
    this.bumpVersion()
    return this.entryRow(this.one<EntryRow>('SELECT * FROM entries WHERE id = ?', [id]) as EntryRow)
  }

  entryDemote(id: string): Entry {
    const existing = this.one<EntryRow>('SELECT * FROM entries WHERE id = ?', [id])
    if (!existing) throw new Error('entry not found')
    const index = LAYERS.indexOf(existing.layer as Layer)
    const next = LAYERS[Math.max(0, index - 1)] as Layer
    this.run('UPDATE entries SET layer=?, updated_at=? WHERE id=?', [next, now(), id])
    this.bumpVersion()
    return this.entryRow(this.one<EntryRow>('SELECT * FROM entries WHERE id = ?', [id]) as EntryRow)
  }

  promoteNote(input: { id: string; layer?: Layer; supersedes?: string[] }): { entry: Entry; note: Note; invalidated: Entry[] } {
    const noteRow = this.one<NoteRow>('SELECT * FROM notes WHERE id = ?', [input.id])
    if (!noteRow) throw new Error('note not found')
    const note = this.noteRow(noteRow)
    if (note.status === 'rejected') throw new Error('rejected observations cannot be promoted')
    if (note.status === 'stale') throw new Error('stale observations cannot be promoted')
    if (note.expired) throw new Error('expired observations cannot be promoted; rewrite one first')
    if (!note.sourceRef.trim()) throw new Error('observations without a source cannot be promoted')
    const entry = this.entryUpsert({
      layer: input.layer || 'L4',
      title: clip(note.body, 60),
      body: note.body.slice(0, 800),
      sources: [note.sourceRef || note.id],
    })
    const invalidated: Entry[] = []
    for (const oldId of input.supersedes || []) {
      if (!oldId || oldId === entry.id) continue
      try { invalidated.push(this.entryInvalidate(oldId, entry.id)) } catch { /* old entry may be gone */ }
    }
    if (invalidated.length > 0) {
      this.run('UPDATE entries SET supersedes=? WHERE id=?', [JSON.stringify(invalidated.map((item) => item.id)), entry.id])
    }
    this.run("UPDATE notes SET status='verified', expires_at=NULL, updated_at=? WHERE id=?", [now(), input.id])
    this.bumpVersion()
    return {
      entry: this.entryRow(this.one<EntryRow>('SELECT * FROM entries WHERE id = ?', [entry.id]) as EntryRow),
      note: this.noteRow(this.one<NoteRow>('SELECT * FROM notes WHERE id = ?', [input.id]) as NoteRow),
      invalidated,
    }
  }

  // ── injection ───────────────────────────────────────────────────────
  inject(options: { maxChars?: number | undefined; runId?: string | undefined } = {}): {
    markdown: string
    chars: number
    budget: number
    version: number
    logId: string
    injected: number
    dropped: number
    items: InjectItem[]
  } {
    const stored = Number(this.metaGet<number>('injectBudget')) || 12_000
    const budget = Math.max(800, Number(options.maxChars) || stored)
    const at = now()
    const entries = this.rows<EntryRow>("SELECT * FROM entries WHERE status='active' AND invalid_at IS NULL AND layer != 'L1'")
      .map((row) => this.entryRow(row))
      .map((entry) => ({ ...entry, score: scoreEntry(entry, at) }))
      .sort((a, b) => b.score - a.score || (a.sortOrder ?? 1e12) - (b.sortOrder ?? 1e12) || b.updatedAt - a.updatedAt)

    const freshNotes = this.rows<NoteRow>("SELECT * FROM notes WHERE status IN ('verified','new') AND (expires_at IS NULL OR expires_at > ?)", [at])
      .map((row) => this.noteRow(row))
      .filter((note) => note.status === 'verified' || note.confidence >= 0.6)
      .map((note) => ({ ...note, score: scoreNote(note, at) }))
      .sort((a, b) => b.score - a.score || b.updatedAt - a.updatedAt)
    const pickedNotes = [
      ...freshNotes.filter((note) => note.status === 'verified').slice(0, INJECT.verifiedNotes),
      ...freshNotes.filter((note) => note.status === 'new').slice(0, INJECT.pendingNotes),
    ]

    const items: InjectItem[] = []
    const push = (ref: { id: string }, layer: string, title: string, chars: number, included: boolean, reason: string, score: number) => {
      items.push({ id: ref.id, layer, title, chars, included, reason, score: Math.round(score * 10) / 10 })
    }

    const noteBudget = entries.length > 0 ? Math.min(INJECT.noteMax, Math.floor(budget * INJECT.noteRatio)) : budget
    let notesOut = ''
    let notesUsed = 0
    for (const note of pickedNotes) {
      const tag = note.kind !== 'guess' ? `（${note.kind}）` : ''
      const line = `\n- ${note.status === 'verified' ? '' : 'unverified · '}${clip(note.body, INJECT.noteChars)}${tag}`
      if (notesUsed + line.length > noteBudget) {
        push(note, 'note', clip(note.body, 24), line.length, false, `note budget ${noteBudget} exhausted (used ${notesUsed})`, note.score)
        continue
      }
      if (notesUsed === 0) notesOut += '\n\n## Unverified observations (use to correct, not as conclusions)'
      notesOut += line
      notesUsed += line.length
      push(note, 'note', clip(note.body, 24), line.length, true, note.status === 'verified' ? 'verified observation' : `confidence ${note.confidence.toFixed(2)}; marked unverified`, note.score)
    }
    const pickedIds = new Set(pickedNotes.map((note) => note.id))
    for (const note of freshNotes) {
      if (pickedIds.has(note.id)) continue
      push(note, 'note', clip(note.body, 24), 0, false, note.status === 'verified' ? `verified observation cap ${INJECT.verifiedNotes}` : `unverified observation cap ${INJECT.pendingNotes}`, note.score)
    }

    const entryBudget = budget - notesUsed
    let out = '## Memory (L4 outline / conclusions)'
    let used = out.length
    let dropped = 0
    for (const entry of entries) {
      const line = entry.layer === 'L4'
        ? `\n- ${entry.title}${entry.body ? `: ${clip(entry.body, INJECT.entryChars)}` : ''}`
        : `\n- [${entry.layer}] ${entry.title}`
      if (used + line.length > entryBudget) {
        dropped += 1
        push(entry, entry.layer, entry.title, line.length, false, `over budget (${entryBudget} chars available, ${used} used; score ${entry.score.toFixed(1)})`, entry.score)
        continue
      }
      out += line
      used += line.length
      push(entry, entry.layer, entry.title, line.length, true, `score ${entry.score.toFixed(1)}${entry.pinned ? ' · pinned' : ''}`, entry.score)
    }
    const includedEntries = items.filter((item) => item.included && item.layer !== 'note').length
    const includedNotes = items.filter((item) => item.included && item.layer === 'note').length
    if (includedEntries === 0) out = ''
    out += notesOut
    if (includedEntries === 0 && includedNotes > 0) out = out.replace(/^\n+/, '')
    if (dropped > 0) out += `\n(another ${dropped} entries exceeded the ${budget}-character budget; use memory search for details)`
    if (includedEntries === 0 && includedNotes === 0) out = ''

    let logId = ''
    if (options.runId) {
      logId = uid('l')
      this.run(
        'INSERT INTO inject_log(id, run_id, at, budget, chars, version, dropped, items, cited) VALUES (?,?,?,?,?,?,?,?,?)',
        [logId, String(options.runId), at, budget, out.length, this.version(), dropped, JSON.stringify(items), '[]'],
      )
    }
    return { markdown: out, chars: out.length, budget, version: this.version(), logId, injected: items.filter((item) => item.included).length, dropped, items }
  }

  markCited(input: { logId: string; text: string }): { cited: number; total: number; ids: string[] } {
    const row = this.one<{ items: string | null }>('SELECT * FROM inject_log WHERE id = ?', [input.logId])
    if (!row) return { cited: 0, total: 0, ids: [] }
    const hay = normalize(input.text)
    const items = J<InjectItem[]>(row.items, [])
    const included = items.filter((item) => item.included)
    if (!hay) return { cited: 0, total: included.length, ids: [] }
    const ids: string[] = []
    for (const item of included) {
      const needle = normalize(item.title).slice(0, 24)
      if (needle.length >= 6 && hay.includes(needle)) { ids.push(item.id); continue }
      const sig = signatureTokens(item.title)
      if (sig.length > 0) {
        const hits = sig.filter((token) => hay.includes(token))
        if (hits.length >= Math.min(2, sig.length) && hits.some((token) => token.length >= 6)) ids.push(item.id)
      }
    }
    this.run('UPDATE inject_log SET cited=? WHERE id=?', [JSON.stringify(ids), input.logId])
    for (const id of ids) this.run('UPDATE entries SET hit_count=COALESCE(hit_count,0)+1, last_hit_at=? WHERE id=?', [now(), id])
    return { cited: ids.length, total: included.length, ids }
  }

  injectionStats(limit = 20): Record<string, unknown> {
    const logs = this.rows<{
      id: string
      run_id: string | null
      at: number
      budget: number
      chars: number
      version: number
      dropped: number
      items: string | null
      cited: string | null
    }>('SELECT * FROM inject_log ORDER BY at DESC LIMIT ?', [Math.max(1, Math.min(limit, 100))])
      .map((row) => ({
        id: row.id,
        runId: row.run_id || '',
        at: row.at,
        budget: row.budget,
        chars: row.chars,
        version: row.version,
        dropped: row.dropped,
        items: J<InjectItem[]>(row.items, []),
        cited: J<string[]>(row.cited, []),
      }))
    let injected = 0
    let cited = 0
    let chars = 0
    for (const log of logs) {
      injected += log.items.filter((item) => item.included).length
      cited += log.cited.length
      chars += log.chars
    }
    return {
      runs: logs.length,
      injected,
      cited,
      hitRate: injected > 0 ? cited / injected : 0,
      avgChars: logs.length > 0 ? Math.round(chars / logs.length) : 0,
      version: this.version(),
      recent: logs.slice(0, 5),
    }
  }

  // ── maintenance / Dream ─────────────────────────────────────────────
  private dreamConfig(): { enabled: boolean; maxSuggestions: number; dayLimit: number } {
    return { enabled: true, maxSuggestions: 40, dayLimit: DREAM_DAY_LIMIT, ...(this.metaGet<Record<string, unknown>>('dream') || {}) } as { enabled: boolean; maxSuggestions: number; dayLimit: number }
  }

  private budget(): { day: string; count: number } {
    const value = this.metaGet<{ day?: string; count?: number }>('dreamBudget') || {}
    const day = dayKey()
    return { day, count: value.day === day ? Number(value.count) || 0 : 0 }
  }

  private bumpBudget(day: string, add: number): void {
    const current = this.budget()
    this.metaSet('dreamBudget', { day, count: (current.day === day ? current.count : 0) + add })
  }

  maintain(options: { dryRun?: boolean } = {}): { dryRun: boolean; created: Suggestion[]; budget: { day: string; used: number; limit: number } } {
    const cfg = this.dreamConfig()
    const dryRun = Boolean(options.dryRun)
    if (!cfg.enabled) return { dryRun, created: [], budget: { day: dayKey(), used: this.budget().count, limit: cfg.dayLimit } }
    const day = dayKey()
    const used = this.budget().count
    if (used >= cfg.dayLimit) return { dryRun, created: [], budget: { day, used, limit: cfg.dayLimit } }
    const rejected = new Set(this.rows<{ sig: string }>('SELECT sig FROM rejects').map((row) => row.sig))
    const known = new Set(this.rows<{ sig: string }>("SELECT sig FROM suggestions WHERE status IN ('pending','accepted')").map((row) => row.sig))
    const created: Suggestion[] = []
    const add = (action: SuggestionAction, title: string, detail: string, targetKind: string, targetId: string, sources: string[], payload?: unknown) => {
      if (created.length >= cfg.maxSuggestions || used + created.length >= cfg.dayLimit) return
      const sig = `${action}:${targetKind}:${targetId}:${title}`
      if (rejected.has(sig) || known.has(sig)) return
      known.add(sig)
      if (dryRun) {
        created.push({
          id: 'dry-run',
          action,
          title: title.slice(0, 200),
          detail,
          payload: payload ?? null,
          targetKind,
          targetId,
          sources,
          sig,
          status: 'pending',
          createdAt: now(),
          resolvedAt: null,
        })
        return
      }
      const id = uid('s')
      this.run(
        'INSERT INTO suggestions(id, action, title, detail, payload, target_kind, target_id, sources, sig, status, created_at, resolved_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)',
        [id, action, title.slice(0, 200), detail, payload === undefined ? null : JSON.stringify(payload), targetKind, targetId, JSON.stringify(sources), sig, 'pending', now(), null],
      )
      created.push(this.suggestionRow(this.one<SuggestionRow>('SELECT * FROM suggestions WHERE id = ?', [id]) as SuggestionRow))
    }

    const liveNotes = this.noteList({ limit: 300 }).filter((note) => (note.status === 'new' || note.status === 'verified') && !note.expired)
    // merge: two observations saying the same thing
    const tokensOf = new Map(liveNotes.map((note) => [note.id, new Set(bigramTokens(note.body, { maxTokens: 400 }))]))
    for (let i = 0; i < liveNotes.length; i += 1) {
      for (let j = i + 1; j < liveNotes.length; j += 1) {
        const a = liveNotes[i] as Note
        const b = liveNotes[j] as Note
        if (a.kind !== b.kind || a.body === b.body) continue
        const ta = tokensOf.get(a.id)
        const tb = tokensOf.get(b.id)
        if (!ta || !tb || Math.min(ta.size, tb.size) < MERGE_MIN_TOKENS) continue
        const similarity = containment(ta, tb)
        if (similarity < MERGE_CONTAINMENT) continue
        const keep = a.status === 'verified' && b.status !== 'verified' ? a : (b.status === 'verified' && a.status !== 'verified' ? b : (a.updatedAt >= b.updatedAt ? a : b))
        const drop = keep.id === a.id ? b : a
        add(
          'merge',
          `Merge observations: ${clip(keep.body, 24)}`,
          `Two observations say the same thing (${(similarity * 100).toFixed(0)}% overlap): "${clip(keep.body, 60)}" / "${clip(drop.body, 60)}". Accepting keeps the first and marks the second stale.`,
          'note',
          keep.id,
          [keep.id, drop.id],
          { keep: keep.id, drop: drop.id },
        )
      }
    }
    // promote: verified observations that are not yet in an entry
    for (const note of this.noteList({ status: 'verified', limit: 50 })) {
      const needle = note.sourceRef || note.id
      const existing = this.rows<{ id: string }>("SELECT id FROM entries WHERE status='active' AND invalid_at IS NULL AND source_refs LIKE ? LIMIT 1", [`%${needle}%`])
      if (existing.length > 0) continue
      add('promote', `Promote observation: ${clip(note.body, 40)}`, 'A verified observation can become an L4 conclusion or be merged into a page.', 'note', note.id, [note.sourceRef].filter(Boolean))
    }
    // correct: observations that supported an invalidated entry
    const invalidated = this.rows<EntryRow>('SELECT * FROM entries WHERE invalid_at IS NOT NULL AND invalid_at > ?', [now() - 90 * DAY]).map((row) => this.entryRow(row))
    for (const dead of invalidated) {
      const refs = new Set(dead.sourceRefs)
      for (const note of liveNotes) {
        if (!refs.has(note.id) && !(note.sourceRef && refs.has(note.sourceRef))) continue
        add(
          'correct',
          `Review observation (support removed): ${clip(note.body, 24)}`,
          `The conclusion "${dead.title}" is invalid (superseded by ${dead.supersededBy || 'a newer entry'}); this observation needs re-confirmation. Accepting marks it stale.`,
          'note',
          note.id,
          [dead.id],
        )
      }
    }
    // prune: L3 is too large relative to what it explains
    const l3 = this.entryList({ layer: 'L3', limit: 500 })
    const total = l3.reduce((sum, entry) => sum + entry.body.length, 0)
    if (l3.length > 12 || total > 20_000) {
      add('prune', `Compact L3 (${l3.length} entries / ${total} chars)`, 'L3 is large; merge related entries and move detail into pages.', 'entry', l3[0]?.id || '', [])
    }
    if (!dryRun && created.length > 0) this.bumpBudget(day, created.length)
    return { dryRun, created, budget: { day, used: used + (dryRun ? 0 : created.length), limit: cfg.dayLimit } }
  }

  suggestionList(options: { status?: SuggestionStatus | undefined; limit?: number | undefined } = {}): Suggestion[] {
    return this.rows<SuggestionRow>('SELECT * FROM suggestions WHERE status = ? ORDER BY created_at DESC LIMIT ?', [
      options.status || 'pending',
      Math.max(1, Math.min(Number(options.limit) || 100, 500)),
    ]).map((row) => this.suggestionRow(row))
  }

  suggestionResolve(input: { id: string; accept: boolean; feedback?: string }): { suggestion: Suggestion; applied: string } {
    const row = this.one<SuggestionRow>('SELECT * FROM suggestions WHERE id = ?', [input.id])
    if (!row) throw new Error('suggestion not found')
    const suggestion = this.suggestionRow(row)
    this.run('UPDATE suggestions SET status=?, resolved_at=? WHERE id=?', [input.accept ? 'accepted' : 'rejected', now(), input.id])
    if (!input.accept) {
      this.run('INSERT INTO rejects VALUES (?,?,1) ON CONFLICT(sig) DO UPDATE SET at=excluded.at, times=times+1', [suggestion.sig, now()])
      return { suggestion: { ...suggestion, status: 'rejected' }, applied: 'rejected; the same suggestion will not return' }
    }
    let applied = 'accepted'
    const payload = suggestion.payload as { keep?: string; drop?: string; body?: string } | null
    if (suggestion.action === 'merge' && payload?.keep && payload.drop) {
      this.noteSetStatus(payload.drop, 'stale')
      applied = `accepted; note ${payload.drop} marked stale`
    } else if (suggestion.action === 'promote') {
      this.promoteNote({ id: suggestion.targetId })
      applied = 'accepted; observation promoted to L4'
    } else if (suggestion.action === 'correct') {
      this.noteSetStatus(suggestion.targetId, 'stale')
      applied = 'accepted; observation marked stale'
    } else if (suggestion.action === 'rewrite' && payload?.body) {
      this.noteRewrite({ id: suggestion.targetId, body: payload.body, source: 'dream' })
      applied = 'accepted; observation rewritten'
    } else {
      applied = 'accepted; this action has no automatic memory write'
    }
    return { suggestion: { ...suggestion, status: 'accepted' }, applied }
  }

  // ── views ───────────────────────────────────────────────────────────
  overview(): Record<string, unknown> {
    const byLayer: Record<string, number> = {}
    for (const layer of LAYERS) {
      byLayer[layer] = Number(this.one<{ n?: number }>("SELECT COUNT(*) AS n FROM entries WHERE layer=? AND status='active' AND invalid_at IS NULL", [layer])?.n) || 0
    }
    return {
      dataFile: this.file,
      byLayer,
      notes: Number(this.one<{ n?: number }>("SELECT COUNT(*) AS n FROM notes WHERE status IN ('new','verified')")?.n) || 0,
      notesPending: Number(this.one<{ n?: number }>("SELECT COUNT(*) AS n FROM notes WHERE status='new'")?.n) || 0,
      notesExpired: Number(this.one<{ n?: number }>("SELECT COUNT(*) AS n FROM notes WHERE status IN ('new','verified') AND expires_at IS NOT NULL AND expires_at <= ?", [now()])?.n) || 0,
      suggestions: Number(this.one<{ n?: number }>("SELECT COUNT(*) AS n FROM suggestions WHERE status='pending'")?.n) || 0,
      invalidated: Number(this.one<{ n?: number }>('SELECT COUNT(*) AS n FROM entries WHERE invalid_at IS NOT NULL')?.n) || 0,
      injectableChars: this.inject({}).chars,
      version: this.version(),
    }
  }

  exportMarkdown(): string {
    const lines: string[] = [`# Memory export ${new Date().toISOString()}`, '']
    for (const layer of LAYERS) {
      const list = this.rows<EntryRow>("SELECT * FROM entries WHERE layer=? AND status='active' AND invalid_at IS NULL ORDER BY updated_at DESC", [layer]).map((row) => this.entryRow(row))
      if (list.length === 0) continue
      lines.push(`## ${layer}`, '')
      for (const entry of list) {
        lines.push(`### ${entry.title}`)
        if (entry.body) lines.push(entry.body)
        if (entry.sourceRefs.length > 0) lines.push(`\nSources: ${entry.sourceRefs.join(' / ')}`)
        lines.push('')
      }
    }
    const verified = this.rows<NoteRow>("SELECT * FROM notes WHERE status='verified' ORDER BY updated_at DESC LIMIT 200").map((row) => this.noteRow(row))
    if (verified.length > 0) {
      lines.push('## Verified observations', '')
      for (const note of verified) lines.push(`- ${note.body}${note.sourceRef ? ` (${note.sourceRef})` : ''}`)
    }
    const dead = this.rows<EntryRow>('SELECT * FROM entries WHERE invalid_at IS NOT NULL ORDER BY invalid_at DESC LIMIT 200').map((row) => this.entryRow(row))
    if (dead.length > 0) {
      lines.push('', '## Invalidated (kept for provenance, never injected)', '')
      for (const entry of dead) lines.push(`- ${entry.title} · invalid at ${new Date(entry.invalidAt).toISOString()}${entry.supersededBy ? ` · superseded by ${entry.supersededBy}` : ''}`)
    }
    return lines.join('\n')
  }
}
