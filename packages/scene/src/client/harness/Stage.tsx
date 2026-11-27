/**
 * Mount the vendored Harness stages for one template.
 *
 * - office  → the illustrated isometric workbench (SVG/CSS, no WebGL)
 * - warroom → `WarRoom3D` (three.js)
 * - carrier → `Carrier3D` (three.js)
 *
 * The stylesheet is injected once per document under `.cps`, and the office
 * stage is a fixed 1340×540 canvas scaled with `zoom: var(--k)` — the same
 * fitting rule the harness uses.
 */

import { useEffect, useMemo, useRef, useState } from 'react'
import { OfficeStage } from './OfficeStage.js'
import { WarRoom3D } from './WarRoom3D.js'
import { Carrier3D } from './Carrier3D.js'
import { HARNESS_CSS } from './styles.js'
import { toModel } from './toModel.js'
import { motionOf } from './SceneConfigPanel.js'
import type { StageAgent } from '../roster.js'

const STYLE_ID = 'cockpit-scene-harness'

function ensureStyles(): void {
  if (typeof document === 'undefined') return
  if (document.getElementById(STYLE_ID)) return
  const style = document.createElement('style')
  style.id = STYLE_ID
  style.textContent = HARNESS_CSS
  document.head.appendChild(style)
}

export type Template = 'office' | 'warroom' | 'carrier'

export function HarnessStage(props: {
  template: Template
  agents: readonly StageAgent[]
  selected: string
  onSelect: (id: string) => void
  light: 'auto' | 'dawn' | 'day' | 'dusk' | 'night'
  motion: 'calm' | 'full' | 'off'
}) {
  ensureStyles()
  const hostRef = useRef<HTMLDivElement | null>(null)
  const [scale, setScale] = useState(0.5)
  const [now, setNow] = useState(() => Date.now())
  const [hostMode, setHostMode] = useState<'light' | 'dark'>(() => (
    typeof window !== 'undefined' && window.matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light'
  ))
  const [reduced, setReduced] = useState(false)

  // Host theme: the vendored stages read `document.documentElement.dataset.mode`.
  // dsh has no such attribute, so this bundle owns it (nothing else consumes it).
  useEffect(() => {
    const query = window.matchMedia('(prefers-color-scheme: dark)')
    const apply = () => setHostMode(query.matches ? 'dark' : 'light')
    apply()
    query.addEventListener('change', apply)
    return () => query.removeEventListener('change', apply)
  }, [])

  useEffect(() => {
    const query = window.matchMedia('(prefers-reduced-motion: reduce)')
    const apply = () => setReduced(query.matches)
    apply()
    query.addEventListener('change', apply)
    return () => query.removeEventListener('change', apply)
  }, [])

  // A one-second clock is enough: the stages only print a clock and run times.
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 1000)
    return () => clearInterval(timer)
  }, [])

  // Office is a fixed 1340×540 canvas; fit it to the panel width.
  useEffect(() => {
    const host = hostRef.current
    if (!host) return
    const fit = () => {
      const width = host.clientWidth || 640
      const height = host.clientHeight || 400
      // The office stage is a fixed 1340×540 canvas; fit the smaller axis so a
      // short panel shrinks it instead of clipping the bottom row of desks.
      setScale(Math.max(0.2, Math.min(1, width / 1340, height / 540)))
    }
    fit()
    const observer = new ResizeObserver(fit)
    observer.observe(host)
    return () => observer.disconnect()
  }, [props.template])

  const mode: 'light' | 'dark' = props.light === 'auto'
    ? hostMode
    : props.light === 'dawn' || props.light === 'day' ? 'light' : 'dark'

  // Rebuild the projection at most once a minute: the stages print a clock, but
  // nothing else in the model needs a per-second identity change.
  const minute = Math.floor(now / 60_000)
  const model = useMemo(
    () => toModel({ agents: props.agents, template: props.template }, now),
    [props.agents, props.template, minute],
  )
  const motion = motionOf(props.motion, reduced)

  if (props.template === 'office') {
    return (
      <div
        className="cps"
        data-mode={mode}
        style={{ position: 'relative', flex: '1 1 auto', minHeight: 0, display: 'flex', background: 'transparent' }}
      >
        {/* `.offp` paints the harness page canvas; the panel supplies its own surface. */}
        <div ref={hostRef} className="offp" style={{ position: 'relative', flex: '1 1 auto', minHeight: 0, overflow: 'hidden', display: 'flex', alignItems: 'center', justifyContent: 'center', background: 'transparent' }}>
          <div className="stage-fit" style={{ ['--k' as string]: String(scale) }}>
            <OfficeStage
              model={model}
              now={now}
              selectedId={props.selected || null}
              onSelect={props.onSelect}
              /* `auto` follows the host theme, so the phase must follow that theme
                 too — a dark host with a 14:00 daylight stage reads as a bug. */
              light={props.light === 'auto' ? (mode === 'dark' ? 'night' : 'day') : props.light}
              showLabels
              interactive
            />
          </div>
        </div>
      </div>
    )
  }

  return (
    <div className="cps" data-mode={mode} style={{ position: 'relative', flex: '1 1 auto', minHeight: 0, display: 'flex' }}>
      <div ref={hostRef} className="offp" style={{ position: 'relative', flex: '1 1 auto', minHeight: 0, borderRadius: 14, overflow: 'hidden', background: 'transparent' }}>
      {props.template === 'warroom' ? (
        <WarRoom3D
          model={model}
          now={now}
          selectedId={props.selected || null}
          onSelect={props.onSelect}
          motion={motion}
          reduced={reduced}
          theme={mode}
        />
      ) : (
        <Carrier3D
          model={model}
          now={now}
          selectedId={props.selected || null}
          onSelect={props.onSelect}
          motion={motion}
          reduced={reduced}
          theme={mode}
        />
      )}
      </div>
    </div>
  )
}
