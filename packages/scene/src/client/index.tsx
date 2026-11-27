/**
 * Browser face of the scene bundle.
 *
 * The scene is a **Cockpit tab**, not a second product: this bundle registers
 * one component into the `cockpit.scene` child slot that `spin-cockpit-ui`
 * declares on its main panel. Neither package imports the other, and a
 * composition without this bundle simply shows the tab's empty state.
 *
 * `openSession` reaches the panel through the registration's `inject` face, so
 * the panel never holds `ctx` and keeps working when the workspace plugin is
 * absent (the button then does not render).
 */

import { ScenePanel } from './ScenePanel.js'

export const inject = ['slots']

export function apply(ctx: any): void {
  ctx.slots.inject('cockpit.scene', () => ctx.slots.register(
    {
      name: 'cockpit.scene',
      inject: () => ({
        openSession: (id: string) => {
          const workspace = ctx.uiWorkspace
          if (typeof workspace?.openSession === 'function') workspace.openSession(id)
        },
      }),
    },
    ScenePanel,
  ))
}
