/**
 * Coordination scenes: the persisted model behind the 3D scene panel.
 *
 * A scene is a *view* over live agents, never a copy of them: the cast stores
 * only agent ids plus a role and a seat, and the client resolves those ids
 * against the host's session list on every render. So a scene cannot go stale
 * about who is running, and nothing about a conversation is duplicated onto
 * disk here.
 *
 * Ported from Cockpit Harness `src/office/*` and `SceneGallery`: three
 * templates (office / warroom / carrier), a cast with roles and seats, and the
 * coordination preferences that belong to the scene rather than to a run.
 */

import { mkdir } from 'node:fs/promises'
import { join } from 'node:path'
import { readJson, writeJsonAtomic } from 'spin-cockpit-shared'

export const SCENE_TEMPLATES = ['office', 'warroom', 'carrier'] as const
export type SceneTemplate = (typeof SCENE_TEMPLATES)[number]

export const CAST_ROLES = ['lead', 'worker', 'reviewer'] as const
export type CastRole = (typeof CAST_ROLES)[number]

export const LIGHT_PRESETS = ['auto', 'dawn', 'day', 'dusk', 'night'] as const
export type LightPreset = (typeof LIGHT_PRESETS)[number]

export const MOTION_TIERS = ['calm', 'full', 'off'] as const
export type MotionTier = (typeof MOTION_TIERS)[number]

/** One seat assignment. `seat: null` means "the scene may place this agent". */
export interface CastMember {
  agentId: string
  role: CastRole
  seat: number | null
  displayName: string
}

/** Coordination preferences owned by the scene, not by a run. */
export interface ScenePrefs {
  reviewGate: boolean
  escalate: boolean
  inject: boolean
  showLinks: boolean
  light: LightPreset
  motion: MotionTier
}

export interface SceneConfig {
  cast: CastMember[]
  prefs: ScenePrefs
}

export interface Scene {
  id: string
  name: string
  template: SceneTemplate
  config: SceneConfig
  createdAt: number
  updatedAt: number
}

interface SceneFile {
  version: 1
  scenes: Scene[]
}

const MAX_NAME = 80
const MAX_CAST = 24
/** One seat per template, so two agents cannot stand in the same chair. */
export const SEATS: Record<SceneTemplate, number> = { office: 9, warroom: 8, carrier: 12 }

export const DEFAULT_PREFS: ScenePrefs = {
  reviewGate: true,
  escalate: true,
  inject: true,
  showLinks: true,
  light: 'auto',
  motion: 'calm',
}

function text(value: unknown, field: string, max = MAX_NAME): string {
  const out = String(value ?? '').trim()
  if (!out) throw new Error(`${field} is required`)
  if (out.length > max) throw new Error(`${field} is longer than ${max} characters`)
  return out
}

function oneOf<T extends string>(value: unknown, allowed: readonly T[], field: string, fallback?: T): T {
  if (value === undefined && fallback !== undefined) return fallback
  if (typeof value !== 'string' || !(allowed as readonly string[]).includes(value)) {
    throw new Error(`${field} must be one of ${allowed.join(', ')}`)
  }
  return value as T
}

function bool(value: unknown, field: string, fallback: boolean): boolean {
  return typeof value === 'boolean' ? value : fallback
}

/** Normalize one cast entry; rejects duplicate seats and unknown roles. */
export function normalizeCast(input: unknown, template: SceneTemplate, seats = new Set<number>()): CastMember[] {
  if (input === undefined) return []
  if (!Array.isArray(input)) throw new Error('cast must be an array')
  if (input.length > MAX_CAST) throw new Error(`cast holds more than ${MAX_CAST} agents`)
  const out: CastMember[] = []
  const seen = new Set<string>()
  for (const item of input) {
    if (item === null || typeof item !== 'object') throw new Error('each cast member must be an object')
    const raw = item as Record<string, unknown>
    const agentId = text(raw.agentId, 'cast.agentId', 200)
    if (seen.has(agentId)) throw new Error(`cast lists ${agentId} twice`)
    seen.add(agentId)
    const seatRaw = raw.seat
    let seat: number | null = null
    if (seatRaw !== undefined && seatRaw !== null) {
      if (!Number.isInteger(seatRaw) || (seatRaw as number) < 0) throw new Error('cast.seat must be a non-negative integer')
      seat = seatRaw as number
      if (seat >= SEATS[template]) throw new Error(`cast.seat must be below ${SEATS[template]} for the ${template} template`)
      if (seats.has(seat)) throw new Error(`seat ${seat} is taken`)
      seats.add(seat)
    }
    out.push({
      agentId,
      role: oneOf(raw.role, CAST_ROLES, 'cast.role', 'worker'),
      seat,
      displayName: String(raw.displayName ?? '').trim().slice(0, MAX_NAME),
    })
  }
  return out
}

/** Merge a prefs patch over the current values, validating every member. */
export function normalizePrefs(input: unknown, base: ScenePrefs = DEFAULT_PREFS): ScenePrefs {
  const raw = (input ?? {}) as Record<string, unknown>
  if (input !== undefined && (input === null || typeof input !== 'object' || Array.isArray(input))) {
    throw new Error('prefs must be an object')
  }
  return {
    reviewGate: bool(raw.reviewGate, 'prefs.reviewGate', base.reviewGate),
    escalate: bool(raw.escalate, 'prefs.escalate', base.escalate),
    inject: bool(raw.inject, 'prefs.inject', base.inject),
    showLinks: bool(raw.showLinks, 'prefs.showLinks', base.showLinks),
    light: oneOf(raw.light, LIGHT_PRESETS, 'prefs.light', base.light),
    motion: oneOf(raw.motion, MOTION_TIERS, 'prefs.motion', base.motion),
  }
}

function slug(name: string, seq: number): string {
  const stem = name.toLowerCase().replace(/[^a-z0-9\u4e00-\u9fa5]+/g, '-').replace(/^-|-$/g, '').slice(0, 24)
  return `${stem || 'scene'}-${seq}`
}

/** JSON-backed scene list with one writer and an atomic replace. */
export class SceneStore {
  readonly file: string
  private loading: Promise<void> | null = null
  private data: SceneFile = { version: 1, scenes: [] }
  private writeChain: Promise<void> = Promise.resolve()

  constructor(readonly dir: string) {
    this.file = join(dir, 'scenes.json')
  }

  private async ensure(): Promise<void> {
    if (!this.loading) {
      this.loading = (async () => {
        await mkdir(this.dir, { recursive: true })
        const raw = await readJson<Partial<SceneFile>>(this.file, {})
        this.data = { version: 1, scenes: Array.isArray(raw.scenes) ? raw.scenes : [] }
      })()
    }
    await this.loading
  }

  private async persist(): Promise<void> {
    const body = JSON.stringify(this.data, null, 2)
    this.writeChain = this.writeChain.then(() => writeJsonAtomic(this.file, JSON.parse(body)))
    await this.writeChain
  }

  private find(id: string): Scene {
    const scene = this.data.scenes.find((entry) => entry.id === id)
    if (!scene) throw new Error(`scene not found: ${id}`)
    return scene
  }

  /** Every scene, most recently updated first. */
  async list(): Promise<Scene[]> {
    await this.ensure()
    return [...this.data.scenes].sort((a, b) => b.updatedAt - a.updatedAt)
  }

  /** One scene by id. */
  async get(id: string): Promise<Scene> {
    await this.ensure()
    return this.find(id)
  }

  /** Create a scene from a template; the cast starts empty and is filled live. */
  async create(input: { name: unknown; template?: unknown; prefs?: unknown }): Promise<Scene> {
    await this.ensure()
    const name = text(input.name, 'name')
    const template = oneOf(input.template, SCENE_TEMPLATES, 'template', 'office')
    const at = Date.now()
    const scene: Scene = {
      id: slug(name, this.data.scenes.length + 1),
      name,
      template,
      config: { cast: [], prefs: normalizePrefs(input.prefs) },
      createdAt: at,
      updatedAt: at,
    }
    if (this.data.scenes.some((entry) => entry.id === scene.id)) scene.id = `${scene.id}-${at.toString(36)}`
    this.data.scenes.push(scene)
    await this.persist()
    return scene
  }

  /**
   * Update one scene. A template change re-validates the seats it already held,
   * so shrinking the room never leaves an agent floating outside it.
   */
  async update(id: string, patch: { name?: unknown; template?: unknown; cast?: unknown; prefs?: unknown }): Promise<Scene> {
    await this.ensure()
    const scene = this.find(id)
    if (patch.name !== undefined) scene.name = text(patch.name, 'name')
    if (patch.template !== undefined) scene.template = oneOf(patch.template, SCENE_TEMPLATES, 'template')
    if (patch.cast !== undefined) scene.config.cast = normalizeCast(patch.cast, scene.template)
    else if (patch.template !== undefined) scene.config.cast = normalizeCast(scene.config.cast, scene.template)
    if (patch.prefs !== undefined) scene.config.prefs = normalizePrefs(patch.prefs, scene.config.prefs)
    scene.updatedAt = Date.now()
    await this.persist()
    return scene
  }

  /** Remove one scene; the scenes it never owned (agents) are untouched. */
  async remove(id: string): Promise<{ removed: boolean }> {
    await this.ensure()
    const before = this.data.scenes.length
    this.data.scenes = this.data.scenes.filter((entry) => entry.id !== id)
    if (this.data.scenes.length === before) throw new Error(`scene not found: ${id}`)
    await this.persist()
    return { removed: true }
  }

  /** Copy one scene under a new name; seats and preferences come along. */
  async duplicate(id: string, name?: unknown): Promise<Scene> {
    await this.ensure()
    const source = this.find(id)
    const at = Date.now()
    const label = name === undefined ? `${source.name} 副本` : text(name, 'name')
    const copy: Scene = {
      id: `${source.id}-copy-${at.toString(36)}`,
      name: label,
      template: source.template,
      config: { cast: source.config.cast.map((member) => ({ ...member })), prefs: { ...source.config.prefs } },
      createdAt: at,
      updatedAt: at,
    }
    this.data.scenes.push(copy)
    await this.persist()
    return copy
  }

  /** Export one scene as JSON plus a human-readable cast summary. */
  async export(id: string): Promise<{ scene: Scene; markdown: string }> {
    await this.ensure()
    const scene = this.find(id)
    const lines = [
      `# 场景：${scene.name}`,
      '',
      `- 模板：${scene.template}`,
      `- 座位数：${SEATS[scene.template]}`,
      `- 灯光：${scene.config.prefs.light} · 动作：${scene.config.prefs.motion}`,
      `- review gate：${scene.config.prefs.reviewGate ? '开' : '关'} · escalate：${scene.config.prefs.escalate ? '开' : '关'} · inject：${scene.config.prefs.inject ? '开' : '关'}`,
      '',
      '## 阵容',
      '',
      ...(scene.config.cast.length === 0
        ? ['（空）']
        : scene.config.cast.map((member) => `- ${member.displayName || member.agentId} · ${member.role} · 座位 ${member.seat ?? '自动'}`)),
      '',
    ]
    return { scene, markdown: lines.join('\n') }
  }
}

/** Which seats a template offers, for the editor and the client stage. */
export function seatCount(template: SceneTemplate): number {
  return SEATS[template]
}
