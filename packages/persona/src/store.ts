/**
 * Persona store, ported from Cockpit Harness `electron/persona/index.mjs`.
 *
 * Core rules kept: every extracted fact starts pending; no source means no
 * confirmation; single-valued fields get `valid_to` instead of deletion; TTL
 * moves stale facts into review; sensitive facts never enter the card or
 * injection; merges are suggested, not applied automatically.
 *
 * Deferred (documented in docs/GAP.md): observable measures, LLM extraction,
 * dataset import, and the persona UI.
 */

import { mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { parseChatAuto } from './chat-import.js'
import type { ChatMessage } from './chat-import.js'
import { extractFacts } from './extract.js'
import {
  CARD_FIELDS,
  FIELD_CAP,
  FIELD_GROUPS,
  FIELD_LABEL,
  FIELD_PRIORITY,
  FIELDS,
  SECTION_QUOTA,
  SECTION_OF,
  SINGLE_VALUED,
  baseConfidence,
  heatOf,
  inferExpiry,
  levelOf,
  median,
  normalizeValue,
  similarity,
  type FieldGroup,
} from './fields.js'

export { FIELDS, FIELD_GROUPS }

const DAY = 86_400_000

const SCHEMA = `
CREATE TABLE IF NOT EXISTS meta (k TEXT PRIMARY KEY, v TEXT);
CREATE TABLE IF NOT EXISTS imports (
  id TEXT PRIMARY KEY, kind TEXT, title TEXT, hash TEXT UNIQUE, chunks INTEGER,
  self_name TEXT, created_at INTEGER
);
CREATE TABLE IF NOT EXISTS people (
  id TEXT PRIMARY KEY, name TEXT NOT NULL, aliases TEXT, relation TEXT,
  strength REAL DEFAULT 0.5, direction TEXT, group_only INTEGER DEFAULT 0,
  is_self INTEGER DEFAULT 0, created_at INTEGER, updated_at INTEGER,
  one_liner TEXT, one_liner_at INTEGER
);
CREATE TABLE IF NOT EXISTS observations (
  id TEXT PRIMARY KEY, person_id TEXT, person TEXT, field TEXT, value TEXT,
  valid_from INTEGER, valid_to INTEGER, confidence REAL DEFAULT 0.6,
  source_kind TEXT, source_ref TEXT, quote TEXT,
  status TEXT DEFAULT 'pending',
  sensitive INTEGER DEFAULT 0, conflict TEXT, created_at INTEGER, updated_at INTEGER,
  context TEXT, evidence_count INTEGER DEFAULT 1, last_seen_at INTEGER,
  merged_into TEXT, stale INTEGER DEFAULT 0, expires_at INTEGER, review_at INTEGER,
  quote_verified INTEGER DEFAULT 1
);
CREATE TABLE IF NOT EXISTS relations (
  id TEXT PRIMARY KEY, from_id TEXT, to_id TEXT, type TEXT, strength REAL DEFAULT 0.5,
  direction TEXT, source_ref TEXT, status TEXT DEFAULT 'pending', created_at INTEGER, context TEXT
);
CREATE TABLE IF NOT EXISTS rejects (sig TEXT PRIMARY KEY, at INTEGER, times INTEGER DEFAULT 1);
CREATE INDEX IF NOT EXISTS obs_status ON observations(status);
CREATE INDEX IF NOT EXISTS obs_person ON observations(person_id, field);
CREATE INDEX IF NOT EXISTS obs_expiry ON observations(expires_at);
`

const uid = (prefix: string) => `${prefix}${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`
const now = () => Date.now()
const J = <T>(value: string | null | undefined, fallback: T): T => {
  try { return value ? JSON.parse(value) as T : fallback } catch { return fallback }
}

function hashText(text: string): string {
  let hash = 5381
  for (let index = 0; index < text.length; index += 1) hash = ((hash * 33) ^ text.charCodeAt(index)) >>> 0
  return `${hash.toString(36)}${text.length.toString(36)}`
}

export type ObservationStatus = 'pending' | 'confirmed' | 'rejected' | 'merged'

export interface Person {
  id: string
  name: string
  aliases: string[]
  relation: string
  strength: number
  direction: string
  groupOnly: boolean
  isSelf: boolean
  createdAt: number
  updatedAt: number
  oneLiner: string
  oneLinerAt: number | null
}

export interface Observation {
  id: string
  personId: string
  person: string
  field: string
  value: string
  validFrom: number | null
  validTo: number | null
  confidence: number
  sourceKind: string
  sourceRef: string
  quote: string
  status: ObservationStatus
  sensitive: boolean
  conflict: string
  context: string | null
  evidenceCount: number
  lastSeenAt: number | null
  mergedInto: string | null
  stale: boolean
  expiresAt: number | null
  reviewAt: number | null
  quoteVerified: boolean | null
  createdAt: number
  updatedAt: number
}

export interface Relation {
  id: string
  fromId: string
  toId: string
  type: string
  strength: number
  direction: string
  sourceRef: string
  status: string
  createdAt: number
  context: string | null
}

export interface PersonCard {
  person: Person
  sections: Array<{
    id: FieldGroup
    title: string
    rows: Array<{
      field: string
      label: string
      values: string[]
      support: number
      level: string
      total: number
      overflow: number
      heat: number
      conflict: string | null
      evidence: Array<{
        id: string
        value: string
        quote: string
        sourceKind: string
        sourceRef: string
        at: number
        confidence: number
        conflict: string
        evidenceCount: number
        lastSeenAt: number | null
        heat: number
        verified: boolean | null
      }>
    }>
  }>
  network: Array<{ id: string; name: string; type: string; strength: number; at: number; context: string | null; groupOnly: boolean }>
  oneLiner: string
  oneLinerAt: number | null
  oneLinerStale: boolean
  completeness: number
  needsReview: Array<{ id: string; field: string; label: string; value: string; quote: string; reason: string; expiresAt: number | null; heat: number }>
  metrics: { supportMedian: number; conflictRatio: number; needsReview: number; unverified: number; overflow: number }
  counts: { confirmed: number; pending: number; sensitive: number; fields: number; total: number }
  empty: boolean
}

interface PersonRow {
  id: string
  name: string
  aliases: string | null
  relation: string | null
  strength: number | null
  direction: string | null
  group_only: number | null
  is_self: number | null
  created_at: number | null
  updated_at: number | null
  one_liner: string | null
  one_liner_at: number | null
}

interface ObservationRow {
  id: string
  person_id: string | null
  person: string | null
  field: string
  value: string
  valid_from: number | null
  valid_to: number | null
  confidence: number | null
  source_kind: string | null
  source_ref: string | null
  quote: string | null
  status: string
  sensitive: number | null
  conflict: string | null
  created_at: number | null
  updated_at: number | null
  context: string | null
  evidence_count: number | null
  last_seen_at: number | null
  merged_into: string | null
  stale: number | null
  expires_at: number | null
  review_at: number | null
  quote_verified: number | null
}

export class PersonaStore {
  readonly dir: string
  readonly file: string
  private db: DatabaseSync | null = null

  constructor(dir: string) {
    this.dir = dir
    this.file = join(dir, 'persona.db')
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

  private rows<T>(sql: string, params: unknown[] = []): T[] {
    return this.connection().prepare(sql).all(...params as never[]) as T[]
  }

  private one<T>(sql: string, params: unknown[] = []): T | undefined {
    return this.connection().prepare(sql).get(...params as never[]) as T | undefined
  }

  private run(sql: string, params: unknown[] = []): void {
    this.connection().prepare(sql).run(...params as never[])
  }

  private personRow(row: PersonRow): Person {
    return {
      id: row.id,
      name: row.name,
      aliases: J<string[]>(row.aliases, []),
      relation: row.relation || '',
      strength: Number(row.strength ?? 0.5),
      direction: row.direction || '',
      groupOnly: Boolean(row.group_only),
      isSelf: Boolean(row.is_self),
      createdAt: Number(row.created_at) || 0,
      updatedAt: Number(row.updated_at) || 0,
      oneLiner: row.one_liner || '',
      oneLinerAt: row.one_liner_at === null ? null : Number(row.one_liner_at),
    }
  }

  private obsRow(row: ObservationRow): Observation {
    const quote = String(row.quote || '').trim()
    return {
      id: row.id,
      personId: row.person_id || '',
      person: row.person || '',
      field: row.field,
      value: row.value,
      validFrom: row.valid_from === null ? null : Number(row.valid_from),
      validTo: row.valid_to === null ? null : Number(row.valid_to),
      confidence: Number(row.confidence ?? 0.6),
      sourceKind: row.source_kind || '',
      sourceRef: row.source_ref || '',
      quote: row.quote || '',
      status: row.status as ObservationStatus,
      sensitive: Boolean(row.sensitive),
      conflict: row.conflict || '',
      context: row.context,
      evidenceCount: Number(row.evidence_count) || 1,
      lastSeenAt: row.last_seen_at === null ? null : Number(row.last_seen_at),
      mergedInto: row.merged_into,
      stale: Boolean(row.stale),
      expiresAt: row.expires_at === null ? null : Number(row.expires_at),
      reviewAt: row.review_at === null ? null : Number(row.review_at),
      quoteVerified: row.quote_verified === 0 ? false : (quote.length >= 6 && quote !== '(模型归纳)' ? true : null),
      createdAt: Number(row.created_at) || 0,
      updatedAt: Number(row.updated_at) || 0,
    }
  }

  private relationRow(row: {
    id: string
    from_id: string
    to_id: string
    type: string
    strength: number
    direction: string | null
    source_ref: string | null
    status: string
    created_at: number
    context: string | null
  }): Relation {
    return {
      id: row.id,
      fromId: row.from_id,
      toId: row.to_id,
      type: row.type,
      strength: Number(row.strength ?? 0.5),
      direction: row.direction || '',
      sourceRef: row.source_ref || '',
      status: row.status,
      createdAt: Number(row.created_at) || 0,
      context: row.context,
    }
  }

  private isCurrent(observation: Observation, at = now()): boolean {
    return !observation.mergedInto
      && !observation.stale
      && !observation.validTo
      && !(observation.expiresAt && observation.expiresAt <= at)
  }

  private heat(observation: Observation, at = now()): number {
    return heatOf({
      field: observation.field,
      confidence: observation.confidence,
      evidenceCount: observation.evidenceCount,
      lastSeenAt: observation.lastSeenAt,
      validFrom: observation.validFrom,
      createdAt: observation.createdAt,
      quoteVerified: observation.quoteVerified,
    }, at)
  }

  upsertPerson(name: string, options: { isSelf?: boolean; groupOnly?: boolean } = {}): Person | null {
    if (!name || name === 'unknown') return null
    const found = this.rows<PersonRow>('SELECT * FROM people').map((row) => this.personRow(row)).find((person) => person.name === name || person.aliases.includes(name))
    if (found) return found
    const at = now()
    const id = uid('p')
    this.run(
      'INSERT INTO people (id, name, aliases, relation, strength, direction, group_only, is_self, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?,?,?)',
      [id, name, '[]', '', options.isSelf ? 0.45 : 0.5, '', options.groupOnly ? 1 : 0, options.isSelf ? 1 : 0, at, at],
    )
    return this.personRow(this.one<PersonRow>('SELECT * FROM people WHERE id = ?', [id]) as PersonRow)
  }

  private nameOfId(id: string): string {
    if (id === '__self__') {
      const row = this.one<PersonRow>('SELECT * FROM people WHERE is_self=1 LIMIT 1')
      return row ? this.personRow(row).name : 'me'
    }
    return this.one<PersonRow>('SELECT * FROM people WHERE id = ?', [id])?.name || id
  }

  private invalidateSiblings(input: { personId: string; field: string; id: string; from: number; at: number }): void {
    this.run(
      `UPDATE observations SET valid_to=?, updated_at=?
       WHERE person_id IS ? AND field=? AND id!=? AND status='confirmed' AND merged_into IS NULL
         AND COALESCE(valid_from, created_at) < ?
         AND (valid_to IS NULL OR valid_to > ?)`,
      [input.from, input.at, input.personId || null, input.field, input.id, input.from, input.from],
    )
    const newer = this.one<{ t: number | null }>(
      `SELECT MIN(COALESCE(valid_from, created_at)) AS t FROM observations
       WHERE person_id IS ? AND field=? AND id!=? AND status='confirmed' AND merged_into IS NULL
         AND COALESCE(valid_from, created_at) > ?`,
      [input.personId || null, input.field, input.id, input.from],
    )?.t
    if (newer && Number(newer) > input.from) {
      this.run('UPDATE observations SET valid_to=?, updated_at=? WHERE id=?', [Number(newer), input.at, input.id])
    }
  }

  private reviewRejected(signature: string, at = now()): { times: number; reviewable: boolean } | null {
    const row = this.one<{ at: number; times: number }>('SELECT * FROM rejects WHERE sig = ?', [signature])
    if (!row) return null
    const seen = row.times || 1
    this.run('UPDATE rejects SET times=?, at=? WHERE sig=?', [seen + 1, at, signature])
    return { times: seen + 1, reviewable: seen >= 2 || at - (row.at || 0) > 120 * DAY }
  }

  /** Single write gate for rules, imports, model output, and manual entries. */
  commit(input: {
    personId: string
    person?: string
    field: string
    value: string
    quote?: string
    sourceKind?: string
    sourceRef?: string
    status?: 'pending' | 'confirmed'
    confidence?: number
    sensitive?: boolean
    context?: string | null
    at?: number | null
    review?: boolean
    quoteVerified?: boolean
  }): Observation | null {
    const text = String(input.value || '').trim()
    if (!input.personId || !input.field || !text) return null
    const at = now()
    const confidence = Number.isFinite(input.confidence) ? Number(input.confidence) : baseConfidence(input.field)
    const expiresAt = inferExpiry(input.field, text, input.quote || '', input.at || at)
    const duplicate = this.one<ObservationRow>(
      "SELECT * FROM observations WHERE person_id=? AND field=? AND value=? AND status!='rejected' AND merged_into IS NULL",
      [input.personId, input.field, text],
    )
    if (duplicate) {
      const next = Math.min(0.95, Number(duplicate.confidence || confidence) + 0.03)
      const upgraded = input.status === 'confirmed' && duplicate.status === 'pending' ? 'confirmed' : duplicate.status
      this.run(
        `UPDATE observations
         SET evidence_count=COALESCE(evidence_count,1)+1, last_seen_at=?, confidence=?,
             status=?, stale=0, quote_verified=CASE WHEN ? THEN 1 ELSE quote_verified END,
             expires_at=CASE WHEN ? IS NULL THEN expires_at ELSE ? END, updated_at=?
         WHERE id=?`,
        [at, next, upgraded, input.quoteVerified !== false ? 1 : 0, expiresAt, expiresAt, at, duplicate.id],
      )
      const current = this.one<ObservationRow>('SELECT * FROM observations WHERE id = ?', [duplicate.id]) as ObservationRow
      if (upgraded === 'confirmed' && SINGLE_VALUED.includes(input.field)) {
        const from = current.valid_from || current.created_at || at
        this.run('UPDATE observations SET valid_from=? WHERE id=?', [from, duplicate.id])
        this.invalidateSiblings({ personId: input.personId, field: input.field, id: duplicate.id, from, at })
      }
      return this.obsRow(current)
    }

    const signature = `${input.personId}:${input.field}:${text}`
    const rejected = this.reviewRejected(signature, at)
    if (rejected && !rejected.reviewable) return null
    const status = rejected ? 'pending' : (input.status || 'pending')
    const id = uid('o')
    this.run(
      `INSERT INTO observations
       (id, person_id, person, field, value, valid_from, valid_to, confidence, evidence_count,
        source_kind, source_ref, quote, status, sensitive, conflict, created_at, updated_at, context,
        last_seen_at, expires_at, stale, review_at, quote_verified)
       VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
      [
        id, input.personId, input.person || '', input.field, text, input.at || null, null, confidence, 1,
        input.sourceKind || 'manual', input.sourceRef || null, String(input.quote || '').slice(0, 240), status,
        input.sensitive ? 1 : 0, null, at, at, input.context || null, at, expiresAt, 0,
        input.review || rejected ? at : null, input.quoteVerified === false ? 0 : 1,
      ],
    )
    if (status === 'confirmed' && SINGLE_VALUED.includes(input.field)) {
      this.run('UPDATE observations SET valid_from=COALESCE(valid_from, created_at) WHERE id=?', [id])
      const from = Number(this.one<{ valid_from: number }>('SELECT valid_from FROM observations WHERE id=?', [id])?.valid_from) || at
      this.invalidateSiblings({ personId: input.personId, field: input.field, id, from, at })
    }
    return this.obsRow(this.one<ObservationRow>('SELECT * FROM observations WHERE id = ?', [id]) as ObservationRow)
  }

  pending(limit = 200): Observation[] {
    return this.rows<ObservationRow>("SELECT * FROM observations WHERE status='pending' ORDER BY created_at DESC LIMIT ?", [Math.max(1, Math.min(limit, 500))])
      .map((row) => this.obsRow(row))
  }

  resolve(input: { id: string; accept: boolean; sensitive?: boolean }): Observation {
    const row = this.one<ObservationRow>('SELECT * FROM observations WHERE id=?', [input.id])
    if (!row) throw new Error('observation not found')
    if (input.accept && !row.source_ref && !row.quote) throw new Error('an observation without a source cannot be confirmed')
    const at = now()
    this.run('UPDATE observations SET status=?, sensitive=?, updated_at=? WHERE id=?', [
      input.accept ? 'confirmed' : 'rejected',
      input.sensitive ? 1 : (row.sensitive || 0),
      at,
      input.id,
    ])
    if (input.accept && SINGLE_VALUED.includes(row.field)) {
      this.run('UPDATE observations SET valid_from=COALESCE(valid_from, created_at) WHERE id=?', [input.id])
      const from = Number(this.one<{ valid_from: number }>('SELECT valid_from FROM observations WHERE id=?', [input.id])?.valid_from) || at
      this.invalidateSiblings({ personId: row.person_id || '', field: row.field, id: input.id, from, at })
    }
    if (!input.accept) {
      this.run('INSERT INTO rejects VALUES (?,?,1) ON CONFLICT(sig) DO UPDATE SET at=excluded.at, times=1', [`${row.person_id || row.person}:${row.field}:${row.value}`, now()])
    }
    return this.obsRow(this.one<ObservationRow>('SELECT * FROM observations WHERE id = ?', [input.id]) as ObservationRow)
  }

  bulkResolve(input: { sourceKind?: string; accept?: boolean; since?: number; limit?: number } = {}): { resolved: number; accept: boolean } {
    const params: unknown[] = []
    let sql = "SELECT id FROM observations WHERE status='pending'"
    if (input.sourceKind) { sql += ' AND source_kind=?'; params.push(input.sourceKind) }
    if (input.since) { sql += ' AND created_at>=?'; params.push(Number(input.since)) }
    sql += ' LIMIT ?'
    params.push(Math.max(1, Math.min(Number(input.limit) || 500, 1000)))
    const ids = this.rows<{ id: string }>(sql, params).map((row) => row.id)
    for (const id of ids) {
      try { this.resolve({ id, accept: input.accept ?? true }) } catch { /* one bad row does not block the rest */ }
    }
    return { resolved: ids.length, accept: input.accept ?? true }
  }

  updateObservation(input: { id: string; value?: string; field?: string; status?: Observation['status'] }): Observation {
    const row = this.one<ObservationRow>('SELECT * FROM observations WHERE id=?', [input.id])
    if (!row) throw new Error('observation not found')
    const value = input.value !== undefined ? String(input.value).trim().slice(0, 200) : row.value
    const field = input.field || row.field
    const status = input.status || row.status
    if (!value) throw new Error('value is empty')
    const at = now()
    const expiresAt = inferExpiry(field, value, row.quote || '', at)
    this.run('UPDATE observations SET value=?, field=?, status=?, expires_at=?, stale=0, last_seen_at=?, updated_at=? WHERE id=?', [
      value, field, status, expiresAt, at, at, input.id,
    ])
    if (status === 'confirmed' && SINGLE_VALUED.includes(field)) {
      const from = row.valid_from || row.created_at || at
      this.run('UPDATE observations SET valid_from=? WHERE id=?', [from, input.id])
      this.invalidateSiblings({ personId: row.person_id || '', field, id: input.id, from, at })
    }
    return this.obsRow(this.one<ObservationRow>('SELECT * FROM observations WHERE id = ?', [input.id]) as ObservationRow)
  }

  addManual(input: { personId: string; field: string; value: string; quote?: string }): Observation | null {
    return this.commit({ ...input, sourceKind: 'manual', status: 'confirmed', confidence: 0.9 })
  }

  removeObservation(id: string): { removed: number } {
    this.run('DELETE FROM observations WHERE id=?', [id])
    return { removed: 1 }
  }

  sweep(at = now()): { expired: number; revived: number } {
    const expired = this.rows<{ id: string }>(
      `SELECT id FROM observations
       WHERE status='confirmed' AND merged_into IS NULL AND valid_to IS NULL
         AND COALESCE(stale,0)=0 AND expires_at IS NOT NULL AND expires_at <= ?`,
      [at],
    )
    for (const row of expired) this.run('UPDATE observations SET stale=1, updated_at=? WHERE id=?', [at, row.id])
    const revived = this.rows<{ id: string }>(
      `SELECT id FROM observations
       WHERE status='confirmed' AND merged_into IS NULL AND COALESCE(stale,0)=1
         AND expires_at IS NOT NULL AND expires_at > ?`,
      [at],
    )
    for (const row of revived) this.run('UPDATE observations SET stale=0, updated_at=? WHERE id=?', [at, row.id])
    return { expired: expired.length, revived: revived.length }
  }

  reviewQueue(options: { personId?: string | undefined; limit?: number | undefined; at?: number | undefined } = {}): Array<Observation & { label: string; heat: number; reason: string }> {
    const at = options.at || now()
    const where = ["status='confirmed'", 'merged_into IS NULL', 'valid_to IS NULL', "(COALESCE(stale,0)=1 OR (expires_at IS NOT NULL AND expires_at <= ?))"]
    const params: unknown[] = [at]
    if (options.personId) { where.push('person_id=?'); params.push(options.personId) }
    const rows = this.rows<ObservationRow>(`SELECT * FROM observations WHERE ${where.join(' AND ')} ORDER BY COALESCE(expires_at, last_seen_at, updated_at) ASC LIMIT ?`, [
      ...params, Math.max(1, Math.min(Number(options.limit) || 50, 500)),
    ])
    return rows.map((row) => this.obsRow(row)).map((observation) => ({
      ...observation,
      label: FIELD_LABEL[observation.field] || observation.field,
      heat: this.heat(observation, at),
      reason: observation.expiresAt && observation.expiresAt <= at ? 'TTL expired' : 'archived',
    }))
  }

  keepFact(id: string): Observation {
    const row = this.one<ObservationRow>('SELECT * FROM observations WHERE id=?', [id])
    if (!row) throw new Error('observation not found')
    const at = now()
    this.run('UPDATE observations SET stale=0, last_seen_at=?, expires_at=?, review_at=?, updated_at=? WHERE id=?', [
      at, inferExpiry(row.field, row.value, row.quote || '', at), at, at, id,
    ])
    return this.obsRow(this.one<ObservationRow>('SELECT * FROM observations WHERE id = ?', [id]) as ObservationRow)
  }

  dropFact(id: string): Observation {
    const row = this.one<ObservationRow>('SELECT * FROM observations WHERE id=?', [id])
    if (!row) throw new Error('observation not found')
    const at = now()
    this.run('UPDATE observations SET valid_to=COALESCE(valid_to, ?), stale=1, review_at=?, updated_at=? WHERE id=?', [at, at, at, id])
    return this.obsRow(this.one<ObservationRow>('SELECT * FROM observations WHERE id = ?', [id]) as ObservationRow)
  }

  mergeSuggestions(options: { personId?: string | undefined; threshold?: number | undefined; limit?: number | undefined } = {}): Array<Record<string, unknown>> {
    const threshold = Number(options.threshold) || 0.6
    const base = "status='confirmed' AND merged_into IS NULL AND valid_to IS NULL AND COALESCE(stale,0)=0"
    const list = (options.personId
      ? this.rows<ObservationRow>(`SELECT * FROM observations WHERE ${base} AND person_id=?`, [options.personId])
      : this.rows<ObservationRow>(`SELECT * FROM observations WHERE ${base}`)).map((row) => this.obsRow(row))
    const groups = new Map<string, Observation[]>()
    for (const observation of list) {
      if (SINGLE_VALUED.includes(observation.field)) continue
      const key = `${observation.personId}|${observation.field}`
      const group = groups.get(key) || []
      group.push(observation)
      groups.set(key, group)
    }
    const out: Array<Record<string, unknown>> = []
    for (const items of groups.values()) {
      for (let i = 0; i < items.length; i += 1) {
        for (let j = i + 1; j < items.length; j += 1) {
          const a = items[i] as Observation
          const b = items[j] as Observation
          const score = similarity(a.value, b.value)
          if (score < threshold) continue
          const keep = (a.evidenceCount || 1) >= (b.evidenceCount || 1) ? a : b
          const drop = keep === a ? b : a
          out.push({
            field: keep.field,
            label: FIELD_LABEL[keep.field] || keep.field,
            personId: keep.personId,
            person: keep.person,
            keep: { id: keep.id, value: keep.value, evidence: keep.evidenceCount },
            drop: { id: drop.id, value: drop.value, evidence: drop.evidenceCount },
            score: Math.round(score * 100) / 100,
          })
        }
      }
    }
    return out.sort((a, b) => Number(b.score) - Number(a.score)).slice(0, Math.max(1, Math.min(Number(options.limit) || 30, 100)))
  }

  applyMergeValue(input: { keepId: string; dropId: string }): Observation {
    const keep = this.one<ObservationRow>('SELECT * FROM observations WHERE id=?', [input.keepId])
    const drop = this.one<ObservationRow>('SELECT * FROM observations WHERE id=?', [input.dropId])
    if (!keep || !drop || keep.id === drop.id) throw new Error('invalid merge pair')
    if (keep.field !== drop.field) throw new Error('only observations of the same field can be merged')
    const at = now()
    this.run('UPDATE observations SET evidence_count=COALESCE(evidence_count,1)+?, last_seen_at=?, updated_at=? WHERE id=?', [
      drop.evidence_count || 1, at, at, keep.id,
    ])
    this.run("UPDATE observations SET merged_into=?, status='merged', updated_at=? WHERE id=?", [keep.id, at, drop.id])
    return this.obsRow(this.one<ObservationRow>('SELECT * FROM observations WHERE id = ?', [keep.id]) as ObservationRow)
  }

  mergeExact(personId?: string): { merged: number } {
    const base = "status='confirmed' AND merged_into IS NULL"
    const list = (personId
      ? this.rows<ObservationRow>(`SELECT * FROM observations WHERE ${base} AND person_id=?`, [personId])
      : this.rows<ObservationRow>(`SELECT * FROM observations WHERE ${base}`)).map((row) => this.obsRow(row))
    const groups = new Map<string, Observation[]>()
    for (const observation of list) {
      if (SINGLE_VALUED.includes(observation.field)) continue
      const key = `${observation.personId}|${observation.field}|${normalizeValue(observation.value)}`
      const group = groups.get(key) || []
      group.push(observation)
      groups.set(key, group)
    }
    let merged = 0
    for (const items of groups.values()) {
      if (items.length < 2) continue
      const sorted = [...items].sort((a, b) => b.evidenceCount - a.evidenceCount)
      const head = sorted[0] as Observation
      for (const drop of sorted.slice(1)) {
        this.applyMergeValue({ keepId: head.id, dropId: drop.id })
        merged += 1
      }
    }
    return { merged }
  }

  detectConflicts(): number {
    const at = now()
    let flagged = 0
    const groups = this.rows<{ person_id: string; field: string; n: number }>(
      "SELECT person_id, field, COUNT(DISTINCT value) AS n FROM observations WHERE status='confirmed' AND merged_into IS NULL GROUP BY person_id, field HAVING n > 1",
    ).filter((group) => SINGLE_VALUED.includes(group.field))
    for (const group of groups) {
      const list = this.rows<ObservationRow>(
        "SELECT * FROM observations WHERE person_id=? AND field=? AND status='confirmed' AND merged_into IS NULL ORDER BY COALESCE(valid_from, created_at) DESC",
        [group.person_id, group.field],
      ).map((row) => this.obsRow(row))
      this.run('UPDATE observations SET conflict=NULL WHERE person_id IS ? AND field=?', [group.person_id || null, group.field])
      const active = list.filter((observation) => this.isCurrent(observation, at))
      if (active.length < 2) continue
      this.run('UPDATE observations SET conflict=? WHERE id=?', [`coexists with "${(active[1] as Observation).value}"`, (active[0] as Observation).id])
      flagged += 1
    }
    return flagged
  }

  card(personId: string, options: { at?: number | undefined } = {}): PersonCard {
    const at = options.at || now()
    const personRow = this.one<PersonRow>('SELECT * FROM people WHERE id=?', [personId])
    if (!personRow) throw new Error('person not found')
    const person = this.personRow(personRow)
    const all = this.rows<ObservationRow>(
      "SELECT * FROM observations WHERE person_id=? AND status='confirmed' AND merged_into IS NULL ORDER BY COALESCE(valid_from, created_at) DESC",
      [personId],
    ).map((row) => this.obsRow(row))
    const current = all.filter((observation) => this.isCurrent(observation, at))
    const needsReview = all.filter((observation) => !observation.validTo && observation.expiresAt && observation.expiresAt <= at).map((observation) => ({
      id: observation.id,
      field: observation.field,
      label: FIELD_LABEL[observation.field] || observation.field,
      value: observation.value,
      quote: observation.quote,
      reason: observation.stale ? 'archived' : 'TTL expired',
      expiresAt: observation.expiresAt,
      heat: this.heat(observation, at),
    }))
    const sensitive = current.filter((observation) => observation.sensitive).length
    const safe = current.filter((observation) => !observation.sensitive).sort((a, b) => this.heat(b, at) - this.heat(a, at))
    const byField = new Map<string, Observation[]>()
    for (const observation of safe) {
      const list = byField.get(observation.field) || []
      list.push(observation)
      byField.set(observation.field, list)
    }
    const supportOf = (field: string) => (byField.get(field) || []).reduce((sum, observation) => sum + observation.evidenceCount, 0)
    const rowOf = (field: string) => {
      const list = byField.get(field) || []
      const cap = FIELD_CAP[field] ?? list.length
      const shown = list.slice(0, cap)
      return {
        field,
        label: FIELD_LABEL[field] || field,
        values: shown.map((observation) => observation.value),
        support: supportOf(field),
        level: levelOf(supportOf(field)),
        total: list.length,
        overflow: Math.max(0, list.length - shown.length),
        heat: Math.round((shown.reduce((sum, observation) => sum + this.heat(observation, at), 0) / (shown.length || 1)) * 100) / 100,
        conflict: (shown.find((observation) => observation.conflict) || list.find((observation) => observation.conflict))?.conflict || null,
        evidence: shown.slice(0, 6).map((observation) => ({
          id: observation.id,
          value: observation.value,
          quote: observation.quote,
          sourceKind: observation.sourceKind,
          sourceRef: observation.sourceRef,
          at: observation.validFrom || observation.createdAt,
          confidence: observation.confidence,
          conflict: observation.conflict,
          evidenceCount: observation.evidenceCount,
          lastSeenAt: observation.lastSeenAt,
          heat: this.heat(observation, at),
          verified: observation.quoteVerified,
        })),
      }
    }
    const section = (id: FieldGroup, title: string, fields: readonly string[]) => ({
      id,
      title,
      rows: fields.map((field) => rowOf(field)).filter((row) => row.support > 0),
    })
    const sections = [
      section('basic', '基本信息', FIELD_GROUPS.basic),
      section('character', '性格与价值观', FIELD_GROUPS.character),
      section('behavior', '处事方式', FIELD_GROUPS.behavior),
      section('voice', '说话风格', FIELD_GROUPS.voice),
      section('facts', '其他事实', FIELD_GROUPS.facts.filter((field) => field !== 'relation')),
    ].filter((value) => value.rows.length > 0)

    const relations = this.rows<Parameters<PersonaStore['relationRow']>[0]>("SELECT * FROM relations WHERE status='confirmed' AND (from_id=? OR to_id=?)", [person.id, person.id])
    const network = relations.map((row) => {
      const relation = this.relationRow(row)
      const otherId = relation.fromId === person.id ? relation.toId : relation.fromId
      return {
        id: relation.id,
        name: this.nameOfId(otherId),
        type: relation.type,
        strength: relation.strength,
        at: relation.createdAt,
        context: relation.context,
        groupOnly: relation.context === 'group',
      }
    })
    const pick = (field: string) => byField.get(field)?.[0]?.value || ''
    const bits = [pick('traits'), pick('decision'), pick('conflict'), pick('communication'), pick('value'), pick('preference')].filter(Boolean)
    const autoOneLiner = bits.length > 0 ? `${[...new Set(bits)].slice(0, 3).join('；')}。` : ''
    const oneLiner = person.oneLiner || autoOneLiner
    const newestFactAt = Math.max(0, ...safe.map((observation) => Math.max(observation.createdAt || 0, observation.lastSeenAt || 0)))
    const oneLinerAt = person.oneLiner ? (person.oneLinerAt || person.updatedAt || null) : null
    const covered = CARD_FIELDS.filter((field) => supportOf(field) > 0)
    const completeness = Math.min(100, Math.round((covered.length / CARD_FIELDS.length) * 100) + Math.min(8, Math.floor(safe.length / 6)))
    const pending = Number(this.one<{ n: number }>("SELECT COUNT(*) AS n FROM observations WHERE person_id=? AND status='pending'", [person.id])?.n) || 0
    const perFieldSupport = [...byField.values()].map((list) => list.reduce((sum, observation) => sum + observation.evidenceCount, 0))
    const overflow = sections.reduce((sum, value) => sum + value.rows.reduce((inner, row) => inner + row.overflow, 0), 0)

    return {
      person,
      sections,
      network,
      oneLiner,
      oneLinerAt,
      oneLinerStale: oneLinerAt !== null && newestFactAt > oneLinerAt,
      completeness,
      needsReview,
      metrics: {
        supportMedian: median(perFieldSupport),
        conflictRatio: safe.length > 0 ? Math.round((safe.filter((observation) => observation.conflict).length / safe.length) * 100) : 0,
        needsReview: needsReview.length,
        unverified: safe.filter((observation) => observation.quoteVerified === false).length,
        overflow,
      },
      counts: { confirmed: safe.length, pending, sensitive, fields: covered.length, total: CARD_FIELDS.length },
      empty: all.length === 0,
    }
  }

  peopleList(): Array<Person & { confirmed: number; pending: number; review: number; lastAt: number; completeness: number }> {
    const at = now()
    return this.rows<PersonRow>(
      'SELECT * FROM people WHERE is_self=1 OR EXISTS (SELECT 1 FROM observations o WHERE o.person_id = people.id) ORDER BY is_self DESC, COALESCE(created_at, 0) DESC, name',
    ).map((row) => this.personRow(row)).map((person) => {
      const live = this.rows<ObservationRow>(
        "SELECT * FROM observations WHERE person_id=? AND status='confirmed' AND merged_into IS NULL AND valid_to IS NULL",
        [person.id],
      ).map((row) => this.obsRow(row)).filter((observation) => this.isCurrent(observation, at))
      const covered = new Set(live.map((observation) => observation.field).filter((field) => CARD_FIELDS.includes(field)))
      const confirmed = live.filter((observation) => !observation.sensitive).length
      const pending = Number(this.one<{ n: number }>("SELECT COUNT(*) AS n FROM observations WHERE person_id=? AND status='pending'", [person.id])?.n) || 0
      const review = Number(this.one<{ n: number }>(
        "SELECT COUNT(*) AS n FROM observations WHERE person_id=? AND status='confirmed' AND merged_into IS NULL AND valid_to IS NULL AND (COALESCE(stale,0)=1 OR (expires_at IS NOT NULL AND expires_at <= ?))",
        [person.id, at],
      )?.n) || 0
      const lastAt = Number(this.one<{ t: number | null }>('SELECT MAX(updated_at) AS t FROM observations WHERE person_id=?', [person.id])?.t) || person.updatedAt
      const completeness = Math.min(100, Math.round((covered.size / CARD_FIELDS.length) * 100) + Math.min(8, Math.floor(confirmed / 6)))
      return { ...person, confirmed, pending, review, lastAt, completeness }
    })
  }

  people(includeGroup = true): Person[] {
    return this.rows<PersonRow>('SELECT * FROM people ORDER BY is_self DESC, COALESCE(created_at, 0) DESC, name').map((row) => this.personRow(row))
      .filter((person) => includeGroup || !person.groupOnly)
  }

  profile(personId?: string): Record<string, unknown> {
    const person = personId ? this.one<PersonRow>('SELECT * FROM people WHERE id=?', [personId]) : undefined
    const observations = (id: string) => this.rows<ObservationRow>("SELECT * FROM observations WHERE person_id=? AND status='confirmed' AND merged_into IS NULL ORDER BY field, COALESCE(valid_from, created_at) DESC", [id]).map((row) => this.obsRow(row))
    const self = this.one<PersonRow>('SELECT * FROM people WHERE is_self=1 LIMIT 1')
    const others = this.rows<PersonRow>('SELECT * FROM people WHERE is_self=0 ORDER BY COALESCE(created_at, 0) DESC, name').map((row) => this.personRow(row))
    const relations = this.rows<Parameters<PersonaStore['relationRow']>[0]>("SELECT * FROM relations WHERE status='confirmed'").map((row) => this.relationRow(row))
    if (person) {
      const value = this.personRow(person)
      return {
        person: value,
        observations: observations(value.id),
        relations: relations.filter((relation) => relation.fromId === value.id || relation.toId === value.id),
      }
    }
    return {
      self: self ? { person: this.personRow(self), observations: observations(self.id) } : null,
      others: others.map((value) => ({ person: value, observations: observations(value.id).slice(0, 12) })),
      relations,
      groupOnly: others.filter((value) => value.groupOnly).map((value) => value.name),
    }
  }

  drift(personId: string, limit = 8): Array<Record<string, unknown>> {
    const observations = this.rows<ObservationRow>("SELECT * FROM observations WHERE person_id=? AND status='confirmed' AND merged_into IS NULL", [personId]).map((row) => this.obsRow(row))
    const byField = new Map<string, Observation[]>()
    for (const observation of observations) {
      const list = byField.get(observation.field) || []
      list.push(observation)
      byField.set(observation.field, list)
    }
    const out: Array<Record<string, unknown>> = []
    for (const [field, list] of byField) {
      if (!SINGLE_VALUED.includes(field)) continue
      const sorted = [...list].sort((a, b) => (a.validFrom || a.createdAt) - (b.validFrom || b.createdAt))
      const from = sorted[0]
      const to = sorted[sorted.length - 1]
      if (sorted.length >= 2 && from && to && from.value !== to.value) {
        out.push({ kind: 'drift', field, label: FIELD_LABEL[field] || field, from: from.value, to: to.value, at: to.validFrom || to.createdAt })
      }
      const bad = [...sorted].reverse().find((observation) => observation.conflict)
      if (bad) out.push({ kind: 'conflict', field, label: FIELD_LABEL[field] || field, value: bad.value, note: bad.conflict, at: bad.updatedAt || bad.createdAt })
    }
    return out.sort((a, b) => Number(b.at) - Number(a.at)).slice(0, Math.max(1, Math.min(limit, 50)))
  }

  asOf(options: { personId?: string | undefined; at: number; mode?: 'event' | 'known' | undefined }): Record<string, unknown> {
    const at = Number(options.at)
    if (!at) throw new Error('at is required')
    const known = options.mode === 'known' ? 'AND created_at <= ?' : ''
    const params = options.mode === 'known' ? [options.personId || null, at, at, at] : [options.personId || null, at, at]
    const list = this.rows<ObservationRow>(
      `SELECT * FROM observations
       WHERE person_id IS ? AND status='confirmed' AND merged_into IS NULL
         AND COALESCE(valid_from, created_at) <= ?
         AND (valid_to IS NULL OR valid_to > ?)
         ${known}
       ORDER BY field, COALESCE(valid_from, created_at) DESC`,
      params,
    ).map((row) => this.obsRow(row))
    const byField = new Map<string, Observation[]>()
    for (const observation of list) {
      const group = byField.get(observation.field) || []
      group.push(observation)
      byField.set(observation.field, group)
    }
    const fields = [...byField.entries()].map(([field, items]) => ({
      field,
      label: FIELD_LABEL[field] || field,
      value: (items[0] as Observation).value,
      history: SINGLE_VALUED.includes(field) ? items.map((observation) => ({ value: observation.value, from: observation.validFrom || observation.createdAt, to: observation.validTo })) : [],
      values: SINGLE_VALUED.includes(field) ? undefined : [...new Set(items.map((observation) => observation.value))],
      at: (items[0] as Observation).validFrom || (items[0] as Observation).createdAt,
      confidence: (items[0] as Observation).confidence,
    }))
    return { personId: options.personId || null, at, mode: options.mode === 'known' ? 'known' : 'event', fields, count: list.length }
  }

  timeline(personId: string, field?: string): Array<Observation & { at: number }> {
    const list = field
      ? this.rows<ObservationRow>('SELECT * FROM observations WHERE person_id=? AND field=? AND status=\'confirmed\' ORDER BY COALESCE(valid_from, created_at)', [personId, field])
      : this.rows<ObservationRow>("SELECT * FROM observations WHERE person_id=? AND status='confirmed' ORDER BY COALESCE(valid_from, created_at)", [personId])
    return list.map((row) => this.obsRow(row)).map((observation) => ({ ...observation, at: observation.validFrom || observation.createdAt }))
  }

  inject(options: { personId: string; maxChars?: number | undefined; query?: string | undefined; at?: number | null | undefined }): { markdown: string; chars: number; budget: number; dropped: number; sections: Record<string, number>; asOf: number | null } {
    const at = options.at ? Number(options.at) : now()
    const card = this.card(options.personId, { at: options.at ? at : undefined })
    const budget = Math.max(400, Number(options.maxChars) || 6000)
    const head = [`## ${card.person.name}${card.person.relation ? ` (${card.person.relation})` : ''}`]
    if (options.at) head.push(`- Facts below are as of ${new Date(at).toISOString().slice(0, 10)}; earlier statements may no longer hold`)
    if (card.oneLiner) head.push(`- Summary: ${card.oneLiner}`)

    const terms: string[] = []
    for (const word of String(options.query || '').split(/[，。？！、\s,?]+/).filter((value) => value.length >= 2)) {
      terms.push(word)
      if (/[\u3400-\u9fff]/.test(word)) for (let index = 0; index < word.length - 1; index += 1) terms.push(word.slice(index, index + 2))
    }
    const relevance = (row: { label: string; values: string[]; evidence: Array<{ quote: string }> }): number => {
      if (terms.length === 0) return 1
      const text = `${row.label} ${row.values.join(' ')} ${row.evidence.map((item) => item.quote).join(' ')}`
      let hit = 0
      for (const term of new Set(terms)) if (text.includes(term)) hit += 1
      return 1 + hit
    }
    const lineOf = (row: { field: string; label: string; values: string[]; support: number; evidence: Array<{ quote: string }> }): string | null => {
      if (row.field === 'voice') {
        const sample = row.evidence[0]?.quote
        return sample ? `- Voice sample: "${sample.slice(0, 60)}"` : null
      }
      if (row.field === 'style') return `- Speech habit: ${[...new Set(row.values)].slice(0, 4).join(' / ')}`
      const tail = row.support >= 4 ? '' : ` (${row.support} evidence${row.support < 2 ? ', low confidence' : ''})`
      return `- ${row.label}: ${[...new Set(row.values)].slice(0, 2).join(' / ')}${tail}`
    }
    const entries: Array<{ sec: FieldGroup; row: (typeof card.sections)[number]['rows'][number]; text: string; score: number }> = []
    for (const section of card.sections) {
      for (const row of section.rows) {
        const text = lineOf(row)
        if (!text) continue
        entries.push({ sec: section.id, row, text, score: (FIELD_PRIORITY[section.id] ?? 0.5) * (0.4 + row.heat) * relevance(row) })
      }
    }
    entries.sort((a, b) => b.score - a.score)
    const taken: typeof entries = []
    const quotaChars: Record<string, number> = {}
    const capOf = (sec: FieldGroup) => Math.round(budget * (SECTION_QUOTA[sec] ?? 0.1))
    const titleOf = (sec: FieldGroup) => card.sections.find((section) => section.id === sec)?.title || sec
    let chars = head.join('\n').length
    const take = (entry: (typeof entries)[number], strict: boolean): boolean => {
      const headerCost = quotaChars[entry.sec] ? 0 : titleOf(entry.sec).length + 5
      if (chars + entry.text.length + 1 + headerCost > budget) return false
      if (strict && (quotaChars[entry.sec] || 0) + entry.text.length > capOf(entry.sec)) return false
      taken.push(entry)
      quotaChars[entry.sec] = (quotaChars[entry.sec] || 0) + entry.text.length
      chars += entry.text.length + 1 + headerCost
      return true
    }
    const chosen = new Set<(typeof entries)[number]>()
    for (const entry of entries) if (take(entry, true)) chosen.add(entry)
    let dropped = 0
    for (const entry of entries) {
      if (chosen.has(entry)) continue
      if (take(entry, false)) chosen.add(entry)
      else dropped += 1
    }
    const lines: string[] = []
    let used = head.join('\n').length
    const append = (text: string): boolean => {
      if (used + text.length + 1 > budget) return false
      lines.push(text)
      used += text.length + 1
      return true
    }
    let tailDropped = 0
    for (const sectionId of ['behavior', 'character', 'voice', 'basic', 'facts'] as FieldGroup[]) {
      const sectionEntries = taken.filter((entry) => entry.sec === sectionId)
      if (sectionEntries.length === 0) continue
      if (!append(`### ${titleOf(sectionId)}`)) continue
      for (const entry of sectionEntries) if (!append(entry.text)) tailDropped += 1
    }
    for (const relation of card.network.slice(0, 4)) {
      if (!append(`- Relation: ${relation.name}${relation.type ? ` (${relation.type})` : ''}`)) tailDropped += 1
    }
    if (card.counts.sensitive > 0) append(`- Sensitive facts excluded: ${card.counts.sensitive}`)
    if (card.needsReview.length > 0) append(`- Needs review: ${card.needsReview.length} expired facts not injected`)
    const markdown = [...head, ...lines].join('\n')
    return { markdown, chars: markdown.length, budget, dropped: dropped + tailDropped, sections: quotaChars, asOf: options.at ? at : null }
  }

  injectForText(options: { text: string; maxChars?: number | undefined; limit?: number | undefined }): { markdown: string; people: string[]; chars: number; parts: Array<{ personId: string; name: string; markdown: string }> } {
    const query = String(options.text || '')
    if (!query.trim()) return { markdown: '', people: [], chars: 0, parts: [] }
    const named = this.rows<PersonRow>('SELECT * FROM people WHERE is_self=0 ORDER BY COALESCE(created_at, 0) DESC').map((row) => this.personRow(row))
      .filter((person) => [person.name, ...person.aliases].some((name) => name && name.length >= 2 && query.includes(name)))
      .slice(0, Math.max(1, Number(options.limit) || 3))
    const parts: Array<{ personId: string; name: string; markdown: string }> = []
    for (const person of named) {
      try {
        const result = this.inject({ personId: person.id, maxChars: options.maxChars || 600, query })
        if (result.markdown.trim()) parts.push({ personId: person.id, name: person.name, markdown: result.markdown })
      } catch { /* one person does not block the rest */ }
    }
    const markdown = parts.map((part) => part.markdown).join('\n\n')
    return { markdown, people: parts.map((part) => part.name), chars: markdown.length, parts }
  }

  importChat(input: { text: string; format?: string; kind?: string; title?: string; selfName?: string }): Record<string, unknown> {
    const raw = String(input.text || '')
    if (raw.trim().length < 10) throw new Error('input is too short')
    const hash = hashText(raw)
    const duplicate = this.one<{ id: string; chunks: number }>('SELECT * FROM imports WHERE hash = ?', [hash])
    if (duplicate) return { deduped: true, importId: duplicate.id, added: 0, messages: duplicate.chunks }
    const parsed = parseChatAuto(raw, { format: input.format || 'auto' })
    const messages = parsed.messages.filter((message) => message && message.speaker && message.text)
    if (messages.length === 0) throw new Error('no messages parsed from the input')
    const id = uid('i')
    this.run('INSERT INTO imports VALUES (?,?,?,?,?,?,?)', [
      id, input.kind || 'chat', (input.title || 'chat export').slice(0, 120), hash, messages.length, input.selfName || null, now(),
    ])
    if (input.selfName) this.upsertPerson(input.selfName, { isSelf: true })
    const speakers = new Set(messages.map((message) => message.speaker))
    const context = parsed.chatType || (speakers.size > 2 ? 'group' : 'direct')
    const isGroup = context === 'group'
    const facts = extractFacts(messages, { selfName: input.selfName || '' })
    let added = 0
    for (const fact of facts) {
      const person = fact.speaker === '__self__'
        ? this.upsertPerson(input.selfName || 'me', { isSelf: true })
        : this.upsertPerson(fact.speaker, { groupOnly: isGroup })
      const row = this.commit({
        personId: person?.id || '',
        person: fact.speaker === '__self__' ? 'self' : fact.speaker,
        field: fact.field,
        value: fact.value,
        quote: fact.quote,
        sourceKind: input.kind || 'chat',
        sourceRef: `${id}:${messages.indexOf(messages.find((message) => message.text === fact.quote) || (messages[0] as ChatMessage))}`,
        status: 'pending',
        sensitive: fact.sensitive,
        context,
        at: fact.at,
      })
      if (!row) continue
      added += 1
      if (fact.relationTo && person) {
        this.run(
          'INSERT INTO relations (id, from_id, to_id, type, strength, direction, source_ref, status, created_at, context) VALUES (?,?,?,?,?,?,?,?,?,?)',
          [uid('r'), person.id, '__self__', fact.value, isGroup ? 0.3 : 0.6, 'affects', id, 'pending', now(), context],
        )
      }
    }
    this.run(
      `UPDATE people SET group_only = CASE
         WHEN EXISTS (SELECT 1 FROM observations o WHERE o.person_id = people.id AND o.context = 'direct' AND o.status != 'rejected') THEN 0
         ELSE group_only END`,
    )
    return {
      deduped: false,
      importId: id,
      format: parsed.format,
      context,
      messages: messages.length,
      people: speakers.size,
      added,
      reviewed: 0,
      statsUpdated: 0,
      statsPeople: 0,
      warnings: parsed.warnings || [],
    }
  }

  mergePeople(input: { keepId: string; aliasIds: string[] }): Person {
    const keep = this.one<PersonRow>('SELECT * FROM people WHERE id=?', [input.keepId])
    if (!keep) throw new Error('target person not found')
    const merged = new Set(J<string[]>(keep.aliases, []))
    for (const aliasId of input.aliasIds) {
      const other = this.one<PersonRow>('SELECT * FROM people WHERE id=?', [aliasId])
      if (!other) continue
      merged.add(other.name)
      this.run('UPDATE observations SET person_id=? WHERE person_id=?', [input.keepId, aliasId])
      this.run('UPDATE relations SET from_id=? WHERE from_id=?', [input.keepId, aliasId])
      this.run('UPDATE relations SET to_id=? WHERE to_id=?', [input.keepId, aliasId])
      this.run('DELETE FROM people WHERE id=?', [aliasId])
    }
    this.mergeExact(input.keepId)
    this.run('UPDATE people SET aliases=?, updated_at=? WHERE id=?', [JSON.stringify([...merged]), now(), input.keepId])
    return this.personRow(this.one<PersonRow>('SELECT * FROM people WHERE id=?', [input.keepId]) as PersonRow)
  }

  setOneLiner(personId: string, text: string): Person {
    const value = String(text || '').trim().slice(0, 200)
    this.run('UPDATE people SET one_liner=?, one_liner_at=?, updated_at=? WHERE id=?', [value || null, value ? now() : null, now(), personId])
    return this.personRow(this.one<PersonRow>('SELECT * FROM people WHERE id=?', [personId]) as PersonRow)
  }

  ask(question: string): { found: boolean; answer: string; citations: Array<Record<string, unknown>> } {
    const query = String(question || '').trim()
    if (!query) throw new Error('question is required')
    const at = now()
    const facts = this.rows<ObservationRow>("SELECT * FROM observations WHERE status='confirmed' AND merged_into IS NULL")
      .map((row) => this.obsRow(row))
      .filter((observation) => this.isCurrent(observation, at))
      .sort((a, b) => this.heat(b, at) - this.heat(a, at))
    const people = this.rows<PersonRow>('SELECT * FROM people').map((row) => this.personRow(row))
    const relations = this.rows<Parameters<PersonaStore['relationRow']>[0]>('SELECT * FROM relations').map((row) => this.relationRow(row))
    const nameOf = (id: string) => id === '__self__' ? (people.find((person) => person.isSelf)?.name || 'me') : (people.find((person) => person.id === id)?.name || id)
    const words = query.split(/[，。？！、\s,?]+/).filter((word) => word.length >= 2)
    const grams: string[] = []
    for (const word of words) {
      if (!/[\u3400-\u9fff]/.test(word)) continue
      for (let index = 0; index < word.length - 1; index += 1) grams.push(word.slice(index, index + 2))
    }
    const tokens = [...new Set([...words, ...grams])]
    const hit = (text: string) => tokens.some((token) => String(text || '').includes(token))
    const hitFact = (fact: Observation) => hit(fact.value) || hit(fact.quote) || hit(fact.person) || hit(nameOf(fact.personId))
    const texts = facts.map((fact) => `${fact.value} ${fact.quote} ${fact.person || ''} ${nameOf(fact.personId)}`)
    const df = new Map<string, number>()
    for (const token of tokens) df.set(token, texts.filter((text) => text.includes(token)).length)
    const phrases = words.filter((word) => word.length >= 3)
    const relevance = (index: number) => {
      const text = texts[index] || ''
      const matched = [...new Set(tokens.filter((token) => text.includes(token)))]
      const score = matched.reduce((sum, token) => sum + 1 / Math.max(1, df.get(token) || 1), 0)
      const phraseHit = phrases.some((phrase) => text.includes(phrase))
      return { phraseHit, hits: matched.length, score, ok: phraseHit || (matched.length >= 2 && score >= 0.8) }
    }
    const citations: Array<Record<string, unknown>> = []
    const lines: string[] = []
    const person = people.find((candidate) => query.includes(candidate.name) || candidate.aliases.some((alias) => alias && query.includes(alias)))
    const wantWho = /该找谁|找谁|谁能|通过谁/.test(query)
    const wantReact = /反应|态度|会同意|会反对/.test(query)
    const wantImpact = /影响谁|影响到谁/.test(query)
    if (wantWho || wantReact) {
      const fields = ['decision', 'conflict', 'stress', 'commitment', 'communication', 'value', 'traits', 'stance', 'preference', 'constraint']
      const related = person
        ? facts.filter((fact) => fact.personId === person.id && fields.includes(fact.field))
        : facts.filter((fact) => ['stance', 'decision', 'conflict'].includes(fact.field) && hit(fact.value))
      for (const fact of related.slice(0, 8)) {
        lines.push(`- ${fact.person || nameOf(fact.personId)} · ${FIELD_LABEL[fact.field] || fact.field}: ${fact.value}`)
        citations.push({ kind: 'observation', id: fact.id, quote: fact.quote, source: fact.sourceRef, at: fact.validFrom || fact.createdAt })
      }
    }
    if (wantReact && person && lines.length === 0) {
      return { found: false, answer: `Unknown: the profile has no behavior records for ${person.name}.`, citations: [] }
    }
    if (wantWho && !person) {
      const scored = people.filter((candidate) => !candidate.isSelf).map((candidate) => {
        const mine = facts.filter((fact, index) => fact.personId === candidate.id && (relevance(index).ok || hit(fact.field)))
        return { person: candidate, mine, score: mine.length + (relations.some((relation) => relation.fromId === candidate.id || relation.toId === candidate.id) ? 0.5 : 0) }
      }).filter((item) => item.mine.length > 0).sort((a, b) => b.score - a.score).slice(0, 4)
      for (const item of scored) {
        const evidence = item.mine[0] as Observation | undefined
        if (!evidence) continue
        lines.push(`- Suggest ${item.person.name}${item.person.relation ? ` (${item.person.relation})` : ''}: ${evidence.value}`)
        citations.push({ kind: 'observation', id: evidence.id, quote: evidence.quote, source: evidence.sourceRef, at: evidence.validFrom || evidence.createdAt })
      }
    }
    if (wantWho) {
      const linked = person
        ? relations.filter((relation) => relation.fromId === person.id || relation.toId === person.id).map((relation) => relation.fromId === person.id ? nameOf(relation.toId) : nameOf(relation.fromId))
        : [...new Set(relations.map((relation) => nameOf(relation.toId)))].filter((name) => people.some((candidate) => candidate.name === name && !candidate.isSelf))
      if (linked.length > 0) lines.push(`- Network: ${[...new Set(linked)].slice(0, 6).join(' / ')}`)
    }
    if (wantImpact && person) {
      const affected = relations.filter((relation) => relation.fromId === person.id || relation.toId === person.id).map((relation) => relation.fromId === person.id ? nameOf(relation.toId) : nameOf(relation.fromId))
      if (affected.length > 0) lines.push(`- Affects: ${[...new Set(affected)].join(' / ')}`)
    }
    if (lines.length === 0) {
      const scored = facts.map((fact, index) => ({ fact, ...relevance(index) })).filter((item) => item.ok)
        .sort((a, b) => Number(b.phraseHit) - Number(a.phraseHit) || b.score - a.score || this.heat(b.fact, at) - this.heat(a.fact, at))
      for (const item of scored.slice(0, 8)) {
        lines.push(`- ${item.fact.person || nameOf(item.fact.personId)} · ${FIELD_LABEL[item.fact.field] || item.fact.field}: ${item.fact.value}`)
        citations.push({ kind: 'observation', id: item.fact.id, quote: item.fact.quote, source: item.fact.sourceRef, at: item.fact.validFrom || item.fact.createdAt })
      }
    }
    if (lines.length === 0) {
      const network = relations.map((relation) => ({ name: nameOf(relation.toId === '__self__' ? relation.fromId : relation.toId), type: relation.type }))
        .filter((item) => item.name && people.some((person) => person.name === item.name && !person.isSelf))
      const hint = network.length > 0 ? `\nAvailable relations: ${[...new Set(network.map((item) => `${item.name}${item.type ? ` (${item.type})` : ''}`))].slice(0, 6).join(' / ')}` : ''
      return { found: false, answer: `Unknown: the profile has no facts supporting this judgment.${hint}`, citations: [] }
    }
    return { found: true, answer: lines.join('\n'), citations }
  }

  removePerson(personId: string): { removed: number } {
    const before = Number(this.one<{ n: number }>('SELECT COUNT(*) AS n FROM observations')?.n) || 0
    this.run('DELETE FROM observations WHERE person_id=?', [personId])
    this.run('DELETE FROM relations WHERE from_id=? OR to_id=?', [personId, personId])
    this.run('DELETE FROM people WHERE id=?', [personId])
    this.run('DELETE FROM meta WHERE k=?', [`llm:${personId}`])
    const after = Number(this.one<{ n: number }>('SELECT COUNT(*) AS n FROM observations')?.n) || 0
    return { removed: before - after }
  }

  stats(): Record<string, number> {
    const at = now()
    return {
      people: Number(this.one<{ n: number }>('SELECT COUNT(*) AS n FROM people')?.n) || 0,
      pending: Number(this.one<{ n: number }>("SELECT COUNT(*) AS n FROM observations WHERE status='pending'")?.n) || 0,
      confirmed: Number(this.one<{ n: number }>("SELECT COUNT(*) AS n FROM observations WHERE status='confirmed' AND merged_into IS NULL")?.n) || 0,
      current: Number(this.one<{ n: number }>("SELECT COUNT(*) AS n FROM observations WHERE status='confirmed' AND merged_into IS NULL AND valid_to IS NULL")?.n) || 0,
      stale: Number(this.one<{ n: number }>(
        "SELECT COUNT(*) AS n FROM observations WHERE status='confirmed' AND merged_into IS NULL AND valid_to IS NULL AND (COALESCE(stale,0)=1 OR (expires_at IS NOT NULL AND expires_at <= ?))",
        [at],
      )?.n) || 0,
      merged: Number(this.one<{ n: number }>("SELECT COUNT(*) AS n FROM observations WHERE status='merged'")?.n) || 0,
      relations: Number(this.one<{ n: number }>('SELECT COUNT(*) AS n FROM relations')?.n) || 0,
      imports: Number(this.one<{ n: number }>('SELECT COUNT(*) AS n FROM imports')?.n) || 0,
    }
  }

  exportMarkdown(): string {
    const lines: string[] = [`# Persona export ${new Date().toISOString()}`, '']
    for (const person of this.peopleList()) {
      lines.push(`## ${person.name}`, '')
      if (person.relation) lines.push(`- Relation: ${person.relation}`)
      const card = this.card(person.id)
      if (card.oneLiner) lines.push(`- Summary: ${card.oneLiner}`)
      for (const section of card.sections) {
        for (const row of section.rows) lines.push(`- ${row.label}: ${row.values.join(' / ')}`)
      }
      lines.push('')
    }
    return lines.join('\n')
  }

  close(): void {
    this.db?.close()
    this.db = null
  }
}
