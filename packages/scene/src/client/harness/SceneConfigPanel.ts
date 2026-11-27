/**
 * Motion preference the vendored 3D stages read.
 *
 * Trimmed from `spin-cockpit-harness/src/office/SceneConfigPanel.tsx`: only the
 * shape the scenes consume is kept, because the panel's own controls live in
 * this bundle.
 */

export type SceneMotionTier = 'calm' | 'full' | 'off'

export interface SceneMotion {
  tier: SceneMotionTier
  walk: number
  /** Reduced motion (OS preference) — the scenes stop idle drift. */
  reduced?: boolean
}

export const DEFAULT_MOTION: SceneMotion = { tier: 'calm', walk: 900 }

export function motionOf(tier: SceneMotionTier, reduced = false): SceneMotion {
  return { tier, walk: tier === 'full' ? 900 : tier === 'calm' ? 620 : 0, reduced }
}
