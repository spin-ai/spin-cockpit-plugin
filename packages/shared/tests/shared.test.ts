import assert from 'node:assert/strict'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { bigramText, classifyFile, documentText, needsVlm, parseFile, queryText, slugify, tokens } from '../src/index.js'

test('slugify keeps CJK and normalizes punctuation', () => {
  assert.equal(slugify('Cockpit Harness 设计 取舍!'), 'cockpit-harness-设计-取舍')
  assert.equal(slugify('   '), 'page')
})

test('tokens cover latin words and CJK bigrams', () => {
  const result = tokens('Wiki 检索方案')
  assert.ok(result.includes('wiki'))
  assert.ok(result.includes('检索'))
  assert.ok(result.includes('索方'))
})

test('parseFile reads plain text and code fences', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'cockpit-shared-'))
  try {
    const text = join(dir, 'note.md')
    await writeFile(text, '# Hello\n\nbody', 'utf8')
    const parsed = await parseFile(text)
    assert.equal(parsed.parser, 'text')
    assert.equal(parsed.pages.length, 1)
    assert.match(parsed.pages[0]?.markdown || '', /# Hello/)

    const code = join(dir, 'a.ts')
    await writeFile(code, 'const a = 1', 'utf8')
    const fenced = await parseFile(code)
    assert.match(fenced.pages[0]?.markdown || '', /```ts/)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('needsVlm detects low-density documents', () => {
  assert.equal(needsVlm([{ pageNo: 1, markdown: 'x' }]), true)
  assert.equal(needsVlm([{ pageNo: 1, markdown: 'x'.repeat(200) }]), false)
})

test('documentText respects a character budget and keeps page markers', () => {
  const text = documentText([
    { pageNo: 1, markdown: 'a'.repeat(50) },
    { pageNo: 2, markdown: 'b'.repeat(50) },
  ], 80)
  assert.ok(text.length <= 90)
  assert.match(text, /page 1/)
})

test('bigram indexing and query text differ only by term frequency', () => {
  const indexed = bigramText('知识库检索')
  assert.equal(indexed, '知识 识库 库检 检索')
  assert.equal(queryText('知识库 知识库'), '知识 识库')
})

test('classifyFile separates text, binary, image, office, and too-large', () => {
  assert.equal(classifyFile({ ext: 'md', size: 3, buf: Buffer.from('# hi') }).kind, 'text')
  assert.equal(classifyFile({ ext: 'md', size: 3, buf: Buffer.from([0, 1, 2]) }).kind, 'binary')
  assert.equal(classifyFile({ ext: 'png', size: 10 }).kind, 'image')
  assert.equal(classifyFile({ ext: 'docx', size: 10 }).kind, 'office')
  assert.equal(classifyFile({ ext: 'txt', size: 500, maxBytes: 100, buf: Buffer.from('x') }).kind, 'too-large')
})
