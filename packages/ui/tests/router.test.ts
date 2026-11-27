/**
 * Route-table behaviour against real stores in a temporary data directory.
 *
 * These tests are about the boundary, not the storage: a browser review really
 * moves a page to `reviewed`, a lost claim is reported before the save, and a
 * fact without a source cannot be confirmed from the UI either.
 */

import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { KnowledgeStore } from 'spin-cockpit-knowledge/store'
import { MemoryStore } from 'spin-cockpit-memory/store'
import { PersonaStore } from 'spin-cockpit-persona/store'
import { WikiStore } from 'spin-cockpit-wiki/store'
import { EventHub } from '../src/events.js'
import { createRouter } from '../src/router.js'

interface Answer {
  status: number
  body: any
}

async function harness() {
  const dir = await mkdtemp(join(tmpdir(), 'cockpit-ui-'))
  const wiki = new WikiStore(join(dir, 'wiki'))
  const knowledge = new KnowledgeStore(join(dir, 'knowledge'))
  const memory = new MemoryStore(join(dir, 'memory'))
  const persona = new PersonaStore(join(dir, 'persona'))
  const events = new EventHub(60_000)
  const handle = createRouter({ stores: { wiki, knowledge, memory, persona }, events, maxBodyBytes: 4096 })
  const seen: string[] = []
  const hub = { emit: (kind: string, action: string) => { seen.push(`${kind}:${action}`) } }
  const handleSilent = createRouter({ stores: { wiki, knowledge, memory, persona }, events: hub as unknown as EventHub, maxBodyBytes: 4096 })
  const call = async (method: string, path: string, body?: unknown): Promise<Answer> => {
    const payload = body === undefined ? '' : JSON.stringify(body)
    const req = {
      method,
      url: path,
      headers: body === undefined ? {} : { 'content-type': 'application/json', 'content-length': String(Buffer.byteLength(payload)) },
      async *[Symbol.asyncIterator]() {
        if (payload) yield Buffer.from(payload)
      },
    } as unknown as IncomingMessage
    let status = 0
    let text = ''
    const res = {
      writeHead: (value: number) => { status = value; return res },
      end: (chunk?: string) => { text = String(chunk ?? '') },
      on: () => res,
      write: () => true,
    } as unknown as ServerResponse
    await handleSilent(req, res)
    let parsed: unknown = null
    try { parsed = text ? JSON.parse(text) : null } catch { parsed = text }
    return { status, body: parsed }
  }
  return {
    dir,
    wiki,
    memory,
    persona,
    call,
    events,
    handle,
    seen,
    async close() {
      events.close()
      knowledge.close()
      memory.close()
      persona.close()
      await rm(dir, { recursive: true, force: true })
    },
  }
}

test('overview counts what the stores hold', async () => {
  const h = await harness()
  try {
    await h.wiki.createPage({ title: 'Roadmap', content: '## 要点\n\n- 先做评审\n' })
    const answer = await h.call('GET', 'overview')
    assert.equal(answer.status, 200)
    assert.equal(answer.body.wiki.pages, 1)
    assert.equal(answer.body.knowledge.documents, 0)
  } finally {
    await h.close()
  }
})

test('a human review is the only path to reviewed', async () => {
  const h = await harness()
  try {
    const created = await h.wiki.createPage({ title: 'Roadmap', content: '## 要点\n\n- 先做评审\n' })
    const before = await h.call('GET', `wiki/page?id=${created.id}`)
    assert.equal(before.body.page.status, 'draft')

    const accepted = await h.call('POST', 'wiki/review', { id: created.id, decision: 'accept', feedback: 'ok' })
    assert.equal(accepted.status, 200)
    assert.equal(accepted.body.page.status, 'reviewed')
    assert.deepEqual(h.seen, ['wiki:review'])

    const stale = await h.call('POST', 'wiki/review', { id: created.id, decision: 'stale' })
    assert.equal(stale.body.page.status, 'stale')
  } finally {
    await h.close()
  }
})

test('the claim check reports a lost human claim before the save', async () => {
  const h = await harness()
  try {
    const created = await h.wiki.createPage({ title: 'Roadmap', content: '## 要点\n\n- 保留这条\n- 以及这条\n' })
    await h.call('POST', 'wiki/review', { id: created.id, decision: 'accept' })

    const kept = await h.call('POST', 'wiki/page/check', { id: created.id, content: '## 要点\n\n- 保留这条\n- 以及这条\n' })
    assert.equal(kept.body.ok, true)

    const lost = await h.call('POST', 'wiki/page/check', { id: created.id, content: '## 要点\n\n- 保留这条\n' })
    assert.equal(lost.body.ok, false)
    assert.deepEqual(lost.body.missing, ['以及这条'])
  } finally {
    await h.close()
  }
})

test('a human save may change status and is recorded as a review', async () => {
  const h = await harness()
  try {
    const created = await h.wiki.createPage({ title: 'Spec', content: '## 要点\n\n- 一句话\n' })
    const saved = await h.call('POST', 'wiki/page/save', { id: created.id, content: '## 要点\n\n- 一句话\n- 新增\n', status: 'reviewed' })
    assert.equal(saved.status, 200)
    assert.equal(saved.body.page.status, 'reviewed')
    const revisions = await h.call('GET', `wiki/revisions?id=${created.id}`)
    assert.ok(revisions.body.revisions.length >= 2)
  } finally {
    await h.close()
  }
})

test('write routes reject unknown vocabularies and missing fields', async () => {
  const h = await harness()
  try {
    const created = await h.wiki.createPage({ title: 'Spec' })
    const unknown = await h.call('POST', 'wiki/review', { id: created.id, decision: 'force' })
    assert.equal(unknown.status, 400)
    const missing = await h.call('POST', 'wiki/review', { decision: 'accept' })
    assert.equal(missing.status, 400)
    const badMethod = await h.call('DELETE', `wiki/page?id=${created.id}`)
    assert.equal(badMethod.status, 405)
  } finally {
    await h.close()
  }
})

test('the four kinds of forgetting stay separate', async () => {
  const h = await harness()
  try {
    const entry = h.memory.entryUpsert({ layer: 'L4', title: 'Prefer TS', body: 'typed first' })
    const invalidated = await h.call('POST', 'memory/entry/forget', { id: entry.id, mode: 'invalidate' })
    assert.equal(invalidated.status, 200)
    assert.ok(invalidated.body.validFrom !== undefined)

    const archived = await h.call('POST', 'memory/entry/forget', { id: entry.id, mode: 'archive' })
    assert.equal(archived.body.status, 'archived')
    const restored = await h.call('POST', 'memory/entry/forget', { id: entry.id, mode: 'restore' })
    assert.equal(restored.body.status, 'active')

    const bogus = await h.call('POST', 'memory/entry/forget', { id: entry.id, mode: 'drop' })
    assert.equal(bogus.status, 400)
  } finally {
    await h.close()
  }
})

test('an observation without a source is refused, with the reason', async () => {
  const h = await harness()
  try {
    const person = h.persona.upsertPerson('Ada')
    assert.ok(person)
    const bare = h.persona.commit({ personId: person.id, field: 'role', value: 'engineer', sourceKind: 'chat' })
    assert.ok(bare)
    const refused = await h.call('POST', 'persona/resolve', { id: bare.id, accept: true })
    assert.equal(refused.status, 400)
    assert.match(String(refused.body.error), /source/)

    const quoted = h.persona.commit({ personId: person.id, field: 'role', value: 'staff engineer', sourceKind: 'chat', sourceRef: 'chat/7', quote: 'I am a staff engineer' })
    assert.ok(quoted)
    const accepted = await h.call('POST', 'persona/resolve', { id: quoted.id, accept: true })
    assert.equal(accepted.status, 200)
    assert.equal(accepted.body.status, 'confirmed')
  } finally {
    await h.close()
  }
})

test('a memory note needs a source reference', async () => {
  const h = await harness()
  try {
    const refused = await h.call('POST', 'memory/note/add', { body: 'prefers tabs', sourceRef: '' })
    assert.equal(refused.status, 400)
    const accepted = await h.call('POST', 'memory/note/add', { body: 'prefers tabs', sourceRef: 'chat/1' })
    assert.equal(accepted.status, 200)
    assert.equal(accepted.body.status, 'new')
  } finally {
    await h.close()
  }
})
