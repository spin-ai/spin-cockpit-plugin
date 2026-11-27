/**
 * Host face of the scene bundle.
 *
 * The 3D panel is a browser plugin, so the only thing the host owns is scene
 * persistence: a JSON file under the configured data directory, one route
 * surface under `/cockpit-scene`, and a `Config` that keeps deployment paths
 * out of the source. Agents are never stored here — the client resolves them
 * from the live session list.
 */

import { homedir } from 'node:os'
import { join } from 'node:path'
import type { IncomingMessage, ServerResponse } from 'node:http'
import z from '@deepseek-ai/schemastery'
import { HttpError, choice, expandPath, fail, flag, optional, readJsonBody, send, text } from 'spin-cockpit-shared'
import { CAST_ROLES, LIGHT_PRESETS, MOTION_TIERS, SCENE_TEMPLATES, SceneStore, seatCount } from './scenes.js'

export const name = 'cockpit-scene'
export const inject = ['webServer']

export interface Config {
  /** Directory holding `scenes.json`. Empty follows `~/.dsh/cockpit-plugin/scene`. */
  dataDir: string
  /** Largest accepted JSON request body, in bytes. */
  maxBodyBytes: number
}

export const Config: z<Config> = z.object({
  dataDir: z.string().default(''),
  maxBodyBytes: z.natural().default(200_000),
})

/**
 * Scene change notifications.
 *
 * Two browser windows (or a panel plus a script) can edit the same scene; the
 * list would otherwise only refresh when someone pressed 刷新. The stream
 * carries `{action, id}` and no scene body, so nothing but identifiers leaves
 * the configured data directory.
 */
class SceneEvents {
  private readonly clients = new Set<ServerResponse>()

  attach(res: ServerResponse): void {
    res.writeHead(200, {
      'content-type': 'text/event-stream; charset=utf-8',
      'cache-control': 'no-store, no-transform',
      connection: 'keep-alive',
      'x-accel-buffering': 'no',
    })
    res.write(': cockpit-scene events\n\n')
    this.clients.add(res)
    res.on('close', () => this.clients.delete(res))
  }

  emit(action: string, id = ''): void {
    const frame = `event: change\ndata: ${JSON.stringify({ action, id, at: Date.now() })}\n\n`
    for (const client of this.clients) client.write(frame)
  }

  close(): void {
    for (const client of this.clients) client.end()
    this.clients.clear()
  }
}

function resolveDir(config: Partial<Config> | undefined): string {
  const root = String(config?.dataDir ?? '').trim()
  return root ? expandPath(root) : join(homedir(), '.dsh', 'cockpit-plugin', 'scene')
}

async function route(
  store: SceneStore,
  req: IncomingMessage,
  maxBodyBytes: number,
  events: SceneEvents,
): Promise<unknown> {
  const url = new URL(req.url || '/', 'http://localhost')
  const path = url.pathname.replace(/^\/cockpit-scene\/?/, '').replace(/^\/+/, '').replace(/\/+$/, '')
  const method = (req.method || 'GET').toUpperCase()
  const query = (key: string): string | undefined => {
    const value = url.searchParams.get(key)
    return value && value.trim() ? value.trim() : undefined
  }

  if (method === 'GET') {
    if (path === '' || path === 'scenes') {
      return { scenes: await store.list(), seats: { office: seatCount('office'), warroom: seatCount('warroom'), carrier: seatCount('carrier') } }
    }
    if (path === 'scene') {
      const id = query('id')
      if (!id) throw new HttpError(400, 'id is required')
      return { scene: await store.get(id) }
    }
    if (path === 'schema') {
      return { templates: SCENE_TEMPLATES, roles: CAST_ROLES, lights: LIGHT_PRESETS, motion: MOTION_TIERS, seats: { office: seatCount('office'), warroom: seatCount('warroom'), carrier: seatCount('carrier') } }
    }
    throw new HttpError(404, `not found: ${path}`)
  }

  if (method !== 'POST') throw new HttpError(405, `method ${method} is not allowed`)

  const body = await readJsonBody(req, maxBodyBytes)
  const result = await mutate(store, path, body)
  events.emit(path.replace('scenes/', ''), typeof body.id === 'string' ? body.id : '')
  return result
}

/** The POST table; every branch answers the value the client needs back. */
async function mutate(store: SceneStore, path: string, body: Record<string, unknown>): Promise<unknown> {
  switch (path) {
    case 'scenes/create':
      return { scene: await store.create({ name: text(body, 'name'), template: optional(body, 'template'), prefs: body.prefs }) }
    case 'scenes/update':
      return { scene: await store.update(text(body, 'id'), { name: body.name, template: body.template, cast: body.cast, prefs: body.prefs }) }
    case 'scenes/delete':
      return await store.remove(text(body, 'id'))
    case 'scenes/duplicate':
      return { scene: await store.duplicate(text(body, 'id'), body.name) }
    case 'scenes/export':
      return await store.export(text(body, 'id'))
    case 'scenes/cast': {
      const id = text(body, 'id')
      const scene = await store.get(id)
      const template = body.template === undefined ? scene.template : choice(body, 'template', SCENE_TEMPLATES)
      const role = body.role === undefined ? 'worker' : choice(body, 'role', CAST_ROLES)
      const seat = body.seat === undefined || body.seat === null ? null : Number(body.seat)
      const displayName = optional(body, 'displayName') ?? ''
      const cast = scene.config.cast.filter((member) => member.agentId !== text(body, 'agentId'))
      cast.push({ agentId: text(body, 'agentId'), role, seat: Number.isInteger(seat) ? seat : null, displayName })
      return { scene: await store.update(id, { template, cast }) }
    }
    case 'scenes/prefs':
      return { scene: await store.update(text(body, 'id'), { prefs: body.prefs }) }
    case 'scenes/reset': {
      const id = text(body, 'id')
      return { scene: await store.update(id, { cast: [], prefs: { reviewGate: true, escalate: true, inject: true, showLinks: true, light: 'auto', motion: flag(body, 'motionDefault', true) ? 'calm' : 'off' } }) }
    }
    default:
      throw new HttpError(404, `not found: ${path}`)
  }
}

export function apply(ctx: any, partial?: Partial<Config>): void {
  const config = { dataDir: '', maxBodyBytes: 200_000, ...(partial ?? {}) }
  const store = new SceneStore(resolveDir(config))
  const events = new SceneEvents()
  ctx.effect(() => ctx.webServer.register({
    kind: 'prefix',
    path: '/cockpit-scene',
    auth: 'required',
    handler: async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
      try {
        const url = new URL(req.url || '/', 'http://localhost')
        if ((req.method || 'GET').toUpperCase() === 'GET' && url.pathname.replace(/^\/cockpit-scene\/?/, '') === 'events') {
          events.attach(res)
          return
        }
        send(res, await route(store, req, Number(config.maxBodyBytes) || 200_000, events))
      } catch (error) {
        fail(res, error instanceof HttpError ? error : Object.assign(new HttpError(400, String((error as Error)?.message || error)), { status: 400 }))
      }
    },
  }), 'cockpit-scene: /cockpit-scene')

  ctx.effect(() => () => events.close(), 'cockpit-scene: events')
}
