/**
 * Scene persistence invariants: a scene is a view over live agents, so the
 * store only ever holds ids, roles and seats — and refuses two agents in one
 * chair, an unknown template, or a seat the room does not have.
 */

import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { DEFAULT_PREFS, SEATS, SceneStore, normalizeCast, normalizePrefs } from '../src/scenes.js'

async function bench() {
  const dir = await mkdtemp(join(tmpdir(), 'cockpit-scene-'))
  const store = new SceneStore(dir)
  return { dir, store, async close() { await rm(dir, { recursive: true, force: true }) } }
}

test('create defaults to the office template and the calm preset', async () => {
  const b = await bench()
  try {
    const scene = await b.store.create({ name: '  研发小队 ' })
    assert.equal(scene.name, '研发小队')
    assert.equal(scene.template, 'office')
    assert.deepEqual(scene.config.prefs, DEFAULT_PREFS)
    assert.deepEqual(scene.config.cast, [])
    assert.ok(scene.id.length > 0)
  } finally {
    await b.close()
  }
})

test('create rejects a missing name and an unknown template', async () => {
  const b = await bench()
  try {
    await assert.rejects(() => b.store.create({ name: '   ' }), /name is required/)
    await assert.rejects(() => b.store.create({ name: 'x', template: 'spaceship' }), /template must be one of/)
  } finally {
    await b.close()
  }
})

test('one seat holds one agent, and the room bounds the seat', async () => {
  const b = await bench()
  try {
    const scene = await b.store.create({ name: 'war room', template: 'warroom' })
    await b.store.update(scene.id, { cast: [{ agentId: 'a', role: 'lead', seat: 0, displayName: 'A' }] })
    await assert.rejects(
      () => b.store.update(scene.id, { cast: [{ agentId: 'a', role: 'lead', seat: 0, displayName: 'A' }, { agentId: 'b', role: 'worker', seat: 0, displayName: 'B' }] }),
      /seat 0 is taken/,
    )
    await assert.rejects(
      () => b.store.update(scene.id, { cast: [{ agentId: 'a', role: 'lead', seat: SEATS.warroom, displayName: 'A' }] }),
      /below 8/,
    )
    await assert.rejects(
      () => b.store.update(scene.id, { cast: [{ agentId: 'a', role: 'boss', seat: 1, displayName: 'A' }] }),
      /cast\.role must be one of/,
    )
  } finally {
    await b.close()
  }
})

test('shrinking the room re-validates the seats it already held', async () => {
  const b = await bench()
  try {
    const scene = await b.store.create({ name: 'carrier', template: 'carrier' })
    await b.store.update(scene.id, { cast: [{ agentId: 'a', role: 'worker', seat: 11, displayName: 'A' }] })
    await assert.rejects(() => b.store.update(scene.id, { template: 'warroom' }), /below 8/)
    const kept = await b.store.update(scene.id, { template: 'warroom', cast: [{ agentId: 'a', role: 'worker', seat: 7, displayName: 'A' }] })
    assert.equal(kept.template, 'warroom')
    assert.equal(kept.config.cast[0]?.seat, 7)
  } finally {
    await b.close()
  }
})

test('prefs merge over the current values and reject unknown members', async () => {
  const b = await bench()
  try {
    const scene = await b.store.create({ name: 'lights' })
    const next = await b.store.update(scene.id, { prefs: { light: 'dusk', motion: 'full' } })
    assert.equal(next.config.prefs.light, 'dusk')
    assert.equal(next.config.prefs.motion, 'full')
    assert.equal(next.config.prefs.reviewGate, true, 'unspecified members keep their value')
    await assert.rejects(() => b.store.update(scene.id, { prefs: { light: 'noon' } }), /prefs\.light must be one of/)
    await assert.rejects(() => b.store.update(scene.id, { prefs: { motion: 'wild' } }), /prefs\.motion must be one of/)
  } finally {
    await b.close()
  }
})

test('duplicate copies the cast, remove drops one scene, export renders the cast', async () => {
  const b = await bench()
  try {
    const scene = await b.store.create({ name: 'office' })
    await b.store.update(scene.id, { cast: [{ agentId: 'a', role: 'reviewer', seat: 2, displayName: '审阅者' }] })
    const copy = await b.store.duplicate(scene.id)
    assert.notEqual(copy.id, scene.id)
    assert.equal(copy.config.cast[0]?.role, 'reviewer')
    assert.match(copy.name, /副本$/)

    const exported = await b.store.export(scene.id)
    assert.match(exported.markdown, /审阅者 · reviewer · 座位 2/)

    await b.store.remove(copy.id)
    assert.deepEqual((await b.store.list()).map((entry) => entry.id), [scene.id])
    await assert.rejects(() => b.store.remove(copy.id), /scene not found/)
  } finally {
    await b.close()
  }
})

test('scenes persist atomically under the configured directory only', async () => {
  const b = await bench()
  try {
    const scene = await b.store.create({ name: 'persisted' })
    const file = join(b.dir, 'scenes.json')
    const raw = JSON.parse(await readFile(file, 'utf8')) as { version: number; scenes: Array<{ id: string }> }
    assert.equal(raw.version, 1)
    assert.ok(raw.scenes.some((entry) => entry.id === scene.id))
    const fresh = new SceneStore(b.dir)
    assert.deepEqual((await fresh.list()).map((entry) => entry.id), [scene.id])
    assert.equal((await stat(file)).isFile(), true)
  } finally {
    await b.close()
  }
})

test('normalization helpers are the single place that validates shapes', () => {
  assert.deepEqual(normalizeCast(undefined, 'office'), [])
  assert.equal(normalizePrefs({}).light, DEFAULT_PREFS.light)
  assert.throws(() => normalizeCast([{ agentId: 'a', seat: null }, { agentId: 'a', seat: null }], 'office'), /twice/)
  assert.throws(() => normalizeCast([{ agentId: 'a', seat: -1 }], 'office'), /non-negative integer/)
  assert.throws(() => normalizeCast('nope', 'office'), /must be an array/)
})
