/**
 * Vision parsing core, ported from Cockpit Harness `plugins/zhulong/main.mjs`.
 *
 * Three backends share one normalized result:
 * - `zhulong`: self-hosted zhulong-vl service, POST /api/parse (multipart)
 * - `openai`: OpenAI-compatible multimodal endpoint, POST /v1/chat/completions
 * - `custom`: any HTTP JSON parser, POST endpoint
 *
 * Images are never written to disk; they only live in memory for one request.
 */

import { readFile } from 'node:fs/promises'
import { extname } from 'node:path'
import { expandPath } from 'spin-cockpit-shared'

export type Scene = 'arch' | 'ui' | 'pdf' | 'ppt'

export const SCENES: Record<Scene, { label: string; expect: string[] }> = {
  arch: { label: 'hand-drawn architecture diagram', expect: ['box', 'text', 'arrow'] },
  ui: { label: 'interface screenshot', expect: ['text', 'button', 'input', 'container'] },
  pdf: { label: 'PDF page', expect: ['text', 'table', 'image'] },
  ppt: { label: 'photographed slide', expect: ['text', 'image'] },
}

export type Bbox = [number, number, number, number]

export interface VisionBlock {
  id: string
  type: string
  cls: string
  bbox: Bbox
  text: string
  conf: number | null
}

export interface VisionRelation {
  id: string
  from: string
  to: string
  type: string
  confidence: number | null
}

export interface VisionCheck {
  name: string
  level: 'ok' | 'warn' | 'fail'
  ok: boolean
  detail: string
}

export interface VisionResult {
  backend: string
  scene: Scene
  size: [number, number]
  source: { mime: string; bytes: number }
  blocks: VisionBlock[]
  relations: VisionRelation[]
  checks: VisionCheck[]
  warnings: string[]
  elapsedMs: number
}

export interface VisionConfig {
  backend: 'zhulong' | 'openai' | 'custom'
  endpoint: string
  apiKey: string
  model: string
  weights: string
  imgsz: number
  conf: number
  relations: boolean
  ocr: boolean
  timeoutMs: number
}

const MAX_IMAGE_BYTES = 12 * 1024 * 1024

const MIME_BY_EXT: Record<string, string> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.bmp': 'image/bmp',
}

export function splitDataUrl(dataUrl: string): { mime: string; base64: string; bytes: Buffer } {
  const match = /^data:([^;,]+)?(;base64)?,(.*)$/s.exec(String(dataUrl || ''))
  if (!match) throw new Error('image must be a data URL')
  const mime = match[1] || 'image/png'
  if (!/^image\//.test(mime)) throw new Error(`unsupported image type: ${mime}`)
  const bytes = Buffer.from(match[3] || '', 'base64')
  if (bytes.length === 0) throw new Error('image is empty')
  if (bytes.length > MAX_IMAGE_BYTES) throw new Error(`image too large: ${(bytes.length / 1024 / 1024).toFixed(1)}MB > 12MB`)
  return { mime, base64: match[3] || '', bytes }
}

/** Accept either a data URL or a local image path. */
export async function readImage(input: string, cwd = process.cwd()): Promise<{ mime: string; base64: string; bytes: Buffer }> {
  const value = String(input || '').trim()
  if (value.startsWith('data:')) return splitDataUrl(value)
  const file = expandPath(value, cwd)
  const bytes = await readFile(file)
  if (bytes.length > MAX_IMAGE_BYTES) throw new Error(`image too large: ${(bytes.length / 1024 / 1024).toFixed(1)}MB > 12MB`)
  const mime = MIME_BY_EXT[extname(file).toLowerCase()]
  if (!mime) throw new Error(`unsupported image extension: ${extname(file)}`)
  return { mime, base64: bytes.toString('base64'), bytes }
}

/** Wire format is [x, y, width, height]; the normalized type stores [x1, y1, x2, y2]. */
function toXyxy(bbox: unknown): Bbox {
  if (!Array.isArray(bbox) || bbox.length !== 4) return [0, 0, 0, 0]
  const [x, y, w, h] = bbox.map(Number) as [number, number, number, number]
  if (![x, y, w, h].every(Number.isFinite)) return [0, 0, 0, 0]
  return [x, y, x + w, y + h]
}

function normalizeBlock(raw: any, index: number, fallbackType = 'text'): VisionBlock {
  return {
    id: String(raw?.id || `b${index + 1}`),
    type: String(raw?.type || raw?.cls || fallbackType),
    cls: String(raw?.cls || raw?.type || fallbackType),
    bbox: toXyxy(raw?.bbox),
    text: String(raw?.text ?? ''),
    conf: Number.isFinite(Number(raw?.conf)) ? Number(raw.conf) : null,
  }
}

export function localChecks(input: {
  blocks: VisionBlock[]
  relations: VisionRelation[]
  size: [number, number]
  scene: Scene
}): VisionCheck[] {
  const { blocks, relations, size, scene } = input
  const textBlocks = blocks.filter((block) => block.type === 'text' || block.text.trim())
  const checks: VisionCheck[] = [{
    name: 'blocks detected',
    level: blocks.length > 0 ? 'ok' : 'fail',
    ok: blocks.length > 0,
    detail: `${blocks.length}`,
  }, {
    name: 'text present',
    level: textBlocks.some((block) => block.text.trim()) ? 'ok' : 'warn',
    ok: textBlocks.some((block) => block.text.trim()),
    detail: `${textBlocks.filter((block) => block.text.trim()).length} / ${blocks.length} blocks carry text`,
  }]

  if (size[0] > 0 && size[1] > 0) {
    const outside = blocks.filter((block) => block.bbox[2] <= 0 || block.bbox[3] <= 0 || block.bbox[0] >= size[0] || block.bbox[1] >= size[1])
    checks.push({
      name: 'coordinates inside image',
      level: outside.length > 0 ? 'fail' : 'ok',
      ok: outside.length === 0,
      detail: outside.length > 0 ? `${outside.length} blocks outside` : `${size[0]}×${size[1]}`,
    })
  } else {
    checks.push({ name: 'image size', level: 'warn', ok: false, detail: 'backend did not return size; cannot validate coordinates' })
  }

  const withConf = blocks.filter((block) => Number.isFinite(block.conf))
  if (withConf.length > 0) {
    const low = withConf.filter((block) => (block.conf as number) < 0.5).length
    const ratio = low / withConf.length
    checks.push({
      name: 'confidence distribution',
      level: ratio > 0.5 ? 'warn' : 'ok',
      ok: ratio <= 0.5,
      detail: `${(ratio * 100).toFixed(0)}% below 0.5 (${low}/${withConf.length})`,
    })
  }

  if (SCENES[scene]?.expect.includes('arrow')) {
    checks.push({
      name: 'relations',
      level: relations.length > 0 ? 'ok' : 'warn',
      ok: relations.length > 0,
      detail: relations.length > 0 ? `${relations.length} relations` : 'no arrow pairs; enable relations for architecture diagrams',
    })
  }
  return checks
}

export function normalizeResult(body: any, input: {
  backend: string
  scene: Scene
  bytes: Buffer
  mime: string
  elapsedMs: number
}): VisionResult {
  const blocksRaw = Array.isArray(body?.blocks) ? body.blocks
    : Array.isArray(body?.elements) ? body.elements
      : Array.isArray(body?.result?.blocks) ? body.result.blocks : []
  if (blocksRaw.length === 0) throw new Error('parser returned no blocks')
  const blocks = blocksRaw.map((raw: any, index: number) => normalizeBlock(raw, index))
  const relations = (Array.isArray(body?.relations) ? body.relations : [])
    .map((raw: any, index: number) => ({
      id: String(raw?.id || `r${index + 1}`),
      from: String(raw?.from ?? ''),
      to: String(raw?.to ?? ''),
      type: String(raw?.type || 'arrow'),
      confidence: Number.isFinite(Number(raw?.confidence)) ? Number(raw.confidence) : null,
    }))
    .filter((relation: VisionRelation) => relation.from && relation.to)
  const sizeRaw = body?.size || body?.image_size || [0, 0]
  const size: [number, number] = [Number(sizeRaw?.[0]) || 0, Number(sizeRaw?.[1]) || 0]
  const backendChecks: VisionCheck[] = Array.isArray(body?.checks)
    ? body.checks.map((check: any) => ({
      name: String(check?.name || 'backend check'),
      ok: Boolean(check?.ok),
      level: ['ok', 'warn', 'fail'].includes(check?.level) ? check.level : (check?.ok ? 'ok' : 'fail'),
      detail: String(check?.detail || ''),
    }))
    : []
  return {
    backend: input.backend,
    scene: input.scene,
    size,
    source: { mime: input.mime, bytes: input.bytes.length },
    blocks,
    relations,
    checks: [...localChecks({ blocks, relations, size, scene: input.scene }), ...backendChecks],
    warnings: Array.isArray(body?.warnings) ? body.warnings.map(String) : [],
    elapsedMs: input.elapsedMs,
  }
}

async function post(url: string, init: RequestInit, label: string, timeoutMs: number): Promise<string> {
  const response = await fetch(url, { ...init, signal: AbortSignal.timeout(timeoutMs) })
  const text = await response.text()
  if (!response.ok) throw new Error(`${label} ${response.status}: ${text.slice(0, 300)}`)
  return text
}

function parseJson(text: string, label: string): any {
  try {
    return JSON.parse(text)
  } catch {
    throw new Error(`${label} did not return JSON: ${text.slice(0, 200)}`)
  }
}

const VISION_SYSTEM = [
  'You are a structural parser for documents and interface screenshots.',
  'Return one JSON object only, without markdown fences or explanation.',
  'Shape: {"size":[width,height],"blocks":[{"id":"b1","type":"text|box|button|input|table|image|icon|container","bbox":[x,y,width,height],"text":"text inside","conf":0.0}],"relations":[{"from":"b1","to":"b2","type":"arrow"}]}',
  'Use original image pixel coordinates, origin top-left, bbox as [x, y, width, height]. Leave unreadable text empty; do not invent it.',
].join('\n')

function userPrompt(scene: Scene): string {
  return `Parse this ${SCENES[scene]?.label || 'image'}: first list every text/control/shape block, then relations between blocks (only when arrows are visible). Return JSON only.`
}

function extractJson(text: string): any {
  const raw = String(text || '').replace(/^```(?:json)?/i, '').replace(/```$/i, '').trim()
  const start = raw.indexOf('{')
  const end = raw.lastIndexOf('}')
  if (start < 0 || end <= start) throw new Error('model did not return a JSON object')
  try {
    return JSON.parse(raw.slice(start, end + 1))
  } catch (error) {
    throw new Error(`model JSON could not be parsed: ${String((error as Error).message || error)}`)
  }
}

async function parseZhulong(config: VisionConfig, image: { bytes: Buffer; mime: string; scene: Scene }): Promise<any> {
  const form = new FormData()
  form.set('scene', image.scene)
  form.set('weights', config.weights)
  form.set('imgsz', String(config.imgsz))
  form.set('conf', String(config.conf))
  form.set('relations', String(config.relations))
  form.set('ocr', String(config.ocr))
  form.set('file', new Blob([new Uint8Array(image.bytes)], { type: image.mime }), `input.${image.mime.split('/')[1] || 'png'}`)
  const text = await post(`${config.endpoint}/api/parse`, { method: 'POST', body: form }, 'parse service', config.timeoutMs)
  return parseJson(text, 'parse service')
}

async function parseOpenAI(config: VisionConfig, image: { base64: string; mime: string; scene: Scene }): Promise<any> {
  if (!config.model) throw new Error('the OpenAI-compatible backend requires a model name')
  const text = await post(`${config.endpoint}/v1/chat/completions`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      ...(config.apiKey ? { authorization: `Bearer ${config.apiKey}` } : {}),
    },
    body: JSON.stringify({
      model: config.model,
      temperature: 0,
      messages: [
        { role: 'system', content: VISION_SYSTEM },
        {
          role: 'user',
          content: [
            { type: 'text', text: userPrompt(image.scene) },
            { type: 'image_url', image_url: { url: `data:${image.mime};base64,${image.base64}` } },
          ],
        },
      ],
    }),
  }, 'vision API', config.timeoutMs)
  const body = parseJson(text, 'vision API')
  const content = body?.choices?.[0]?.message?.content
  const answer = Array.isArray(content) ? content.map((part: any) => part?.text || '').join('') : String(content || '')
  return extractJson(answer)
}

async function parseCustom(config: VisionConfig, image: { base64: string; mime: string; scene: Scene }): Promise<any> {
  const text = await post(config.endpoint, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      ...(config.apiKey ? { authorization: `Bearer ${config.apiKey}` } : {}),
    },
    body: JSON.stringify({
      scene: image.scene,
      mime: image.mime,
      model: config.model || undefined,
      image: `data:${image.mime};base64,${image.base64}`,
    }),
  }, 'custom service', config.timeoutMs)
  return parseJson(text, 'custom service')
}

export async function parseImage(input: string, scene: Scene, config: VisionConfig): Promise<VisionResult> {
  const image = await readImage(input)
  const started = Date.now()
  let body: any
  if (config.backend === 'zhulong') body = await parseZhulong(config, { ...image, scene })
  else if (config.backend === 'openai') body = await parseOpenAI(config, { ...image, scene })
  else if (config.backend === 'custom') body = await parseCustom(config, { ...image, scene })
  else throw new Error(`unknown vision backend: ${config.backend}`)
  return normalizeResult(body, {
    backend: config.backend,
    scene,
    bytes: image.bytes,
    mime: image.mime,
    elapsedMs: Date.now() - started,
  })
}

export async function probe(config: VisionConfig): Promise<{ ok: boolean; backend: string; status: number; detail: string }> {
  if (!config.endpoint) return { ok: false, backend: config.backend, status: 0, detail: 'endpoint is empty' }
  const url = config.backend === 'zhulong' ? `${config.endpoint}/api/health`
    : config.backend === 'openai' ? `${config.endpoint}/v1/models`
      : config.endpoint
  try {
    const response = await fetch(url, {
      method: 'GET',
      headers: config.apiKey ? { authorization: `Bearer ${config.apiKey}` } : {},
      signal: AbortSignal.timeout(Math.min(config.timeoutMs, 15_000)),
    })
    const text = await response.text()
    return {
      ok: response.ok,
      backend: config.backend,
      status: response.status,
      detail: response.ok ? `${url} reachable` : `${url} returned ${response.status}: ${text.slice(0, 200)}`,
    }
  } catch (error) {
    return { ok: false, backend: config.backend, status: 0, detail: `${url} unreachable: ${String((error as Error).message || error)}` }
  }
}
