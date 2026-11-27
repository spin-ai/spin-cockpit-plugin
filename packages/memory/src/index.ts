/**
 * `spin-cockpit-memory` — reviewed agent memory.
 *
 * Ported from Cockpit Harness `electron/memory/`. L1 transcript search is left
 * to the host session query; this bundle owns observations, L2–L4 entries,
 * injection budget/ledger, forgetting, and Dream suggestions.
 */

import { homedir } from 'node:os'
import { join } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import { defineTool } from '@deepseek-ai/dsh-tools'
import z from '@deepseek-ai/schemastery'
import { expandPath } from 'spin-cockpit-shared'
import { MemoryStore, NOTE_KINDS, LAYERS } from './store.js'
import type { Entry, Note, NoteKind, NoteStatus, Suggestion } from './store.js'

export const name = 'cockpit-memory'
export const inject = ['tools']

export interface Config {
  /** Directory holding mem.db. Empty follows `~/.dsh/cockpit-plugin/memory`. */
  dataDir: string
}

export const Config: z<Config> = z.object({
  dataDir: z.string().default(''),
})

function json(value: unknown): any {
  return JSON.parse(JSON.stringify(value))
}

function pretty(value: unknown, maxChars = 24_000): string {
  return JSON.stringify(value, null, 2).slice(0, maxChars)
}

function resolveDataDir(config: Config): string {
  return config.dataDir ? expandPath(config.dataDir) : join(homedir(), '.dsh', 'cockpit-plugin', 'memory')
}

function renderNotes(notes: Note[]): string {
  if (notes.length === 0) return 'No observations.'
  return notes.map((note) => {
    const expiry = note.expiresAt ? ` · expires ${new Date(note.expiresAt).toISOString().slice(0, 10)}` : ''
    return `- [${note.status}/${note.kind}] ${note.body}\n  ${note.id} · confidence ${note.confidence.toFixed(2)} · source ${note.sourceRef || '(none)'}${expiry}`
  }).join('\n')
}

function renderEntries(entries: Entry[]): string {
  if (entries.length === 0) return 'No memory entries.'
  return entries.map((entry) => {
    const state = entry.invalidAt ? `invalid ${new Date(entry.invalidAt).toISOString().slice(0, 10)}${entry.supersededBy ? ` → ${entry.supersededBy}` : ''}` : entry.status
    return `- [${entry.layer}${entry.pinned ? ' · pinned' : ''}] ${entry.title} (${entry.id})\n  ${state}${entry.body ? ` · ${entry.body.slice(0, 180)}` : ''}`
  }).join('\n')
}

function renderSuggestions(suggestions: Suggestion[]): string {
  if (suggestions.length === 0) return 'No suggestions.'
  return suggestions.map((suggestion) => `- [${suggestion.action}/${suggestion.status}] ${suggestion.title}\n  ${suggestion.id} · ${suggestion.detail.slice(0, 300)}`).join('\n')
}

export function apply(ctx: Context, config: Config): void {
  const store = new MemoryStore(resolveDataDir(config))

  ctx.tools.register(defineTool({
    name: 'cockpit_memory_overview',
    description: 'Show memory counts by layer, pending observations, pending suggestions, and the database path.',
    parameters: {},
    output: {
      schema: { type: 'json' },
      render: (_args, value) => [{ type: 'text', text: Object.entries(value as Record<string, unknown>).map(([key, item]) => `${key}: ${typeof item === 'object' ? JSON.stringify(item) : String(item)}`).join('\n') }],
    },
    async execute(_args, exec) {
      exec.signal.throwIfAborted()
      return json(store.overview())
    },
  }))

  ctx.tools.register(defineTool({
    name: 'cockpit_memory_context',
    description: 'Build the prompt-ready memory block: active L2–L4 entries plus a small reserved slot for verified and high-confidence observations. Respects the character budget and never includes L1 transcripts.',
    parameters: {
      maxChars: { type: 'number', description: 'Character budget (default 12000, minimum 800).' },
      runId: { type: 'string', description: 'Optional run id: when present, the injection is written to the attribution ledger.' },
    },
    output: {
      schema: { type: 'json' },
      render: (_args, value) => {
        const result = value as { markdown?: string; injected?: number; dropped?: number; budget?: number }
        return [{ type: 'text', text: result.markdown || '(no injectable memory)' }]
      },
    },
    async execute(args, exec) {
      exec.signal.throwIfAborted()
      return json(store.inject({
        ...(args.maxChars !== undefined ? { maxChars: args.maxChars } : {}),
        ...(args.runId ? { runId: args.runId } : {}),
      }))
    },
  }))

  ctx.tools.register(defineTool({
    name: 'cockpit_memory_note_add',
    description: 'Record one unverified observation. Requires a source reference; bodies are capped at 400 characters. Repeating the same sentence raises confidence and refreshes its source instead of adding a second row.',
    parameters: {
      body: { type: 'string', required: true, description: 'One conclusion, not a document.' },
      sourceRef: { type: 'string', required: true, description: 'Message id, run id, page id, or a stable URL.' },
      kind: { type: 'string', enum: [...NOTE_KINDS], description: 'Observation kind (default guess).' },
      confidence: { type: 'number', description: '0–1 confidence (default 0.4 for guesses, 0.6 otherwise).' },
      sourceKind: { type: 'string', description: 'transcript | page | run | manual.' },
      tags: { type: 'array', items: { type: 'string' }, description: 'Optional tags.' },
      noExpiry: { type: 'boolean', description: 'Override the kind default and keep the observation until it is verified or removed.' },
    },
    output: {
      schema: { type: 'json' },
      render: (_args, value) => [{ type: 'text', text: pretty(value) }],
    },
    async execute(args, exec) {
      exec.signal.throwIfAborted()
      const kind = NOTE_KINDS.includes(args.kind as NoteKind) ? args.kind as NoteKind : undefined
      const note = store.noteAdd({
        body: args.body,
        sourceRef: args.sourceRef,
        ...(kind ? { kind } : {}),
        ...(args.confidence !== undefined ? { confidence: args.confidence } : {}),
        ...(args.sourceKind ? { sourceKind: args.sourceKind } : {}),
        ...(args.tags ? { tags: args.tags } : {}),
        ...(args.noExpiry ? { expiresAt: null } : {}),
      })
      return json(note)
    },
  }))

  ctx.tools.register(defineTool({
    name: 'cockpit_memory_note_list',
    description: 'List observations by status and kind. Expired observations remain visible but are not injected.',
    parameters: {
      status: { type: 'string', enum: ['new', 'verified', 'stale', 'rejected'], description: 'Only this status.' },
      kind: { type: 'string', enum: [...NOTE_KINDS], description: 'Only this kind.' },
      limit: { type: 'number', description: 'Maximum rows (default 100).' },
    },
    output: {
      schema: { type: 'json' },
      render(_args, value) {
        return [{ type: 'text', text: renderNotes((value as { notes?: Note[] }).notes || []) }]
      },
    },
    async execute(args, exec) {
      exec.signal.throwIfAborted()
      return json({ notes: store.noteList({ ...(args.status ? { status: args.status as NoteStatus } : {}), ...(args.kind ? { kind: args.kind as NoteKind } : {}), limit: args.limit }) })
    },
  }))

  ctx.tools.register(defineTool({
    name: 'cockpit_memory_note_set',
    description: 'Change an observation status. `verified` means a human confirmed it; verification also disables its expiry. Use `stale` for a claim that no longer holds and `rejected` for one that was wrong.',
    parameters: {
      id: { type: 'string', required: true, description: 'Observation id.' },
      status: { type: 'string', required: true, enum: ['new', 'verified', 'stale', 'rejected'], description: 'New status.' },
    },
    output: {
      schema: { type: 'json' },
      render: (_args, value) => [{ type: 'text', text: pretty(value) }],
    },
    async execute(args, exec) {
      exec.signal.throwIfAborted()
      return json(store.noteSetStatus(args.id, args.status as NoteStatus))
    },
  }))

  ctx.tools.register(defineTool({
    name: 'cockpit_memory_note_rewrite',
    description: 'Rewrite an observation while keeping the previous body in revision history. Use for correcting wording, not for adding new facts.',
    parameters: {
      id: { type: 'string', required: true, description: 'Observation id.' },
      body: { type: 'string', required: true, description: 'New observation body (≤400 characters).' },
    },
    output: {
      schema: { type: 'json' },
      render: (_args, value) => [{ type: 'text', text: pretty(value) }],
    },
    async execute(args, exec) {
      exec.signal.throwIfAborted()
      return json(store.noteRewrite({ id: args.id, body: args.body }))
    },
  }))

  ctx.tools.register(defineTool({
    name: 'cockpit_memory_note_decay',
    description: 'Decay an observation: keep the row and its revision history, but stop injecting it immediately.',
    parameters: {
      id: { type: 'string', required: true, description: 'Observation id.' },
    },
    output: {
      schema: { type: 'json' },
      render: (_args, value) => [{ type: 'text', text: pretty(value) }],
    },
    async execute(args, exec) {
      exec.signal.throwIfAborted()
      return json(store.noteDecay(args.id))
    },
  }))

  ctx.tools.register(defineTool({
    name: 'cockpit_memory_note_remove',
    description: 'Delete an observation permanently. Prefer `stale` / `decay` when provenance still matters.',
    parameters: {
      id: { type: 'string', required: true, description: 'Observation id.' },
    },
    output: {
      schema: { type: 'json' },
      render: (_args, value) => [{ type: 'text', text: pretty(value) }],
    },
    async execute(args, exec) {
      exec.signal.throwIfAborted()
      return json(store.noteRemove(args.id))
    },
  }))

  ctx.tools.register(defineTool({
    name: 'cockpit_memory_entry_upsert',
    description: 'Create or update an L2–L4 memory entry. L4 entries are the injected conclusions; L1 is reserved for raw transcripts and never injected.',
    parameters: {
      title: { type: 'string', required: true, description: 'Short entry title.' },
      id: { type: 'string', description: 'Existing entry id to edit in place.' },
      layer: { type: 'string', enum: [...LAYERS], description: 'L2–L4 (default L4).' },
      body: { type: 'string', description: 'Entry body (capped at 8000 characters).' },
      sources: { type: 'array', items: { type: 'string' }, description: 'Source refs: page ids, message ids, URLs.' },
    },
    output: {
      schema: { type: 'json' },
      render: (_args, value) => [{ type: 'text', text: pretty(value) }],
    },
    async execute(args, exec) {
      exec.signal.throwIfAborted()
      return json(store.entryUpsert(args))
    },
  }))

  ctx.tools.register(defineTool({
    name: 'cockpit_memory_entry_list',
    description: 'List active memory entries, optionally filtered by layer or bigram query, or travel back to a timestamp with `asOf`.',
    parameters: {
      layer: { type: 'string', enum: [...LAYERS], description: 'Only this layer.' },
      query: { type: 'string', description: 'Words to match against title and body.' },
      asOf: { type: 'number', description: 'Epoch milliseconds; return entries valid at that time.' },
      includeInvalidated: { type: 'boolean', description: 'Include invalidated entries.' },
      limit: { type: 'number', description: 'Maximum rows (default 200).' },
    },
    output: {
      schema: { type: 'json' },
      render(_args, value) {
        return [{ type: 'text', text: renderEntries((value as { entries?: Entry[] }).entries || []) }]
      },
    },
    async execute(args, exec) {
      exec.signal.throwIfAborted()
      return json({ entries: store.entryList({
        ...(args.layer ? { layer: args.layer as typeof LAYERS[number] } : {}),
        ...(args.query ? { query: args.query } : {}),
        ...(args.asOf !== undefined ? { asOf: args.asOf } : {}),
        ...(args.includeInvalidated !== undefined ? { includeInvalidated: args.includeInvalidated } : {}),
        ...(args.limit !== undefined ? { limit: args.limit } : {}),
      }) })
    },
  }))

  ctx.tools.register(defineTool({
    name: 'cockpit_memory_entry_forget',
    description: 'Apply one of the explicit forgetting operations to an entry: invalidate (keep provenance, never inject), evict (archive, restorable), restore (undo invalidation/archive), or demote (L4→L3→L2→L1).',
    parameters: {
      id: { type: 'string', required: true, description: 'Entry id.' },
      mode: { type: 'string', required: true, enum: ['invalidate', 'evict', 'restore', 'demote'], description: 'Forgetting operation.' },
      supersededBy: { type: 'string', description: 'New entry id when invalidating.' },
    },
    output: {
      schema: { type: 'json' },
      render: (_args, value) => [{ type: 'text', text: pretty(value) }],
    },
    async execute(args, exec) {
      exec.signal.throwIfAborted()
      if (args.mode === 'invalidate') return json(store.entryInvalidate(args.id, args.supersededBy || ''))
      if (args.mode === 'evict') return json(store.entryArchive(args.id))
      if (args.mode === 'restore') return json(store.entryRestore(args.id))
      return json(store.entryDemote(args.id))
    },
  }))

  ctx.tools.register(defineTool({
    name: 'cockpit_memory_promote',
    description: 'Promote a verified observation to an entry. Rejects rejected, stale, expired, or source-less observations. `supersedes` must be explicit; never guess which old entry it replaces.',
    parameters: {
      id: { type: 'string', required: true, description: 'Observation id.' },
      layer: { type: 'string', enum: [...LAYERS], description: 'Target layer (default L4).' },
      supersedes: { type: 'array', items: { type: 'string' }, description: 'Entry ids this promotion invalidates.' },
    },
    output: {
      schema: { type: 'json' },
      render: (_args, value) => [{ type: 'text', text: pretty(value) }],
    },
    async execute(args, exec) {
      exec.signal.throwIfAborted()
      return json(store.promoteNote({
        id: args.id,
        ...(args.layer ? { layer: args.layer as typeof LAYERS[number] } : {}),
        ...(args.supersedes ? { supersedes: args.supersedes } : {}),
      }))
    },
  }))

  ctx.tools.register(defineTool({
    name: 'cockpit_memory_maintain',
    description: 'Run deterministic memory maintenance (Dream): find duplicate observations, verified observations not yet promoted, observations supporting invalidated conclusions, and an oversized L3. Creates pending suggestions only; nothing is applied until a human accepts.',
    parameters: {
      dryRun: { type: 'boolean', description: 'Report candidates without writing suggestions.' },
    },
    output: {
      schema: { type: 'json' },
      render(_args, value) {
        const result = value as { created?: Suggestion[]; dryRun?: boolean }
        return [{ type: 'text', text: `${result.dryRun ? 'Dry run' : 'Created'}: ${(result.created || []).length} suggestion(s)\n\n${renderSuggestions(result.created || [])}` }]
      },
    },
    async execute(args, exec) {
      exec.signal.throwIfAborted()
      return json(store.maintain({ dryRun: Boolean(args.dryRun) }))
    },
  }))

  ctx.tools.register(defineTool({
    name: 'cockpit_memory_suggestions',
    description: 'List maintenance suggestions by status.',
    parameters: {
      status: { type: 'string', enum: ['pending', 'accepted', 'rejected'], description: 'Suggestion status (default pending).' },
      limit: { type: 'number', description: 'Maximum rows (default 100).' },
    },
    output: {
      schema: { type: 'json' },
      render(_args, value) {
        return [{ type: 'text', text: renderSuggestions((value as { suggestions?: Suggestion[] }).suggestions || []) }]
      },
    },
    async execute(args, exec) {
      exec.signal.throwIfAborted()
      return json({ suggestions: store.suggestionList({ ...(args.status ? { status: args.status as Suggestion['status'] } : {}), limit: args.limit }) })
    },
  }))

  ctx.tools.register(defineTool({
    name: 'cockpit_memory_suggestion_resolve',
    description: 'Accept or reject a maintenance suggestion. The agent must ask the user explicitly; accepting merge/correct marks the redundant observation stale, accepting promote creates the entry, and accepting rewrite applies the proposed body.',
    parameters: {
      id: { type: 'string', required: true, description: 'Suggestion id.' },
      accept: { type: 'boolean', required: true, description: 'True to accept, false to reject.' },
    },
    output: {
      schema: { type: 'json' },
      render: (_args, value) => [{ type: 'text', text: pretty(value) }],
    },
    async execute(args, exec) {
      exec.signal.throwIfAborted()
      return json(store.suggestionResolve({ id: args.id, accept: args.accept }))
    },
  }))

  ctx.tools.register(defineTool({
    name: 'cockpit_memory_mark_cited',
    description: 'After a run, report which injected memory items the answer actually used. Updates hit counts and the injection ledger; this is a rough text-overlap signal, not a model judgment.',
    parameters: {
      logId: { type: 'string', required: true, description: 'logId returned by cockpit_memory_context.' },
      text: { type: 'string', required: true, description: 'Final answer or tool output text from the run.' },
    },
    output: {
      schema: { type: 'json' },
      render: (_args, value) => [{ type: 'text', text: pretty(value) }],
    },
    async execute(args, exec) {
      exec.signal.throwIfAborted()
      return json(store.markCited({ logId: args.logId, text: args.text }))
    },
  }))

  ctx.tools.register(defineTool({
    name: 'cockpit_memory_export',
    description: 'Export active entries, verified observations, and invalidated entries as Markdown for backup or migration.',
    parameters: {},
    output: {
      schema: { type: 'string' },
      render: (_args, value) => [{ type: 'text', text: value }],
    },
    async execute(_args, exec) {
      exec.signal.throwIfAborted()
      return store.exportMarkdown()
    },
  }))

  ctx.effect(() => () => store.close())
  ctx.logger.info(`[cockpit-memory] db ${store.file}`)
}
