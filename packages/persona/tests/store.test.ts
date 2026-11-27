import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { parseChatAuto } from '../src/chat-import.js'
import { PersonaStore } from '../src/store.js'

async function withStore(run: (store: PersonaStore) => Promise<void>): Promise<void> {
  const dir = await mkdtemp(join(tmpdir(), 'cockpit-persona-'))
  const store = new PersonaStore(dir)
  try {
    await run(store)
  } finally {
    store.close()
    await rm(dir, { recursive: true, force: true })
  }
}

test('chat import recognizes WeChat, Telegram, and Feishu exports', () => {
  const wechat = parseChatAuto('张三 2024-01-02 12:34:56\n我喜欢喝咖啡\n李四: 我支持这个方案')
  assert.equal(wechat.format, 'wechat')
  assert.equal(wechat.messages[0]?.speaker, '张三')
  assert.match(wechat.messages[0]?.text || '', /咖啡/)

  const telegram = parseChatAuto(JSON.stringify({
    type: 'private_supergroup',
    messages: [{ type: 'message', from: '张三', text: '我喜欢喝咖啡', date_unixtime: 1700000000 }],
  }))
  assert.equal(telegram.format, 'telegram')
  assert.equal(telegram.chatType, 'group')
  assert.equal(telegram.messages.length, 1)

  const feishu = parseChatAuto(JSON.stringify({
    chat_type: 'p2p',
    messages: [{ sender: { name: '李四' }, body: { content: '{"text":"下周给排期"}' } }],
  }))
  assert.equal(feishu.format, 'feishu')
  assert.equal(feishu.messages[0]?.text, '下周给排期')
})

test('imported facts stay pending and duplicate imports are reported', async () => {
  await withStore(async (store) => {
    const text = '张三 2024-01-02 12:34:56\n我喜欢喝咖啡\n我下周给排期'
    const first = store.importChat({ text, selfName: '我', title: 'test' })
    assert.equal(first.deduped, false)
    assert.ok(Number(first.added) > 0)
    assert.ok(store.pending().length > 0)
    assert.equal(store.peopleList().length, 2)

    const second = store.importChat({ text, selfName: '我', title: 'test' })
    assert.equal(second.deduped, true)
  })
})

test('confirming a source-backed fact makes it current; no source cannot be confirmed', async () => {
  await withStore(async (store) => {
    const person = store.upsertPerson('张三')
    assert.ok(person)
    const observation = store.commit({ personId: person.id, person: '张三', field: 'role', value: '技术负责人', quote: '我是技术负责人', sourceRef: 'msg:1' })
    assert.ok(observation)
    assert.equal(observation.status, 'pending')

    const unsourced = store.commit({ personId: person.id, person: '张三', field: 'role', value: '产品负责人' })
    assert.ok(unsourced)
    assert.throws(() => store.resolve({ id: unsourced.id, accept: true }), /without a source/)

    store.resolve({ id: observation.id, accept: true })
    const card = store.card(person.id)
    assert.equal(card.counts.confirmed, 1)
  })
})

test('single-valued fields keep history with valid_to and as-of sees the old value', async () => {
  await withStore(async (store) => {
    const person = store.upsertPerson('张三')
    assert.ok(person)
    const oldAt = Date.now() - 10_000
    const old = store.commit({ personId: person.id, field: 'role', value: '技术负责人', quote: '我是技术负责人', sourceRef: 'm1', status: 'confirmed', at: oldAt })
    assert.ok(old)
    await new Promise((resolve) => setTimeout(resolve, 5))
    const next = store.commit({ personId: person.id, field: 'role', value: '产品负责人', quote: '现在做产品', sourceRef: 'm2', status: 'confirmed' })
    assert.ok(next)

    const current = store.card(person.id)
    assert.equal(current.sections.find((section) => section.id === 'basic')?.rows.find((row) => row.field === 'role')?.values[0], '产品负责人')
    const historical = store.asOf({ personId: person.id, at: oldAt + 1 })
    const role = (historical.fields as Array<{ field: string; value: string }>).find((field) => field.field === 'role')
    assert.equal(role?.value, '技术负责人')
  })
})

test('TTL expiry moves facts to review; keeping renews, dropping retires', async () => {
  await withStore(async (store) => {
    const person = store.upsertPerson('张三')
    assert.ok(person)
    const old = Date.now() - 50 * 86_400_000
    const event = store.commit({ personId: person.id, field: 'event', value: '下周入职', quote: '下周入职', sourceRef: 'm1', status: 'confirmed', at: old })
    assert.ok(event)
    const swept = store.sweep()
    assert.ok(swept.expired >= 1)
    const queue = store.reviewQueue({ personId: person.id })
    assert.ok(queue.length >= 1)
    store.keepFact(event.id)
    assert.equal(store.reviewQueue({ personId: person.id }).length, 0)
    const dropped = store.dropFact(event.id)
    assert.ok(dropped.validTo)
    assert.equal(store.reviewQueue({ personId: person.id }).length, 0)
  })
})

test('sensitive facts never enter the card or injection', async () => {
  await withStore(async (store) => {
    const person = store.upsertPerson('张三')
    assert.ok(person)
    const fact = store.commit({ personId: person.id, field: 'preference', value: '不喜欢电话沟通', quote: '别给我打电话', sourceRef: 'm1', status: 'confirmed', sensitive: true })
    assert.ok(fact)
    store.commit({ personId: person.id, field: 'communication', value: '偏好文字', quote: '发文字就行', sourceRef: 'm2', status: 'confirmed' })
    const card = store.card(person.id)
    assert.equal(card.counts.sensitive, 1)
    assert.doesNotMatch(JSON.stringify(card.sections), /电话沟通/)
    assert.doesNotMatch(store.inject({ personId: person.id }).markdown, /电话沟通/)
  })
})

test('merge suggestions are suggestions; applying moves evidence and marks the other merged', async () => {
  await withStore(async (store) => {
    const person = store.upsertPerson('张三')
    assert.ok(person)
    const a = store.addManual({ personId: person.id, field: 'preference', value: '喜欢喝咖啡' })
    const b = store.addManual({ personId: person.id, field: 'preference', value: '喜欢咖啡' })
    assert.ok(a && b)
    const suggestions = store.mergeSuggestions({ personId: person.id, threshold: 0.4 })
    assert.ok(suggestions.length >= 1)
    const applied = store.applyMergeValue({ keepId: a.id, dropId: b.id })
    assert.ok(applied.evidenceCount >= 2)
    const observations = store.card(person.id).sections.flatMap((section) => section.rows).flatMap((row) => row.evidence)
    assert.equal(observations.some((evidence) => evidence.id === b.id), false)
  })
})

test('injectForText only includes named people, and ask cites facts', async () => {
  await withStore(async (store) => {
    const zhang = store.upsertPerson('张三')
    const li = store.upsertPerson('李四')
    assert.ok(zhang && li)
    store.addManual({ personId: zhang.id, field: 'communication', value: '偏好文字', quote: '发文字沟通就行' })
    store.addManual({ personId: li.id, field: 'communication', value: '偏好邮件', quote: '走邮件沟通' })

    const injected = store.injectForText({ text: '找张三确认发布计划' })
    assert.match(injected.markdown, /张三/)
    assert.doesNotMatch(injected.markdown, /李四/)

    const answer = store.ask('张三怎么沟通')
    assert.equal(answer.found, true)
    assert.match(answer.answer, /文字/)
    assert.ok(answer.citations.length > 0)
  })
})

test('overview, conflict detection, and export work', async () => {
  await withStore(async (store) => {
    const person = store.upsertPerson('张三')
    assert.ok(person)
    const sameAt = Date.now() - 1000
    store.commit({ personId: person.id, field: 'role', value: '技术负责人', quote: '我是技术负责人', sourceRef: 'm1', status: 'confirmed', at: sameAt })
    store.commit({ personId: person.id, field: 'role', value: '产品负责人', quote: '现在做产品', sourceRef: 'm2', status: 'confirmed', at: sameAt })
    assert.ok(store.detectConflicts() >= 1)
    assert.ok(store.stats().people >= 1)
    assert.match(store.exportMarkdown(), /张三/)
  })
})
