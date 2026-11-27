/**
 * `spin-cockpit-vision` — structured vision parsing as a model tool.
 *
 * Ported from Cockpit Harness `plugins/zhulong/main.mjs`. Configuration replaces
 * the Cockpit settings page: the same backends, defaults, and checks remain.
 */

import type { Context } from '@deepseek-ai/cordis'
import { defineTool } from '@deepseek-ai/dsh-tools'
import z from '@deepseek-ai/schemastery'
import { parseImage, probe, SCENES } from './parse.js'
import type { Scene, VisionConfig, VisionResult } from './parse.js'

export const name = 'cockpit-vision'
export const inject = ['tools']

export interface Config extends VisionConfig {}

export const Config: z<Config> = z.object({
  backend: z.union(['zhulong', 'openai', 'custom']).default('zhulong'),
  endpoint: z.string().default('http://127.0.0.1:8000'),
  apiKey: z.string().default(''),
  model: z.string().default(''),
  weights: z.string().default(''),
  imgsz: z.number().default(800),
  conf: z.number().default(0.35),
  relations: z.boolean().default(true),
  ocr: z.boolean().default(true),
  timeoutMs: z.number().default(60_000),
})

function summarize(value: VisionResult): string {
  const text = value.blocks
    .filter((block) => block.text.trim())
    .slice(0, 40)
    .map((block) => `- ${block.id} [${block.type}] ${block.text}`)
    .join('\n')
  const relations = value.relations.map((relation) => `- ${relation.from} -> ${relation.to} (${relation.type})`).join('\n')
  const checks = value.checks.map((check) => `- ${check.level}: ${check.name} — ${check.detail}`).join('\n')
  return [
    `Vision parse · backend ${value.backend} · scene ${value.scene} · ${value.size[0]}×${value.size[1]} · ${value.blocks.length} blocks · ${value.elapsedMs}ms`,
    text ? `\nText blocks:\n${text}` : '',
    relations ? `\nRelations:\n${relations}` : '',
    checks ? `\nChecks:\n${checks}` : '',
    value.warnings.length > 0 ? `\nWarnings:\n${value.warnings.map((warning) => `- ${warning}`).join('\n')}` : '',
  ].filter(Boolean).join('\n')
}

export function apply(ctx: Context, config: Config): void {
  ctx.tools.register(defineTool({
    name: 'cockpit_vision_parse',
    description: 'Parse a screenshot, architecture sketch, PDF page image, or photographed slide into positioned text/shape blocks and arrow relations. Use for images whose layout matters, not for simple OCR.',
    parameters: {
      image: { type: 'string', required: true, description: 'Image data URL or a local image path (png, jpg, webp, gif, bmp).' },
      scene: { type: 'string', enum: ['arch', 'ui', 'pdf', 'ppt'], description: 'Scene hint used by the parser (default arch).' },
    },
    output: {
      schema: { type: 'json' },
      render(_args, value) {
        return [{ type: 'text' as const, text: summarize(value as unknown as VisionResult) }]
      },
    },
    async execute(args, exec) {
      exec.signal.throwIfAborted()
      const scene: Scene = ['arch', 'ui', 'pdf', 'ppt'].includes(String(args.scene)) ? args.scene as Scene : 'arch'
      const result = await parseImage(args.image, scene, config)
      exec.signal.throwIfAborted()
      return JSON.parse(JSON.stringify(result))
    },
  }))

  ctx.tools.register(defineTool({
    name: 'cockpit_vision_probe',
    description: 'Check whether the configured vision parsing backend is reachable.',
    parameters: {},
    output: {
      schema: {
        type: 'object',
        properties: {
          ok: { type: 'boolean' },
          backend: { type: 'string' },
          status: { type: 'number' },
          detail: { type: 'string' },
        },
        additionalProperties: false,
      },
      render(_args, value) {
        return [{ type: 'text' as const, text: `${value.ok ? 'reachable' : 'unavailable'} · ${value.backend}${value.status ? ` · HTTP ${value.status}` : ''}\n${value.detail}` }]
      },
    },
    async execute(_args, exec) {
      exec.signal.throwIfAborted()
      return probe(config)
    },
  }))

  ctx.logger.info(`[cockpit-vision] backend=${config.backend} endpoint=${config.endpoint} scenes=${Object.keys(SCENES).join(',')}`)
}
