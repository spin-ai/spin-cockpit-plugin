import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { WikiStore } from '../src/store.js'

async function withStore(run: (store: WikiStore) => Promise<void>): Promise<void> {
  const dir = await mkdtemp(join(tmpdir(), 'cockpit-wiki-'))
  try {
    await run(new WikiStore(dir))
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
}

const pageBody = (title: string, point: string) => [
  `# ${title}`,
  '',
  '> summary',
  '',
  '## 要点',
  '',
  `- ${point}`,
  '',
  '## 原文摘录',
  '',
  'excerpt',
  '',
  '## 相关',
  '',
  '- 待补充',
].join('\n')

test('create, search, and read a draft page', async () => {
  await withStore(async (store) => {
    const page = await store.createPage({ title: '检索方案', content: pageBody('检索方案', '先用本地关键词') })
    const hits = await store.search('关键词')
    assert.equal(hits.length, 1)
    assert.equal(hits[0]?.id, page.id)
    const view = await store.getPage(page.slug)
    assert.equal(view.title, '检索方案')
  })
})

test('human claims block a rewrite that drops them', async () => {
  await withStore(async (store) => {
    const page = await store.createPage({ title: 'Claim page', content: pageBody('Claim page', '人写的结论') })
    await store.saveHumanPage({ idOrSlug: page.id, content: pageBody('Claim page', '人写的结论') })

    await assert.rejects(
      store.writePage({ title: 'Claim page', content: pageBody('Claim page', '另一个结论') }),
      /human claim/,
    )

    const result = await store.writePage({ title: 'Claim page', content: pageBody('Claim page', '人写的结论') })
    assert.equal(result.action, 'updated')
  })
})

test('reviewed pages become suggestions instead of being overwritten', async () => {
  await withStore(async (store) => {
    const page = await store.createPage({ title: 'Review page', content: pageBody('Review page', '结论') })
    await store.reviewPage({ idOrSlug: page.id, decision: 'accept' })

    const result = await store.writePage({ title: 'Review page', content: pageBody('Review page', '结论') + '\n\nagent add' })
    assert.equal(result.action, 'suggested')
    assert.ok(result.suggestionId)

    const suggestionId = String(result.suggestionId)
    const accepted = await store.resolveSuggestion({ id: suggestionId, decision: 'accept' })
    assert.equal(accepted.changed, true)
    const view = await store.getPage(page.id)
    assert.match(view.content, /agent add/)
    assert.equal(view.status, 'reviewed')
  })
})

test('curate normalizes drafts and protects reviewed pages', async () => {
  await withStore(async (store) => {
    const draft = await store.createPage({ title: 'Draft', content: '# Draft\n\nloose text' })
    const reviewed = await store.createPage({ title: 'Reviewed', content: pageBody('Reviewed', '结论') })
    await store.reviewPage({ idOrSlug: reviewed.id, decision: 'accept' })

    const result = await store.curate({})
    assert.equal(result.pages, 2)
    assert.ok(result.updated.some((page) => page.id === draft.id))
    assert.ok(result.protected.some((page) => page.id === reviewed.id))
    const view = await store.getPage(draft.id)
    assert.match(view.content, /## 要点/)
    assert.match(view.content, /## 相关/)
  })
})

test('memory prefers reviewed pages', async () => {
  await withStore(async (store) => {
    await store.createPage({ title: 'Draft memory', content: pageBody('Draft memory', 'a') })
    const reviewed = await store.createPage({ title: 'Reviewed memory', content: pageBody('Reviewed memory', 'b') })
    await store.reviewPage({ idOrSlug: reviewed.id, decision: 'accept' })
    const memory = await store.memoryMarkdown(10_000)
    assert.ok(memory.indexOf('Reviewed memory') < memory.indexOf('Draft memory'))
  })
})

test('ask returns page-referenced extractive answers', async () => {
  await withStore(async (store) => {
    const page = await store.createPage({
      title: '检索方案',
      summary: '本地关键词检索',
      content: '# 检索方案\n\n先用本地 FTS5 加中文 bigram。\n\n向量检索作为可选增强。',
    })
    const result = await store.ask('本地检索怎么做')
    assert.equal(result.found, true)
    assert.match(String(result.answer), /检索/)
    assert.ok((result.citations as Array<Record<string, unknown>>).some((citation) => citation.pageId === page.id))
  })
})

test('maintenance queues citation and merge suggestions; accepting merge is explicit', async () => {
  await withStore(async (store) => {
    const source = await store.importSource({ title: '资料', content: '检索方案需要本地索引和引用。' })
    const sourceId = (source.source as { id: string }).id
    const a = await store.createPage({ title: '检索方案 A', content: '# 检索方案 A\n\n本地索引。', sourceIds: [sourceId] })
    await store.createPage({ title: '检索方案 B', content: '# 检索方案 B\n\n本地索引与引用。', sourceIds: [sourceId] })

    const result = await store.maintenance({})
    assert.ok(Number(result.count) >= 2)
    const suggestions = await store.suggestionList({ status: 'pending' })
    assert.ok(suggestions.some((suggestion) => suggestion.kind === 'citation'))
    const merge = suggestions.find((suggestion) => suggestion.kind === 'merge')
    assert.ok(merge)
    const accepted = await store.resolveSuggestion({ id: merge.id, decision: 'accept' })
    assert.equal(accepted.changed, true)
    assert.equal((await store.suggestionList({ status: 'pending' })).some((suggestion) => suggestion.id === merge.id), false)
    const view = await store.getPage(a.id)
    assert.ok(view)
  })
})

test('a queued curation suggestion changes the page only after acceptance', async () => {
  await withStore(async (store) => {
    const page = await store.createPage({ title: 'Curate page', content: '# Curate page\n\n> old\n\n## 要点\n\n- old point\n\n## 原文摘录\n\nbody' })
    const queued = await store.suggestSummary({
      pageId: page.id,
      content: '# Curate page\n\n> new summary\n\n## 要点\n\n- new point\n\n## 原文摘录\n\nbody',
      summary: 'new summary',
    })
    const suggestion = queued.suggestion as { id: string }
    assert.ok(suggestion.id)
    const before = await store.getPage(page.id)
    assert.match(before.content, /old point/)
    await store.resolveSuggestion({ id: suggestion.id, decision: 'accept' })
    const after = await store.getPage(page.id)
    assert.match(after.content, /new point/)
    assert.equal(after.summary, 'new summary')
  })
})

test('vault indexes, reads, writes, and imports Markdown files', async () => {
  await withStore(async (store) => {
    const vault = await mkdtemp(join(tmpdir(), 'cockpit-vault-'))
    try {
      await mkdir(join(vault, '.git'), { recursive: true })
      await mkdir(join(vault, 'sub'), { recursive: true })
      await writeFile(join(vault, 'a.md'), '# Alpha\n\nbody', 'utf8')
      await writeFile(join(vault, 'sub', 'b.md'), '# Beta\n\nbody', 'utf8')
      await writeFile(join(vault, '.git', 'ignored.md'), '# Ignored', 'utf8')

      const index = await store.vaultOpen(vault)
      assert.equal(index.error, '')
      assert.equal(index.files.length, 2)
      const read = await store.vaultRead('a.md')
      assert.equal(read.title, 'Alpha')
      const saved = await store.vaultWrite({ path: 'a.md', content: '# Alpha changed\n\nnew', mtime: read.mtime })
      assert.match(saved.content, /changed/)
      const imported = await store.vaultImport({})
      assert.equal(imported.imported, 2)
      const again = await store.vaultImport({})
      assert.equal(again.deduped, 2)
    } finally {
      await rm(vault, { recursive: true, force: true })
    }
  })
})

test('export writes page files and an index', async () => {
  await withStore(async (store) => {
    const page = await store.createPage({ title: 'Export page', content: '# Export page\n\nbody' })
    const result = await store.exportMarkdown()
    const dir = String(result.dir)
    assert.ok(Number(result.count) >= 1)
    assert.match(await readFile(join(dir, 'index.md'), 'utf8'), /Export page/)
    assert.match(await readFile(join(dir, `${page.slug}.md`), 'utf8'), /Export page/)
  })
})

test('trash lists, restores, and purges pages', async () => {
  await withStore(async (store) => {
    const page = await store.createPage({ title: 'Trash page', content: '# Trash page\n\nbody' })
    await store.deletePage(page.id)
    const entries = await store.trashList()
    assert.equal(entries.length, 1)
    await store.restoreTrash(entries[0]!.id)
    assert.equal((await store.getPage(page.id)).title, 'Trash page')
    await store.deletePage(page.id)
    const purged = await store.purgeTrash()
    assert.equal(purged.purged, 1)
    assert.equal((await store.trashList()).length, 0)
  })
})

test('revisions list, get, and diff against the current page', async () => {
  await withStore(async (store) => {
    const page = await store.createPage({ title: 'Revision page', content: '# Revision page\n\nold\n\nline' })
    await new Promise((resolve) => setTimeout(resolve, 2))
    await store.saveHumanPage({ idOrSlug: page.id, content: '# Revision page\n\nnew\n\nline', status: 'reviewed' })
    const revisions = await store.revisionList(page.id)
    assert.ok(revisions.length >= 2)
    const oldest = revisions[revisions.length - 1] as { id: string }
    const got = await store.revisionGet(oldest.id)
    assert.match(String(got.content), /old/)
    const diff = await store.revisionDiff(oldest.id)
    assert.equal(diff.truncated, false)
    assert.ok((diff.removed as string[]).some((line) => line.includes('old')) || (diff.added as string[]).some((line) => line.includes('new')))
  })
})
