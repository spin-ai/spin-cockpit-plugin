import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { MemoryStore } from '../src/store.js'

async function withStore(run: (store: MemoryStore) => Promise<void>): Promise<void> {
  const dir = await mkdtemp(join(tmpdir(), 'cockpit-memory-'))
  const store = new MemoryStore(dir)
  try {
    await run(store)
  } finally {
    store.close()
    await rm(dir, { recursive: true, force: true })
  }
}

test('observations require a source and de-duplicate by normalized body', async () => {
  await withStore(async (store) => {
    assert.throws(() => store.noteAdd({ body: 'use pnpm', sourceRef: '' }), /sourceKind \+ sourceRef/)
    const first = store.noteAdd({ body: 'Use pnpm, not npm.', sourceRef: 'msg:1', kind: 'preference' })
    assert.equal(first.deduped, false)
    const second = store.noteAdd({ body: 'use pnpm not npm', sourceRef: 'msg:2', kind: 'preference' })
    assert.equal(second.deduped, true)
    assert.equal(second.id, first.id)
    assert.ok(second.confidence > first.confidence)
    assert.equal(store.noteList().length, 1)
  })
})

test('verified observations are injected; low-confidence new ones are not', async () => {
  await withStore(async (store) => {
    const guess = store.noteAdd({ body: 'maybe the API is slow', sourceRef: 'msg:1', kind: 'guess', confidence: 0.2 })
    store.noteAdd({ body: 'Always run typecheck before commit', sourceRef: 'msg:2', kind: 'rule' }).id
    const verified = store.noteAdd({ body: 'Deploy from main only', sourceRef: 'msg:3', kind: 'rule' })
    store.noteSetStatus(verified.id, 'verified')

    const context = store.inject({ maxChars: 8000 })
    assert.match(context.markdown, /Deploy from main only/)
    assert.doesNotMatch(context.markdown, /maybe the API is slow/)
    assert.equal(context.items.some((item) => item.id === guess.id), false)
  })
})

test('invalidate keeps provenance and excludes the entry from injection; as-of still sees it', async () => {
  await withStore(async (store) => {
    const entry = store.entryUpsert({ layer: 'L4', title: 'Use SQLite FTS', body: 'local index', sources: ['page:1'] })
    const at = Date.now()
    await new Promise((resolve) => setTimeout(resolve, 5))
    store.entryInvalidate(entry.id)

    assert.doesNotMatch(store.inject({ maxChars: 8000 }).markdown, /Use SQLite FTS/)
    assert.equal(store.entryList({ includeInvalidated: true }).length, 1)
    const historical = store.entryAsOf({ at })
    assert.equal(historical.length, 1)
    assert.equal(historical[0]?.id, entry.id)
  })
})

test('promote a verified observation and restore/evict entries', async () => {
  await withStore(async (store) => {
    const note = store.noteAdd({ body: 'Never store secrets in wiki pages', sourceRef: 'msg:9', kind: 'rule' })
    store.noteSetStatus(note.id, 'verified')
    const promoted = store.promoteNote({ id: note.id })
    assert.equal(promoted.note.status, 'verified')
    assert.equal(promoted.entry.layer, 'L4')

    store.entryArchive(promoted.entry.id)
    assert.equal(store.entryList().length, 0)
    store.entryRestore(promoted.entry.id)
    assert.equal(store.entryList().length, 1)
  })
})

test('maintenance finds duplicate observations and accepting merge marks the duplicate stale', async () => {
  await withStore(async (store) => {
    const a = store.noteAdd({ body: 'Use pnpm for workspace commands', sourceRef: 'msg:1', kind: 'preference' })
    const c = store.noteAdd({ body: 'Use pnpm for all workspace commands', sourceRef: 'msg:3', kind: 'preference' })
    const result = store.maintain({})
    const merge = result.created.find((item) => item.action === 'merge')
    assert.ok(merge, 'expected a merge suggestion')
    const accepted = store.suggestionResolve({ id: merge.id, accept: true })
    assert.match(accepted.applied, /marked stale/)
    const notes = store.noteList()
    assert.equal(notes.filter((note) => note.status === 'stale').length, 1)
    assert.equal(notes.filter((note) => note.status === 'new').length, 1)
    assert.ok(notes.some((note) => note.id === a.id || note.id === c.id))
  })
})

test('injection ledger and citation attribution update hit counts', async () => {
  await withStore(async (store) => {
    const entry = store.entryUpsert({ layer: 'L4', title: 'Run typecheck', body: 'before commit', sources: ['page:1'] })
    const context = store.inject({ maxChars: 8000, runId: 'run-1' })
    assert.ok(context.logId)
    const cited = store.markCited({ logId: context.logId, text: 'I will run typecheck before commit.' })
    assert.deepEqual(cited.ids, [entry.id])
    const stats = store.injectionStats()
    assert.equal(stats.runs, 1)
    assert.equal(stats.cited, 1)
    assert.equal(store.entryList()[0]?.hitCount, 1)
  })
})

test('overview and export include memory content', async () => {
  await withStore(async (store) => {
    store.entryUpsert({ layer: 'L4', title: 'Memory rule', body: 'keep it small' })
    const overview = store.overview()
    assert.equal(overview.byLayer && (overview.byLayer as Record<string, number>).L4, 1)
    assert.match(store.exportMarkdown(), /Memory rule/)
  })
})
