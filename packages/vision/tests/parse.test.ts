import assert from 'node:assert/strict'
import test from 'node:test'
import { localChecks, normalizeResult, splitDataUrl } from '../src/parse.js'

test('normalizeResult converts wire bbox to xyxy and derives checks', () => {
  const result = normalizeResult({
    size: [100, 100],
    blocks: [{ id: 'b1', type: 'text', bbox: [10, 20, 30, 40], text: 'hello', conf: 0.9 }],
    relations: [{ from: 'b1', to: 'b2', type: 'arrow' }],
  }, { backend: 'custom', scene: 'arch', bytes: Buffer.from('x'), mime: 'image/png', elapsedMs: 5 })
  assert.deepEqual(result.blocks[0]?.bbox, [10, 20, 40, 60])
  assert.equal(result.blocks.length, 1)
  assert.equal(result.relations.length, 1)
  assert.ok(result.checks.some((check) => check.name === 'coordinates inside image' && check.ok))
})

test('localChecks flags missing blocks and missing size', () => {
  const checks = localChecks({ blocks: [], relations: [], size: [0, 0], scene: 'ui' })
  assert.ok(checks.some((check) => check.level === 'fail'))
  assert.ok(checks.some((check) => check.name === 'image size' && check.level === 'warn'))
})

test('splitDataUrl rejects non-image and accepts base64 images', () => {
  const image = splitDataUrl('data:image/png;base64,aGVsbG8=')
  assert.equal(image.mime, 'image/png')
  assert.equal(image.bytes.toString(), 'hello')
  assert.throws(() => splitDataUrl('data:text/plain;base64,aGVsbG8='), /unsupported image type/)
})

test('zhulong backend parses one image over HTTP and probe sees health', async () => {
  const { createServer } = await import('node:http')
  const server = createServer((req, res) => {
    req.resume()
    if (req.method === 'GET' && req.url === '/api/health') {
      res.writeHead(200, { 'content-type': 'text/plain' })
      res.end('ok')
      return
    }
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(JSON.stringify({ size: [10, 10], blocks: [{ id: 'b1', type: 'text', bbox: [1, 1, 4, 4], text: 'hi', conf: 0.9 }] }))
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const address = server.address()
  const port = typeof address === 'object' && address ? address.port : 0
  try {
    const { parseImage, probe } = await import('../src/parse.js')
    const config = {
      backend: 'zhulong' as const,
      endpoint: `http://127.0.0.1:${port}`,
      apiKey: '',
      model: '',
      weights: '',
      imgsz: 800,
      conf: 0.35,
      relations: true,
      ocr: true,
      timeoutMs: 5000,
    }
    const result = await parseImage('data:image/png;base64,aGVsbG8=', 'arch', config)
    assert.equal(result.blocks.length, 1)
    assert.equal(result.backend, 'zhulong')
    const health = await probe(config)
    assert.equal(health.ok, true)
  } finally {
    await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()))
  }
})
