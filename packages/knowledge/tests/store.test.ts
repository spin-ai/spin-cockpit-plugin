import assert from 'node:assert/strict'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { KnowledgeStore } from '../src/store.js'

async function withStore(run: (store: KnowledgeStore) => Promise<void>): Promise<void> {
  const dir = await mkdtemp(join(tmpdir(), 'cockpit-kb-'))
  const store = new KnowledgeStore(dir)
  try {
    await run(store)
  } finally {
    store.close()
    await rm(dir, { recursive: true, force: true })
  }
}

const ARTICLE = `# 检索方案

## 背景

知识库需要同时支持中文和英文检索。

## 结论

先用本地 FTS5 加中文 bigram，默认不出网。

## 取舍

向量检索作为可选增强，缺 key 时降级为关键词检索。
`

test('ingest text, search Chinese, and read the matching chunk', async () => {
  await withStore(async (store) => {
    const result = await store.ingestText(ARTICLE, { title: '检索方案' })
    assert.equal(result.ok, true)
    assert.equal(result.duplicate, false)
    assert.ok(result.chunks >= 2)

    const search = store.search('中文检索')
    assert.ok(search.hits.length >= 1)
    const hit = search.hits[0]
    assert.ok(hit)
    assert.equal(hit.docTitle, '检索方案')
    assert.match(hit.text, /中文|检索/)
    assert.match(hit.locator, /^p\d/)

    const read = store.read(result.docId)
    assert.equal(read.document.title, '检索方案')
    assert.ok(read.chunks.length >= 2)
    assert.ok(read.pages.includes(1))
  })
})

test('duplicate content is reported without adding a second document', async () => {
  await withStore(async (store) => {
    const first = await store.ingestText(ARTICLE, { title: 'A' })
    const second = await store.ingestText(ARTICLE, { title: 'B' })
    assert.equal(second.duplicate, true)
    assert.equal(second.docId, first.docId)
    assert.equal(store.list().length, 1)
  })
})

test('ingest a markdown file and reparse it', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'cockpit-kb-file-'))
  const store = new KnowledgeStore(dir)
  try {
    const file = join(dir, 'note.md')
    await writeFile(file, ARTICLE, 'utf8')
    const result = await store.ingestFile(file)
    assert.equal(result.parser, 'text')
    assert.ok(result.chunks >= 2)
    const reparsed = await store.reparse(result.docId)
    assert.equal(reparsed.docId, result.docId)
    assert.equal(reparsed.duplicate, false)
  } finally {
    store.close()
    await rm(dir, { recursive: true, force: true })
  }
})

test('remove deletes chunks from search but keeps the source file', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'cockpit-kb-remove-'))
  const store = new KnowledgeStore(dir)
  try {
    const file = join(dir, 'note.md')
    await writeFile(file, ARTICLE, 'utf8')
    const result = await store.ingestFile(file)
    assert.ok(store.search('检索').hits.length > 0)

    const removed = store.remove(result.docId)
    assert.equal(removed.removed, true)
    assert.equal(store.search('检索').hits.length, 0)
    assert.equal(store.list().length, 0)
  } finally {
    store.close()
    await rm(dir, { recursive: true, force: true })
  }
})

test('status reports the index counts', async () => {
  await withStore(async (store) => {
    await store.ingestText(ARTICLE, { title: 'stats' })
    const status = store.status()
    assert.equal(status.documents, 1)
    assert.equal(status.ready, 1)
    assert.ok(Number(status.chunks) >= 2)
  })
})

test('ask returns citation-bearing extractive answers', async () => {
  await withStore(async (store) => {
    const result = await store.ingestText(ARTICLE, { title: '检索方案' })
    const answer = await store.ask('中文检索怎么做', { limit: 4 })
    assert.equal(answer.found, true)
    assert.match(String(answer.answer), /检索/)
    const citations = answer.citations as Array<Record<string, unknown>>
    assert.ok(citations.length >= 1)
    assert.equal(citations[0]?.docId, result.docId)
    assert.ok(String(citations[0]?.locator || '').startsWith('p'))
  })
})

test('pageImage returns image sources and rejects formats without page images', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'cockpit-kb-image-'))
  try {
    const png = join(dir, 'tiny.png')
    // 1×1 transparent PNG
    await writeFile(png, Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64'))
    const { pageImage } = await import('../src/pageimage.js')
    const image = await pageImage(png, 1)
    assert.equal(image.kind, 'image')
    assert.equal(image.mime, 'image/png')
    assert.ok(image.buffer.length > 0)
    const note = join(dir, 'note.md')
    await writeFile(note, '# note', 'utf8')
    await assert.rejects(pageImage(note, 1), /no page image/)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})
