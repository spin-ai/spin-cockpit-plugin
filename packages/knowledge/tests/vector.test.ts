import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { chunkBatch, cosine, embedTexts, EmbeddingError } from '../src/embed.js'
import { rrf } from '../src/search.js'
import type { KnowledgeHit } from '../src/search.js'
import { KnowledgeStore } from '../src/store.js'
import type { Embedder } from '../src/store.js'

/** Deterministic toy embedding: keyword-laced text points one way, everything else another. */
function toyVector(text: string): Float32Array {
  const value = String(text)
  if (value.includes('向量')) return Float32Array.from([1, 0, 0])
  if (value.includes('关键词')) return Float32Array.from([0, 1, 0])
  return Float32Array.from([0, 0, 1])
}

function toyEmbedder(overrides: Partial<Embedder> = {}): Embedder {
  return {
    available: true,
    model: 'toy',
    async embed(texts) {
      return {
        vectors: texts.map((text) => toyVector(text)),
        dim: 3,
        model: 'toy',
        usage: { promptTokens: 0, totalTokens: 0 },
      }
    },
    ...overrides,
  }
}

async function withStore(
  run: (store: KnowledgeStore) => Promise<void>,
  embedder?: Embedder,
): Promise<void> {
  const dir = await mkdtemp(join(tmpdir(), 'cockpit-kb-vec-'))
  const store = new KnowledgeStore(dir, embedder ? { embedder } : {})
  try {
    await run(store)
  } finally {
    store.close()
    await rm(dir, { recursive: true, force: true })
  }
}

function hit(chunkId: number, score: number, sources: Array<'fts' | 'vec'>): KnowledgeHit {
  return {
    chunkId,
    docId: `doc${chunkId}`,
    docTitle: `doc ${chunkId}`,
    pageNo: 1,
    heading: '',
    text: '',
    score,
    locator: 'p1',
    sources,
  }
}

test('chunkBatch splits by provider-sized batches', () => {
  assert.deepEqual(chunkBatch([1, 2, 3, 4, 5], 2), [[1, 2], [3, 4], [5]])
  assert.deepEqual(chunkBatch([], 4), [])
  // A zero batch size must not loop forever.
  assert.deepEqual(chunkBatch([1, 2], 0), [[1, 2]])
})

test('cosine ignores zero vectors instead of dividing by zero', () => {
  assert.equal(cosine(Float32Array.from([1, 0]), Float32Array.from([0, 1])), 0)
  assert.equal(cosine(Float32Array.from([0, 0]), Float32Array.from([1, 1])), 0)
  assert.equal(cosine(Float32Array.from([1, 1]), Float32Array.from([1, 1])), 1)
})

test('rrf fuses two ranked lists without aligning score scales', () => {
  const fused = rrf([
    [hit(1, -5, ['fts']), hit(2, -9, ['fts'])],
    [hit(2, 0.9, ['vec']), hit(3, 0.4, ['vec'])],
  ])
  // Chunk 2 appears in both lists, so it wins on the fused score.
  assert.deepEqual(fused.map((entry) => entry.chunkId), [2, 1, 3])
  assert.deepEqual(fused[0]?.sources, ['fts', 'vec'])
  assert.ok((fused[0]?.score ?? 0) > (fused[1]?.score ?? 0))
})

test('embedTexts batches requests, keeps order, and sends the bearer token', async () => {
  const seen: Array<{ auth?: string; body: any }> = []
  const server = createServer((req, res) => {
    let raw = ''
    req.on('data', (piece) => { raw += piece })
    req.on('end', () => {
      const body = JSON.parse(raw)
      seen.push({ ...(req.headers.authorization ? { auth: req.headers.authorization } : {}), body })
      const data = (body.input as string[]).map((text, index) => ({ index, embedding: [text.length, 1, 0] }))
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ model: 'toy-embed', data, usage: { prompt_tokens: 3, total_tokens: 3 } }))
    })
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const port = (server.address() as AddressInfo).port
  try {
    const result = await embedTexts(['a', 'bb', 'ccc'], {
      url: `http://127.0.0.1:${port}/v1/embeddings`,
      model: 'toy-embed',
      apiKey: 'secret',
      batch: 2,
    })
    assert.equal(seen.length, 2)
    assert.deepEqual(seen[0]?.body.input, ['a', 'bb'])
    assert.deepEqual(seen[1]?.body.input, ['ccc'])
    assert.equal(seen[0]?.auth, 'Bearer secret')
    assert.equal(result.dim, 3)
    assert.deepEqual(result.vectors.map((vector) => vector[0]), [1, 2, 3])
    assert.equal(result.model, 'toy-embed')
    assert.equal(result.usage.totalTokens, 6)
  } finally {
    server.close()
  }
})

test('embedTexts reports provider failures with a code', async () => {
  const server = createServer((_req, res) => {
    res.writeHead(500, { 'content-type': 'application/json' })
    res.end('{"error":"boom"}')
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const port = (server.address() as AddressInfo).port
  try {
    await assert.rejects(
      () => embedTexts(['x'], { url: `http://127.0.0.1:${port}/v1/embeddings`, model: 'toy' }),
      (error: unknown) => error instanceof EmbeddingError && error.code === 'embed-failed',
    )
  } finally {
    server.close()
  }

  const short = createServer((_req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(JSON.stringify({ data: [{ embedding: [1, 0] }] }))
  })
  await new Promise<void>((resolve) => short.listen(0, '127.0.0.1', resolve))
  const shortPort = (short.address() as AddressInfo).port
  try {
    await assert.rejects(
      () => embedTexts(['x', 'y'], { url: `http://127.0.0.1:${shortPort}/v1/embeddings`, model: 'toy' }),
      (error: unknown) => error instanceof EmbeddingError && error.code === 'embed-short',
    )
  } finally {
    short.close()
  }
})

test('ingest stores vectors and hybrid search prefers the semantic neighbour', async () => {
  await withStore(async (store) => {
    await store.ingestText('# 向量\n\n向量检索把语义相近的段落排在一起。', { title: '向量说明' })
    await store.ingestText('# 关键词\n\n关键词检索依赖字面重合。', { title: '关键词说明' })
    assert.equal(store.status().vectors, store.status().chunks)

    const keyword = await store.searchWithEmbedding('向量', { limit: 4 })
    assert.equal(keyword.mode, 'hybrid')
    assert.equal(keyword.degraded, null)
    assert.ok(keyword.vecCount > 0)
    assert.equal(keyword.hits[0]?.docTitle, '向量说明')
    assert.ok(keyword.hits[0]?.sources?.includes('vec'))

    const forced = await store.searchWithEmbedding('向量', { limit: 4, mode: 'fts' })
    assert.equal(forced.mode, 'fts')
    assert.equal(forced.vecCount, 0)
    assert.equal(forced.hits[0]?.docTitle, '向量说明')
  }, toyEmbedder())
})

test('search degrades with a reason instead of failing', async () => {
  await withStore(async (store) => {
    await store.ingestText('# 检索\n\n本地关键词检索。', { title: '检索' })
    const result = await store.searchWithEmbedding('检索')
    assert.equal(result.mode, 'fts')
    assert.equal(result.degraded, 'no-vector')
    assert.ok(result.hits.length >= 1)
  })

  await withStore(async (store) => {
    await store.ingestText('# 检索\n\n本地关键词检索。', { title: '检索' })
    const result = await store.searchWithEmbedding('检索')
    assert.equal(result.degraded, 'no-key')
  }, toyEmbedder({ available: false, reason: 'no-key' }))

  await withStore(async (store) => {
    await store.ingestText('# 检索\n\n本地关键词检索。', { title: '检索' })
    const result = await store.searchWithEmbedding('检索')
    assert.equal(result.degraded, 'embed-failed')
  }, toyEmbedder({ embed: async () => { throw new Error('provider down') } }))
})

test('a provider failure at ingest keeps the document searchable', async () => {
  await withStore(async (store) => {
    const result = await store.ingestText('# 检索\n\n向量失败也要能搜到。', { title: '降级' })
    assert.equal(result.embedding, 'local-fts-only')
    assert.equal(result.vectors, 0)
    assert.match(String(result.embeddingError), /provider down/)
    const read = store.read(result.docId)
    assert.equal(read.document.status, 'ready')
    assert.equal(read.document.indexMode, 'local-fts-only')
    assert.ok(store.hits('失败').length >= 1)
  }, toyEmbedder({ embed: async () => { throw new Error('provider down') } }))
})

test('vectors of the wrong dimension are skipped, not mixed into cosine', async () => {
  let calls = 0
  await withStore(async (store) => {
    const result = await store.ingestText('# 向量\n\n三维向量。', { title: '维度' })
    assert.equal(result.vectors, 1)
    // The stored vectors are 3-dim; the query comes back 2-dim. Cosine would be
    // meaningless, so the vector half must report zero candidates.
    const twoDim = await store.searchWithEmbedding('向量')
    assert.equal(twoDim.vecCount, 0)
    const read = store.read(result.docId)
    assert.ok(read.chunks.length >= 1)
  }, toyEmbedder({
    embed: async (texts) => {
      calls += 1
      const dim = calls === 1 ? 3 : 2
      return {
        vectors: texts.map(() => Float32Array.from(Array.from({ length: dim }, (_, index) => index + 1))),
        dim,
        model: `toy-${dim}`,
        usage: { promptTokens: 0, totalTokens: 0 },
      }
    },
  }))
})
