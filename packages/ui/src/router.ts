/**
 * The browser face's route table.
 *
 * Two classes of route live here, and the split is the security boundary:
 *
 * - `GET` routes read the same stores the `cockpit_*` tools write. They never
 *   mutate state, so the browser cannot drift from the agent's view.
 * - `POST` routes are human review actions: accepting a page, resolving a
 *   suggestion, confirming or rejecting an observation, editing a draft,
 *   choosing one of the four kinds of forgetting. The agent has no route here;
 *   a model reaches these stores through tools, which keep theirs.
 *
 * Every store call goes through the public store API so the invariants stay in
 * one place: agent writes cannot touch `reviewed`/`stale`, a draft write must
 * preserve human claims, observations without a source cannot be confirmed,
 * and evict is not invalidate.
 */

import type { IncomingMessage, ServerResponse } from 'node:http'
import type { KnowledgeStore } from 'spin-cockpit-knowledge/store'
import type { MemoryStore, Layer } from 'spin-cockpit-memory/store'
import type { PersonaStore } from 'spin-cockpit-persona/store'
import type { WikiStore } from 'spin-cockpit-wiki/store'
import type { EventHub } from './events.js'
import { HttpError, choice, fail, flag, optional, readJsonBody, send, text } from 'spin-cockpit-shared'

export interface StoreSet {
  wiki: WikiStore
  knowledge: KnowledgeStore
  memory: MemoryStore
  persona: PersonaStore
}

export interface RouterOptions {
  stores: StoreSet
  events: EventHub
  maxBodyBytes: number
}

const PAGE_STATUSES = ['draft', 'reviewed', 'stale'] as const
const REVIEW_DECISIONS = ['accept', 'reject', 'stale'] as const
const SUGGESTION_DECISIONS = ['accept', 'reject'] as const
const NOTE_KINDS = ['rule', 'gotcha', 'guess', 'preference', 'decision'] as const
const NOTE_STATUSES = ['new', 'verified', 'stale', 'rejected'] as const
/** The four kinds of forgetting stay separate; there is no generic delete. */
const FORGET_MODES = ['invalidate', 'archive', 'restore', 'demote'] as const

function count(url: URL, name: string, fallback: number, max = 500): number {
  const parsed = Number(url.searchParams.get(name))
  return Number.isFinite(parsed) && parsed > 0 ? Math.min(Math.trunc(parsed), max) : fallback
}

function query(url: URL, name: string): string | undefined {
  const value = url.searchParams.get(name)
  return value && value.trim() ? value.trim() : undefined
}

function required(url: URL, name: string): string {
  const value = query(url, name)
  if (!value) throw new HttpError(400, `${name} is required`)
  return value
}

async function get(path: string, url: URL, { stores }: RouterOptions): Promise<unknown> {
  const { wiki, knowledge, memory, persona } = stores
  switch (path) {
    case '':
    case 'overview':
      return {
        wiki: await wiki.status(),
        knowledge: knowledge.status(),
        memory: memory.overview(),
        persona: persona.stats(),
      }
    case 'wiki/pages': {
      const status = query(url, 'status')
      if (status && !(PAGE_STATUSES as readonly string[]).includes(status)) throw new HttpError(400, 'unknown page status')
      return {
        pages: await wiki.listPages({
          ...(status ? { status: status as (typeof PAGE_STATUSES)[number] } : {}),
          ...(query(url, 'query') ? { query: query(url, 'query') as string } : {}),
        }),
      }
    }
    case 'wiki/page':
      return { page: await wiki.getPage(required(url, 'id')) }
    case 'wiki/sources':
      return { sources: await wiki.listSources() }
    case 'wiki/suggestions':
      return {
        suggestions: await wiki.suggestionList({
          status: (query(url, 'status') as 'pending' | 'accepted' | 'rejected' | undefined) ?? 'pending',
          limit: count(url, 'limit', 100),
        }),
      }
    case 'wiki/revisions':
      return { revisions: await wiki.revisionList(required(url, 'id'), count(url, 'limit', 50)) }
    case 'wiki/revision':
      return { revision: await wiki.revisionGet(required(url, 'id')), diff: await wiki.revisionDiff(required(url, 'id')) }
    case 'wiki/trash':
      return { pages: await wiki.trashList() }
    case 'wiki/graph':
      return await wiki.graph()
    case 'kb/documents':
      return { documents: knowledge.list({ limit: count(url, 'limit', 100) }) }
    case 'kb/search': {
      const search = query(url, 'q')
      if (!search) return { hits: [] as unknown[], ftsCount: 0, mode: 'fts', degraded: 'no-vector' }
      return knowledge.searchWithEmbedding(search, { limit: count(url, 'limit', 20) })
    }
    case 'kb/read': {
      const page = query(url, 'page')
      return knowledge.read(required(url, 'id'), {
        maxChars: count(url, 'maxChars', 20_000, 200_000),
        ...(page ? { page: Number(page) || 1 } : {}),
      })
    }
    case 'memory/entries':
      return {
        entries: memory.entryList({
          includeInvalidated: url.searchParams.get('archived') === '1',
          ...(query(url, 'layer') ? { layer: query(url, 'layer') as Layer } : {}),
          ...(url.searchParams.get('asOf') ? { asOf: Number(url.searchParams.get('asOf')) || 0 } : {}),
          ...(query(url, 'query') ? { query: query(url, 'query') as string } : {}),
          limit: count(url, 'limit', 100),
        }),
      }
    case 'memory/notes':
      return {
        notes: memory.noteList({
          ...(query(url, 'status') ? { status: query(url, 'status') as (typeof NOTE_STATUSES)[number] } : {}),
          ...(query(url, 'kind') ? { kind: query(url, 'kind') as (typeof NOTE_KINDS)[number] } : {}),
          limit: count(url, 'limit', 100),
        }),
      }
    case 'memory/revisions':
      return { revisions: memory.noteRevisions(required(url, 'id'), count(url, 'limit', 20)) }
    case 'memory/suggestions':
      return {
        suggestions: memory.suggestionList({
          status: (query(url, 'status') as 'pending' | 'accepted' | 'rejected' | undefined) ?? 'pending',
          limit: count(url, 'limit', 100),
        }),
      }
    case 'persona/people':
      return { people: persona.peopleList() }
    case 'persona/card': {
      const at = query(url, 'at')
      return {
        card: persona.card(required(url, 'id'), at ? { at: Number(at) || 0 } : {}),
      }
    }
    case 'persona/pending':
      return { observations: persona.pending(count(url, 'limit', 200)) }
    case 'persona/review':
      return {
        observations: persona.reviewQueue({
          ...(query(url, 'personId') ? { personId: query(url, 'personId') as string } : {}),
          limit: count(url, 'limit', 50),
        }),
      }
    case 'persona/merge':
      return {
        suggestions: persona.mergeSuggestions({
          ...(query(url, 'personId') ? { personId: query(url, 'personId') as string } : {}),
          limit: count(url, 'limit', 30),
        }),
      }
    case 'persona/conflicts': {
      const out: Array<Record<string, unknown>> = []
      for (const person of persona.peopleList()) {
        const card = persona.card(person.id)
        for (const section of card.sections) {
          for (const row of section.rows) {
            if (!row.conflict) continue
            out.push({ personId: person.id, person: person.name, field: row.field, label: row.label, value: row.values, note: row.conflict })
          }
        }
      }
      return { conflicts: out }
    }
    case 'persona/timeline':
      return {
        timeline: persona.timeline(required(url, 'id'), query(url, 'field')),
      }
    case 'persona/drift':
      return { drift: persona.drift(required(url, 'id'), count(url, 'limit', 8)) }
    case 'persona/as-of': {
      const at = Number(url.searchParams.get('at'))
      if (!Number.isFinite(at) || at <= 0) throw new HttpError(400, 'at is required (epoch ms)')
      return persona.asOf({ at, ...(query(url, 'personId') ? { personId: query(url, 'personId') as string } : {}) })
    }
    default:
      throw new HttpError(404, `not found: ${path}`)
  }
}

async function post(path: string, req: IncomingMessage, options: RouterOptions): Promise<unknown> {
  try {
    return await mutate(path, req, options)
  } catch (error) {
    // A store rejects with a domain message ("page not found", "a fact without
    // a source cannot be confirmed") — that is a client mistake, not a server
    // fault, so it answers 400 and the message reaches the person who clicked.
    if (error instanceof HttpError) throw error
    throw new HttpError(400, String((error as Error)?.message || error))
  }
}

async function mutate(path: string, req: IncomingMessage, { stores, events, maxBodyBytes }: RouterOptions): Promise<unknown> {
  const { wiki, knowledge, memory, persona } = stores
  const body = await readJsonBody(req, maxBodyBytes)
  const done = (kind: string, action: string, value: unknown): unknown => {
    events.emit(kind, action)
    return value
  }

  switch (path) {
    // ---- wiki: human review and editing -----------------------------------
    case 'wiki/review': {
      const page = await wiki.reviewPage({
        idOrSlug: text(body, 'id'),
        decision: choice(body, 'decision', REVIEW_DECISIONS),
        ...(optional(body, 'feedback') ? { feedback: optional(body, 'feedback') as string } : {}),
      })
      return done('wiki', 'review', { page })
    }
    // Non-mutating: check a candidate body against the page's active claims
    // before the human commits, so a lost claim is visible before it happens.
    case 'wiki/page/check':
      return { ...(await wiki.claimCheck(text(body, 'id'), String(body.content ?? ''))) }
    case 'wiki/page/save': {
      const page = await wiki.saveHumanPage({
        idOrSlug: text(body, 'id'),
        ...(body.content !== undefined ? { content: String(body.content) } : {}),
        ...(optional(body, 'title') ? { title: optional(body, 'title') as string } : {}),
        ...(body.summary !== undefined ? { summary: String(body.summary) } : {}),
        ...(optional(body, 'status') ? { status: choice(body, 'status', PAGE_STATUSES) } : {}),
        ...(optional(body, 'feedback') ? { feedback: optional(body, 'feedback') as string } : {}),
      })
      return done('wiki', 'save', { page })
    }
    case 'wiki/page/create': {
      const page = await wiki.createPage({
        title: text(body, 'title'),
        ...(optional(body, 'summary') ? { summary: optional(body, 'summary') as string } : {}),
        ...(body.content !== undefined ? { content: String(body.content) } : {}),
      })
      return done('wiki', 'create', { page })
    }
    case 'wiki/page/delete':
      return done('wiki', 'delete', await wiki.deletePage(text(body, 'id')))
    case 'wiki/suggestion/resolve': {
      const result = await wiki.resolveSuggestion({
        id: text(body, 'id'),
        decision: choice(body, 'decision', SUGGESTION_DECISIONS),
        ...(optional(body, 'feedback') ? { feedback: optional(body, 'feedback') as string } : {}),
      })
      return done('wiki', 'suggestion', result)
    }
    case 'wiki/source/add':
      return done('wiki', 'source', await wiki.importSource({
        content: text(body, 'content'),
        ...(optional(body, 'title') ? { title: optional(body, 'title') as string } : {}),
        ...(optional(body, 'uri') ? { uri: optional(body, 'uri') as string } : {}),
      }))
    case 'wiki/trash/restore':
      return done('wiki', 'restore', await wiki.restoreTrash(text(body, 'id')))
    case 'wiki/trash/purge':
      return done('wiki', 'purge', await wiki.purgeTrash(optional(body, 'id')))

    // ---- knowledge --------------------------------------------------------
    case 'kb/reparse':
      return done('knowledge', 'reparse', await knowledge.reparse(text(body, 'id')))
    case 'kb/remove':
      return done('knowledge', 'remove', knowledge.remove(text(body, 'id')))

    // ---- memory -----------------------------------------------------------
    case 'memory/note/add':
      return done('memory', 'note-add', memory.noteAdd({
        body: text(body, 'body'),
        sourceRef: text(body, 'sourceRef'),
        ...(optional(body, 'sourceKind') ? { sourceKind: optional(body, 'sourceKind') as string } : {}),
        ...(optional(body, 'kind') ? { kind: choice(body, 'kind', NOTE_KINDS) } : {}),
      }))
    case 'memory/note/status':
      return done('memory', 'note-status', memory.noteSetStatus(text(body, 'id'), choice(body, 'status', NOTE_STATUSES)))
    case 'memory/note/rewrite':
      return done('memory', 'note-rewrite', memory.noteRewrite({
        id: text(body, 'id'),
        body: text(body, 'body'),
        ...(optional(body, 'source') ? { source: optional(body, 'source') as string } : {}),
      }))
    case 'memory/note/decay':
      return done('memory', 'note-decay', memory.noteDecay(text(body, 'id')))
    case 'memory/note/remove':
      return done('memory', 'note-remove', memory.noteRemove(text(body, 'id')))
    case 'memory/note/promote':
      return done('memory', 'note-promote', memory.promoteNote({
        id: text(body, 'id'),
        ...(optional(body, 'layer') ? { layer: choice(body, 'layer', ['L2', 'L3', 'L4'] as const) } : {}),
      }))
    case 'memory/entry/forget': {
      const id = text(body, 'id')
      const mode = choice(body, 'mode', FORGET_MODES)
      if (mode === 'invalidate') return done('memory', 'entry-invalidate', memory.entryInvalidate(id, optional(body, 'supersededBy') ?? ''))
      if (mode === 'archive') return done('memory', 'entry-archive', memory.entryArchive(id))
      if (mode === 'restore') return done('memory', 'entry-restore', memory.entryRestore(id))
      return done('memory', 'entry-demote', memory.entryDemote(id))
    }
    case 'memory/suggestion/resolve':
      return done('memory', 'suggestion', memory.suggestionResolve({
        id: text(body, 'id'),
        accept: flag(body, 'accept', false),
        ...(optional(body, 'feedback') ? { feedback: optional(body, 'feedback') as string } : {}),
      }))
    case 'memory/maintain':
      return done('memory', 'maintain', memory.maintain({ dryRun: flag(body, 'dryRun', false) }))

    // ---- persona ----------------------------------------------------------
    case 'persona/resolve':
      return done('persona', 'resolve', persona.resolve({
        id: text(body, 'id'),
        accept: flag(body, 'accept', false),
        ...(flag(body, 'sensitive', false) ? { sensitive: true } : {}),
      }))
    case 'persona/keep':
      return done('persona', 'keep', persona.keepFact(text(body, 'id')))
    case 'persona/drop':
      return done('persona', 'drop', persona.dropFact(text(body, 'id')))
    case 'persona/merge/apply':
      return done('persona', 'merge', persona.applyMergeValue({
        keepId: text(body, 'keepId'),
        dropId: text(body, 'dropId'),
      }))
    case 'persona/manual':
      return done('persona', 'manual', persona.addManual({
        personId: text(body, 'personId'),
        field: text(body, 'field'),
        value: text(body, 'value'),
        ...(optional(body, 'quote') ? { quote: optional(body, 'quote') as string } : {}),
      }))
    case 'persona/one-liner':
      return done('persona', 'one-liner', persona.setOneLiner(text(body, 'personId'), String(body.text ?? '')))

    default:
      throw new HttpError(404, `not found: ${path}`)
  }
}

/** Build the request handler registered under `/cockpit-api`. */
export function createRouter(options: RouterOptions): (req: IncomingMessage, res: ServerResponse) => Promise<void> {
  return async (req, res) => {
    const url = new URL(req.url || '/', 'http://localhost')
    // The web-server prefix route hands us the URL as the browser sent it, so
    // the mount prefix is still attached; a carrier that strips it also works.
    const path = url.pathname.replace(/^\/cockpit-api\/?/, '').replace(/^\/+/, '').replace(/\/+$/, '')
    const method = (req.method || 'GET').toUpperCase()
    try {
      if (method === 'GET' && path === 'events') {
        options.events.attach(res)
        return
      }
      if (method === 'GET') {
        send(res, await get(path, url, options))
        return
      }
      if (method === 'POST') {
        send(res, await post(path, req, options))
        return
      }
      if (method === 'HEAD') {
        send(res, undefined, 200)
        return
      }
      throw new HttpError(405, `method ${method} is not allowed`)
    } catch (error) {
      fail(res, error)
    }
  }
}
