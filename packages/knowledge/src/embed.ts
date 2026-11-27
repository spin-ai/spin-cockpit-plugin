/**
 * OpenAI-compatible embeddings, ported from Cockpit Harness
 * `electron/knowledge/ark.mjs` (`embed()`), generalised off the Ark vendor.
 *
 * Privacy rule from the harness: this client is only constructed when a
 * deployment explicitly configures an endpoint *and* a key. Nothing here falls
 * back to a public API, so "no configuration" means "no bytes leave the host".
 */

export const DEFAULT_BATCH = 16
export const DEFAULT_TIMEOUT_MS = 60_000

export interface EmbeddingOptions {
  /** Full endpoint, e.g. `https://host/v1/embeddings`. */
  url: string
  /** Model id passed through to the provider. */
  model: string
  /** Bearer token; empty means no `authorization` header. */
  apiKey?: string
  batch?: number
  timeoutMs?: number
  signal?: AbortSignal
}

export interface EmbeddingResult {
  vectors: Float32Array[]
  dim: number
  model: string
  usage: { promptTokens: number; totalTokens: number }
}

export type EmbeddingErrorCode = 'embed-failed' | 'embed-short' | 'embed-dim'

export class EmbeddingError extends Error {
  readonly code: EmbeddingErrorCode

  constructor(code: EmbeddingErrorCode, message: string) {
    super(message)
    this.name = 'EmbeddingError'
    this.code = code
  }
}

/** Split into provider-sized requests; the harness uses 16. */
export function chunkBatch<T>(items: readonly T[], size: number): T[][] {
  const step = Math.max(1, Math.floor(size) || DEFAULT_BATCH)
  const batches: T[][] = []
  for (let index = 0; index < items.length; index += step) batches.push(items.slice(index, index + step))
  return batches
}

function asVector(input: unknown): Float32Array {
  const list = Array.isArray(input) ? input : []
  return Float32Array.from(list.map((value) => Number(value) || 0))
}

async function post(options: EmbeddingOptions, texts: string[]): Promise<{
  vectors: Float32Array[]
  model: string
  usage: { promptTokens: number; totalTokens: number }
}> {
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(new Error(`embedding request timed out after ${timeoutMs}ms`)), timeoutMs)
  const onAbort = () => controller.abort(options.signal?.reason)
  options.signal?.addEventListener('abort', onAbort, { once: true })
  try {
    const headers: Record<string, string> = { 'content-type': 'application/json' }
    if (options.apiKey) headers.authorization = `Bearer ${options.apiKey}`
    const response = await fetch(options.url, {
      method: 'POST',
      headers,
      body: JSON.stringify({ model: options.model, input: texts }),
      signal: controller.signal,
    })
    if (!response.ok) {
      const body = await response.text().catch(() => '')
      throw new EmbeddingError('embed-failed', `embedding endpoint returned HTTP ${response.status}: ${body.slice(0, 300)}`)
    }
    const payload = await response.json() as {
      data?: Array<{ embedding?: unknown; index?: number }>
      model?: string
      usage?: { prompt_tokens?: number; total_tokens?: number }
    }
    const data = payload.data || []
    if (data.length !== texts.length) {
      throw new EmbeddingError('embed-short', `embedding endpoint returned ${data.length} vectors for ${texts.length} inputs`)
    }
    // Honour `index` when the provider returns them out of order.
    const ordered = data.every((item) => typeof item.index === 'number')
      ? [...data].sort((a, b) => Number(a.index) - Number(b.index))
      : data
    return {
      vectors: ordered.map((item) => asVector(item.embedding)),
      model: payload.model || options.model,
      usage: {
        promptTokens: Number(payload.usage?.prompt_tokens) || 0,
        totalTokens: Number(payload.usage?.total_tokens) || 0,
      },
    }
  } finally {
    clearTimeout(timer)
    options.signal?.removeEventListener('abort', onAbort)
  }
}

/**
 * Embed every input, batched and in order.
 *
 * Empty input short-circuits to `{ vectors: [] }`, matching the harness, so a
 * document with no chunks never spends a request.
 */
export async function embedTexts(inputs: readonly string[], options: EmbeddingOptions): Promise<EmbeddingResult> {
  const list = inputs.map((value) => String(value ?? '').trim()).filter(Boolean)
  if (list.length === 0) return { vectors: [], dim: 0, model: options.model, usage: { promptTokens: 0, totalTokens: 0 } }
  const vectors: Float32Array[] = []
  let dim = 0
  let model = options.model
  const usage = { promptTokens: 0, totalTokens: 0 }
  for (const batch of chunkBatch(list, options.batch ?? DEFAULT_BATCH)) {
    const part = await post(options, batch)
    for (const vector of part.vectors) {
      if (dim && vector.length !== dim) {
        throw new EmbeddingError('embed-dim', `embedding dimensions changed within one request: ${dim} then ${vector.length}`)
      }
      dim = vector.length
      vectors.push(vector)
    }
    model = part.model
    usage.promptTokens += part.usage.promptTokens
    usage.totalTokens += part.usage.totalTokens
  }
  return { vectors, dim, model, usage }
}

/** Cosine similarity; zero vectors never match. */
export function cosine(a: Float32Array, b: Float32Array): number {
  let dot = 0
  let na = 0
  let nb = 0
  const n = Math.min(a.length, b.length)
  for (let index = 0; index < n; index++) {
    const left = a[index] ?? 0
    const right = b[index] ?? 0
    dot += left * right
    na += left * left
    nb += right * right
  }
  if (!na || !nb) return 0
  return dot / Math.sqrt(na * nb)
}
