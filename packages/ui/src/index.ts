/**
 * Host face of the Cockpit UI bundle.
 *
 * The browser half cannot call Cordis tools, so this row exposes one JSON
 * surface under `/cockpit-api`: reads over the same stores the tool bundles
 * write, human review actions for the pending queues, and a change stream so
 * an open view follows agent activity. It owns no domain rules of its own —
 * every call lands in the package that owns that invariant.
 */

import { KnowledgeStore } from 'spin-cockpit-knowledge/store'
import { MemoryStore } from 'spin-cockpit-memory/store'
import { PersonaStore } from 'spin-cockpit-persona/store'
import { WikiStore } from 'spin-cockpit-wiki/store'
import { Config, resolveDirs, withDefaults } from './config.js'
import type { Config as ConfigShape } from './config.js'
import { EventHub } from './events.js'
import { createRouter } from './router.js'

export { Config }
export type { Config as CockpitUiConfig } from './config.js'

export const name = 'cockpit-ui'
export const inject = ['webServer']

/** Mount the read surface, the review actions, and the change stream. */
export function apply(ctx: any, partial?: Partial<ConfigShape>): void {
  const config = withDefaults(partial)
  const dirs = resolveDirs(config)
  const wiki = new WikiStore(dirs.wiki)
  const knowledge = new KnowledgeStore(dirs.knowledge)
  const memory = new MemoryStore(dirs.memory)
  const persona = new PersonaStore(dirs.persona)
  const events = new EventHub(config.heartbeatMs)
  const handle = createRouter({
    stores: { wiki, knowledge, memory, persona },
    events,
    maxBodyBytes: config.maxBodyBytes,
  })

  ctx.effect(() => ctx.webServer.register({
    kind: 'prefix',
    path: '/cockpit-api',
    auth: 'required',
    handler: handle,
  }), 'cockpit-ui: /cockpit-api')

  ctx.effect(() => () => {
    events.close()
    knowledge.close()
    memory.close()
    persona.close()
  }, 'cockpit-ui: stores')
}
