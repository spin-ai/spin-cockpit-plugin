/**
 * `spin-cockpit-persona` — reviewed people profiles.
 *
 * Ported from Cockpit Harness `electron/persona/`. Extraction, review, TTL,
 * drift, as-of, injection, and ask are kept. Observable measures, LLM
 * extraction, dataset import, and the UI are deferred (see docs/GAP.md).
 */

import { homedir } from 'node:os'
import { join } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import { defineTool } from '@deepseek-ai/dsh-tools'
import z from '@deepseek-ai/schemastery'
import { expandPath } from 'spin-cockpit-shared'
import { FIELDS, FIELD_GROUPS, PersonaStore } from './store.js'
import type { Observation } from './store.js'

export const name = 'cockpit-persona'
export const inject = ['tools']

export interface Config {
  /** Directory holding persona.db. Empty follows `~/.dsh/cockpit-plugin/persona`. */
  dataDir: string
}

export const Config: z<Config> = z.object({
  dataDir: z.string().default(''),
})

function json(value: unknown): any {
  return JSON.parse(JSON.stringify(value))
}

function pretty(value: unknown, maxChars = 28_000): string {
  return JSON.stringify(value, null, 2).slice(0, maxChars)
}

function resolveDataDir(config: Config): string {
  return config.dataDir ? expandPath(config.dataDir) : join(homedir(), '.dsh', 'cockpit-plugin', 'persona')
}

function renderObservations(observations: Observation[]): string {
  if (observations.length === 0) return 'No observations.'
  return observations.map((observation) => [
    `- [${observation.status}] ${observation.field}: ${observation.value}`,
    `  ${observation.id} · ${observation.person || observation.personId} · confidence ${observation.confidence.toFixed(2)} · evidence ${observation.evidenceCount}`,
    observation.quote ? `  quote: ${observation.quote.slice(0, 160)}` : '',
    observation.sourceRef ? `  source: ${observation.sourceRef}` : '',
  ].filter(Boolean).join('\n')).join('\n')
}

export function apply(ctx: Context, config: Config): void {
  const store = new PersonaStore(resolveDataDir(config))

  ctx.tools.register(defineTool({
    name: 'cockpit_persona_people',
    description: 'List people with confirmed, pending, and review counts plus profile completeness.',
    parameters: {
      includeGroup: { type: 'boolean', description: 'Include people seen only in group chats (default true).' },
    },
    output: {
      schema: { type: 'json' },
      render(_args, value) {
        const people = (value as { people?: Array<Record<string, unknown>> }).people || []
        if (people.length === 0) return [{ type: 'text', text: 'No people yet.' }]
        return [{
          type: 'text',
          text: people.map((person) => `- ${String(person.name)}${person.relation ? ` (${String(person.relation)})` : ''} · ${String(person.id)}\n  confirmed ${String(person.confirmed)} · pending ${String(person.pending)} · review ${String(person.review)} · completeness ${String(person.completeness)}%${person.groupOnly ? ' · group only' : ''}`).join('\n'),
        }]
      },
    },
    async execute(args, exec) {
      exec.signal.throwIfAborted()
      return json({ people: store.peopleList().filter((person) => args.includeGroup !== false || !person.groupOnly) })
    },
  }))

  ctx.tools.register(defineTool({
    name: 'cockpit_persona_card',
    description: 'Read one person card: summary, sections, evidence, network, completeness, and facts that need review.',
    parameters: {
      personId: { type: 'string', required: true, description: 'Person id.' },
      at: { type: 'number', description: 'Optional epoch milliseconds to read the card as of that time.' },
    },
    output: {
      schema: { type: 'json' },
      render: (_args, value) => [{ type: 'text', text: pretty(value) }],
    },
    async execute(args, exec) {
      exec.signal.throwIfAborted()
      return json(store.card(args.personId, args.at !== undefined ? { at: args.at } : {}))
    },
  }))

  ctx.tools.register(defineTool({
    name: 'cockpit_persona_pending',
    description: 'List observations waiting for human confirmation. Extracted facts are always pending.',
    parameters: {
      limit: { type: 'number', description: 'Maximum rows (default 200).' },
    },
    output: {
      schema: { type: 'json' },
      render(_args, value) {
        return [{ type: 'text', text: renderObservations((value as { observations?: Observation[] }).observations || []) }]
      },
    },
    async execute(args, exec) {
      exec.signal.throwIfAborted()
      return json({ observations: store.pending(args.limit) })
    },
  }))

  ctx.tools.register(defineTool({
    name: 'cockpit_persona_resolve',
    description: 'Confirm or reject one observation. Confirmation requires a source or quote; rejecting is recorded so the same fact does not immediately return.',
    parameters: {
      id: { type: 'string', required: true, description: 'Observation id.' },
      accept: { type: 'boolean', required: true, description: 'True to confirm, false to reject.' },
      sensitive: { type: 'boolean', description: 'Mark a confirmed fact as sensitive; sensitive facts never enter cards or injection.' },
    },
    output: {
      schema: { type: 'json' },
      render: (_args, value) => [{ type: 'text', text: pretty(value) }],
    },
    async execute(args, exec) {
      exec.signal.throwIfAborted()
      return json(store.resolve({
        id: args.id,
        accept: args.accept,
        ...(args.sensitive !== undefined ? { sensitive: args.sensitive } : {}),
      }))
    },
  }))

  ctx.tools.register(defineTool({
    name: 'cockpit_persona_observe',
    description: 'Record one candidate fact about a person. Requires a sourceRef and quote. The fact stays pending until a human confirms it.',
    parameters: {
      personId: { type: 'string', description: 'Existing person id.' },
      person: { type: 'string', description: 'Person name; created if missing.' },
      field: { type: 'string', required: true, enum: FIELDS, description: 'Field such as preference, constraint, role, decision, communication, or voice.' },
      value: { type: 'string', required: true, description: 'The observation value.' },
      quote: { type: 'string', required: true, description: 'Verbatim quote backing the fact.' },
      sourceRef: { type: 'string', required: true, description: 'Message id, page id, or URL.' },
      sourceKind: { type: 'string', description: 'transcript | page | model | manual.' },
      confidence: { type: 'number', description: '0–1 confidence.' },
      sensitive: { type: 'boolean', description: 'Do not show or inject this fact.' },
    },
    output: {
      schema: { type: 'json' },
      render: (_args, value) => [{ type: 'text', text: pretty(value) }],
    },
    async execute(args, exec) {
      exec.signal.throwIfAborted()
      const person = args.personId ? { id: args.personId } : store.upsertPerson(String(args.person || ''))
      if (!person) throw new Error('personId or person is required')
      const observation = store.commit({
        personId: person.id,
        person: args.person || '',
        field: args.field,
        value: args.value,
        quote: args.quote,
        sourceKind: args.sourceKind || 'model',
        sourceRef: args.sourceRef,
        status: 'pending',
        ...(args.confidence !== undefined ? { confidence: args.confidence } : {}),
        ...(args.sensitive !== undefined ? { sensitive: args.sensitive } : {}),
      })
      if (!observation) throw new Error('observation was suppressed by a recent rejection')
      return json(observation)
    },
  }))

  ctx.tools.register(defineTool({
    name: 'cockpit_persona_add_manual',
    description: 'Add a fact explicitly provided by the user. It is confirmed immediately because a human stated it, but it still needs a person and field.',
    parameters: {
      personId: { type: 'string', description: 'Existing person id.' },
      person: { type: 'string', description: 'Person name; created if missing.' },
      field: { type: 'string', required: true, enum: FIELDS, description: 'Field name.' },
      value: { type: 'string', required: true, description: 'Fact value.' },
      quote: { type: 'string', description: 'Optional verbatim source.' },
    },
    output: {
      schema: { type: 'json' },
      render: (_args, value) => [{ type: 'text', text: pretty(value) }],
    },
    async execute(args, exec) {
      exec.signal.throwIfAborted()
      const person = args.personId ? { id: args.personId } : store.upsertPerson(String(args.person || ''))
      if (!person) throw new Error('personId or person is required')
      return json(store.addManual({ personId: person.id, field: args.field, value: args.value, ...(args.quote ? { quote: args.quote } : {}) }))
    },
  }))

  ctx.tools.register(defineTool({
    name: 'cockpit_persona_import',
    description: 'Import a chat export (Telegram JSON, Feishu JSON, WeChat text, or CSV). Every extracted fact lands in pending; no source means no confirmation. Duplicate imports are reported.',
    parameters: {
      text: { type: 'string', required: true, description: 'Raw export text or JSON.' },
      format: { type: 'string', description: 'auto | telegram | feishu | wechat | csv.' },
      title: { type: 'string', description: 'Import title.' },
      selfName: { type: 'string', description: 'The user name in the export.' },
      kind: { type: 'string', description: 'Source kind label (default chat).' },
    },
    output: {
      schema: { type: 'json' },
      render: (_args, value) => [{ type: 'text', text: pretty(value) }],
    },
    async execute(args, exec) {
      exec.signal.throwIfAborted()
      return json(store.importChat({
        text: args.text,
        ...(args.format ? { format: args.format } : {}),
        ...(args.title ? { title: args.title } : {}),
        ...(args.selfName ? { selfName: args.selfName } : {}),
        ...(args.kind ? { kind: args.kind } : {}),
      }))
    },
  }))

  ctx.tools.register(defineTool({
    name: 'cockpit_persona_review',
    description: 'List confirmed facts whose TTL expired or that were archived. They stay in the database but are not treated as current.',
    parameters: {
      personId: { type: 'string', description: 'Only this person.' },
      limit: { type: 'number', description: 'Maximum rows (default 50).' },
    },
    output: {
      schema: { type: 'json' },
      render(_args, value) {
        return [{ type: 'text', text: renderObservations((value as { observations?: Observation[] }).observations || []) }]
      },
    },
    async execute(args, exec) {
      exec.signal.throwIfAborted()
      return json({ observations: store.reviewQueue({ ...(args.personId ? { personId: args.personId } : {}), limit: args.limit }) })
    },
  }))

  ctx.tools.register(defineTool({
    name: 'cockpit_persona_review_resolve',
    description: 'Renew or retire one fact in the review queue. Renewal updates its expiry; retirement sets valid_to instead of deleting history.',
    parameters: {
      id: { type: 'string', required: true, description: 'Observation id.' },
      keep: { type: 'boolean', required: true, description: 'True to renew, false to retire.' },
    },
    output: {
      schema: { type: 'json' },
      render: (_args, value) => [{ type: 'text', text: pretty(value) }],
    },
    async execute(args, exec) {
      exec.signal.throwIfAborted()
      return json(args.keep ? store.keepFact(args.id) : store.dropFact(args.id))
    },
  }))

  ctx.tools.register(defineTool({
    name: 'cockpit_persona_merge_suggestions',
    description: 'Find similar confirmed values in the same field. Similarity is only a suggestion; values are never merged automatically.',
    parameters: {
      personId: { type: 'string', description: 'Only this person.' },
      threshold: { type: 'number', description: 'Bigram Jaccard threshold (default 0.6).' },
      limit: { type: 'number', description: 'Maximum suggestions (default 30).' },
    },
    output: {
      schema: { type: 'json' },
      render: (_args, value) => [{ type: 'text', text: pretty(value) }],
    },
    async execute(args, exec) {
      exec.signal.throwIfAborted()
      return json({ suggestions: store.mergeSuggestions({
        ...(args.personId ? { personId: args.personId } : {}),
        ...(args.threshold !== undefined ? { threshold: args.threshold } : {}),
        ...(args.limit !== undefined ? { limit: args.limit } : {}),
      }) })
    },
  }))

  ctx.tools.register(defineTool({
    name: 'cockpit_persona_merge_apply',
    description: 'Merge one observation into another of the same field. The dropped value is marked merged and its evidence count moves to the kept value. Only do this after the user confirms the two values mean the same thing.',
    parameters: {
      keepId: { type: 'string', required: true, description: 'Observation to keep.' },
      dropId: { type: 'string', required: true, description: 'Observation to merge into the kept one.' },
    },
    output: {
      schema: { type: 'json' },
      render: (_args, value) => [{ type: 'text', text: pretty(value) }],
    },
    async execute(args, exec) {
      exec.signal.throwIfAborted()
      return json(store.applyMergeValue({ keepId: args.keepId, dropId: args.dropId }))
    },
  }))

  ctx.tools.register(defineTool({
    name: 'cockpit_persona_conflicts',
    description: 'Detect single-valued fields where two values are simultaneously valid. Normal time-ordered replacements are drift, not conflicts.',
    parameters: {},
    output: {
      schema: { type: 'json' },
      render: (_args, value) => [{ type: 'text', text: pretty(value) }],
    },
    async execute(_args, exec) {
      exec.signal.throwIfAborted()
      return json({ flagged: store.detectConflicts() })
    },
  }))

  ctx.tools.register(defineTool({
    name: 'cockpit_persona_as_of',
    description: 'Read what was true (event mode) or what the system knew (known mode) at a timestamp.',
    parameters: {
      personId: { type: 'string', description: 'Only this person.' },
      at: { type: 'number', required: true, description: 'Epoch milliseconds.' },
      mode: { type: 'string', enum: ['event', 'known'], description: 'event = what was true then; known = what the system knew then. Default event.' },
    },
    output: {
      schema: { type: 'json' },
      render: (_args, value) => [{ type: 'text', text: pretty(value) }],
    },
    async execute(args, exec) {
      exec.signal.throwIfAborted()
      return json(store.asOf({
        ...(args.personId ? { personId: args.personId } : {}),
        at: args.at,
        ...(args.mode ? { mode: args.mode as 'event' | 'known' } : {}),
      }))
    },
  }))

  ctx.tools.register(defineTool({
    name: 'cockpit_persona_timeline',
    description: 'Return the confirmed observation history for one person, optionally one field.',
    parameters: {
      personId: { type: 'string', required: true, description: 'Person id.' },
      field: { type: 'string', enum: FIELDS, description: 'Only this field.' },
    },
    output: {
      schema: { type: 'json' },
      render: (_args, value) => [{ type: 'text', text: renderObservations(((value as { timeline?: Observation[] }).timeline) || []) }],
    },
    async execute(args, exec) {
      exec.signal.throwIfAborted()
      return json({ timeline: store.timeline(args.personId, args.field) })
    },
  }))

  ctx.tools.register(defineTool({
    name: 'cockpit_persona_drift',
    description: 'Show single-valued field changes and unresolved conflicts, newest first. Trends in observable measures are not included in this version.',
    parameters: {
      personId: { type: 'string', required: true, description: 'Person id.' },
      limit: { type: 'number', description: 'Maximum rows (default 8).' },
    },
    output: {
      schema: { type: 'json' },
      render: (_args, value) => [{ type: 'text', text: pretty(value) }],
    },
    async execute(args, exec) {
      exec.signal.throwIfAborted()
      return json({ drift: store.drift(args.personId, args.limit) })
    },
  }))

  ctx.tools.register(defineTool({
    name: 'cockpit_persona_inject',
    description: 'Build a prompt-ready profile block. With personId it injects that person; with text it only injects people named in the text. Sensitive facts are excluded.',
    parameters: {
      personId: { type: 'string', description: 'Person id to inject.' },
      text: { type: 'string', description: 'Task text; only named people are injected.' },
      query: { type: 'string', description: 'Optional topic used to rank fields.' },
      maxChars: { type: 'number', description: 'Character budget (default 6000 per person).' },
      at: { type: 'number', description: 'Optional epoch milliseconds for an as-of profile.' },
    },
    output: {
      schema: { type: 'json' },
      render: (_args, value) => [{ type: 'text', text: String((value as { markdown?: string }).markdown || '') }],
    },
    async execute(args, exec) {
      exec.signal.throwIfAborted()
      if (args.personId) {
        return json(store.inject({
          personId: args.personId,
          ...(args.query ? { query: args.query } : {}),
          ...(args.maxChars !== undefined ? { maxChars: args.maxChars } : {}),
          ...(args.at !== undefined ? { at: args.at } : {}),
        }))
      }
      if (args.text) {
        return json(store.injectForText({
          text: args.text,
          ...(args.maxChars !== undefined ? { maxChars: args.maxChars } : {}),
        }))
      }
      throw new Error('provide personId or text')
    },
  }))

  ctx.tools.register(defineTool({
    name: 'cockpit_persona_ask',
    description: 'Answer a people question from confirmed, current facts. Returns citations and says unknown when there is no supporting evidence.',
    parameters: {
      question: { type: 'string', required: true, description: 'Question about a person, a decision, or who to ask.' },
    },
    output: {
      schema: { type: 'json' },
      render(_args, value) {
        const result = value as { found?: boolean; answer?: string; citations?: unknown[] }
        return [{ type: 'text', text: `${result.answer || ''}\n\n${result.found ? `${(result.citations || []).length} citation(s)` : 'no supporting facts'}` }]
      },
    },
    async execute(args, exec) {
      exec.signal.throwIfAborted()
      return json(store.ask(args.question))
    },
  }))

  ctx.tools.register(defineTool({
    name: 'cockpit_persona_stats',
    description: 'Show persona counts: people, pending, confirmed, current, stale, merged, relations, imports.',
    parameters: {},
    output: {
      schema: { type: 'json' },
      render: (_args, value) => [{ type: 'text', text: Object.entries(value as Record<string, number>).map(([key, item]) => `${key}: ${item}`).join('\n') }],
    },
    async execute(_args, exec) {
      exec.signal.throwIfAborted()
      return json(store.stats())
    },
  }))

  ctx.tools.register(defineTool({
    name: 'cockpit_persona_merge_people',
    description: 'Merge duplicate person records into one. Observations, relations, and aliases move to the kept person; exact duplicate values are merged automatically, near-duplicates stay for review.',
    parameters: {
      keepId: { type: 'string', required: true, description: 'Person to keep.' },
      aliasIds: { type: 'array', items: { type: 'string' }, required: true, description: 'People to merge into the kept person.' },
    },
    output: {
      schema: { type: 'json' },
      render: (_args, value) => [{ type: 'text', text: pretty(value) }],
    },
    async execute(args, exec) {
      exec.signal.throwIfAborted()
      return json(store.mergePeople({ keepId: args.keepId, aliasIds: args.aliasIds }))
    },
  }))

  ctx.tools.register(defineTool({
    name: 'cockpit_persona_remove',
    description: 'Delete one person and all their observations and relations. Use only after explicit user confirmation.',
    parameters: {
      personId: { type: 'string', required: true, description: 'Person id.' },
    },
    output: {
      schema: { type: 'json' },
      render: (_args, value) => [{ type: 'text', text: pretty(value) }],
    },
    async execute(args, exec) {
      exec.signal.throwIfAborted()
      return json(store.removePerson(args.personId))
    },
  }))

  ctx.tools.register(defineTool({
    name: 'cockpit_persona_one_liner',
    description: 'Set or clear the one-sentence summary of a person. The card marks it stale when newer facts arrive.',
    parameters: {
      personId: { type: 'string', required: true, description: 'Person id.' },
      text: { type: 'string', required: true, description: 'Summary text; empty string clears it.' },
    },
    output: {
      schema: { type: 'json' },
      render: (_args, value) => [{ type: 'text', text: pretty(value) }],
    },
    async execute(args, exec) {
      exec.signal.throwIfAborted()
      return json(store.setOneLiner(args.personId, args.text))
    },
  }))

  ctx.tools.register(defineTool({
    name: 'cockpit_persona_export',
    description: 'Export all people and their current cards as Markdown.',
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
  ctx.logger.info(`[cockpit-persona] db ${store.file}`)
}
