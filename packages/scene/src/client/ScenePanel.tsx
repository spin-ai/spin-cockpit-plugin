/**
 * The scene panel: a gallery of coordination scenes, a real 3D stage, the
 * lighting controls, and the execution tab that binds live agents to seats.
 *
 * Split of responsibilities mirrors Cockpit Harness: the *scene* owns the
 * template, the seats, the lighting and the coordination switches; the *cast*
 * is resolved from the host's session list on every render, so nothing here
 * duplicates conversation state or goes stale about who is running.
 */

import { useEffect, useMemo, useRef, useState } from 'react'
import type { ReactNode } from 'react'
import { t } from './copy.js'
import { Button, Checkbox, Icon, Menu, MenuItemButton, Pill, SegmentedTabs, Switch, Tag, TextShimmer } from './primitives.js'
import { buildRoster, stageAgent, summarize } from './roster.js'
import type { RosterMember } from './roster.js'
import { HarnessStage } from './harness/Stage.js'

type Template = 'office' | 'warroom' | 'carrier'
type Role = 'lead' | 'worker' | 'reviewer'
type Light = 'auto' | 'dawn' | 'day' | 'dusk' | 'night'
type Motion = 'calm' | 'full' | 'off'
type Tab = 'gallery' | 'live' | 'execution'

interface Prefs {
  reviewGate: boolean
  escalate: boolean
  inject: boolean
  showLinks: boolean
  light: Light
  motion: Motion
}

interface CastMember {
  agentId: string
  role: Role
  seat: number | null
  displayName: string
}

interface Scene {
  id: string
  name: string
  template: Template
  config: { cast: CastMember[]; prefs: Prefs }
  createdAt: number
  updatedAt: number
}

const TEMPLATES: readonly Template[] = ['office', 'warroom', 'carrier']
const ROLES: readonly Role[] = ['lead', 'worker', 'reviewer']
const LIGHTS: readonly Light[] = ['auto', 'dawn', 'day', 'dusk', 'night']
const MOTIONS: readonly Motion[] = ['calm', 'full', 'off']
const SEATS: Record<Template, number> = { office: 9, warroom: 8, carrier: 12 }

/** Small, failure-tolerant preference storage: this panel is a view, not state. */
function readStored(key: string, fallback: string): string {
  try {
    return window.localStorage.getItem(`cockpit.${key}`) ?? fallback
  } catch {
    return fallback
  }
}

function writeStored(key: string, value: string): void {
  try {
    if (value) window.localStorage.setItem(`cockpit.${key}`, value)
    else window.localStorage.removeItem(`cockpit.${key}`)
  } catch {
    /* private mode or a sandboxed frame: preferences are optional */
  }
}

/** Seated members first, in seat order; auto seats keep their insertion order. */
function orderedCast(cast: readonly CastMember[]): CastMember[] {
  const seated = cast.filter((member) => member.seat !== null).sort((a, b) => (a.seat ?? 0) - (b.seat ?? 0))
  const auto = cast.filter((member) => member.seat === null)
  return [...seated, ...auto]
}

/** Clamp a stored pane width; the layout never trusts localStorage. */
function clampWidth(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, Math.round(value)))
}

function usePaneWidth(key: string, fallback: number, min: number, max: number) {
  const [width, setWidth] = useState(() => clampWidth(Number(readStored(key, String(fallback))) || fallback, min, max))
  useEffect(() => { writeStored(key, String(width)) }, [key, width])
  return [width, (next: number) => setWidth(clampWidth(next, min, max))] as const
}

/** A vertical drag handle for a two-pane split: pointer, keyboard, and a11y. */
function SplitHandle(props: {
  value: number
  onChange: (next: number) => void
  min: number
  max: number
  /** `left` means dragging right grows the pane on the left. */
  side: 'left' | 'right'
  label: string
  onDragChange?: (dragging: boolean) => void
}) {
  const start = useRef<{ x: number; value: number } | null>(null)
  const [hover, setHover] = useState(false)
  const step = (delta: number) => props.onChange(props.value + (props.side === 'right' ? -delta : delta))
  return (
    <div
      role="separator"
      aria-orientation="vertical"
      aria-label={props.label}
      aria-valuenow={props.value}
      aria-valuemin={props.min}
      aria-valuemax={props.max}
      tabIndex={0}
      onPointerDown={(event) => {
        event.preventDefault()
        event.currentTarget.setPointerCapture(event.pointerId)
        start.current = { x: event.clientX, value: props.value }
        props.onDragChange?.(true)
      }}
      onPointerMove={(event) => {
        if (!start.current) return
        const delta = event.clientX - start.current.x
        props.onChange(start.current.value + (props.side === 'right' ? -delta : delta))
      }}
      onPointerUp={(event) => {
        if (event.currentTarget.hasPointerCapture(event.pointerId)) event.currentTarget.releasePointerCapture(event.pointerId)
        start.current = null
        props.onDragChange?.(false)
      }}
      onPointerCancel={() => { start.current = null; props.onDragChange?.(false) }}
      onPointerEnter={() => setHover(true)}
      onPointerLeave={() => setHover(false)}
      onDoubleClick={() => props.onChange(props.min)}
      onKeyDown={(event) => {
        if (event.key === 'ArrowLeft') { s_step(event) }
        if (event.key === 'ArrowRight') { s_step(event) }
        if (event.key === 'Home') { props.onChange(props.min); event.preventDefault() }
        if (event.key === 'End') { props.onChange(props.max); event.preventDefault() }
        function s_step(e: React.KeyboardEvent) { e.preventDefault(); step(e.key === 'ArrowLeft' ? -16 : 16) }
      }}
      style={{
        flex: '0 0 6px',
        alignSelf: 'stretch',
        cursor: 'col-resize',
        borderRadius: 3,
        // Always show a hairline so the split is discoverable, thicken on hover/drag.
        background: hover || start.current
          ? 'linear-gradient(90deg, transparent 0 2px, var(--dsw-accent, rgba(77,107,254,0.8)) 2px 4px, transparent 4px 6px)'
          : 'linear-gradient(90deg, transparent 0 2px, var(--dsw-border-subtle, rgba(127,127,127,0.28)) 2px 4px, transparent 4px 6px)',
        transition: 'background 120ms ease',
        touchAction: 'none',
      }}
    />
  )
}

const layout = {
  page: { display: 'flex', flexDirection: 'column', height: '100%', minHeight: 0, gap: 12, padding: '18px 22px 0' } as const,
  header: { display: 'flex', alignItems: 'flex-start', gap: 12, flexWrap: 'wrap' as const } as const,
  headerCopy: { display: 'flex', flexDirection: 'column' as const, gap: 2, minWidth: 0, flex: '1 1 auto' } as const,
  kicker: { color: 'var(--dsw-text-tertiary, rgba(127,127,127,0.9))', fontSize: 11.5, letterSpacing: '0.04em', textTransform: 'uppercase' as const } as const,
  title: { margin: 0, fontSize: 19, fontWeight: 600, lineHeight: 1.25 } as const,
  subtitle: { display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' as const, color: 'var(--dsw-text-secondary, rgba(127,127,127,0.95))', fontSize: 12 } as const,
  actions: { display: 'flex', alignItems: 'center', gap: 6, marginLeft: 'auto' } as const,
  tabs: { display: 'flex', alignItems: 'center', gap: 8, borderBottom: '1px solid var(--dsw-border-subtle, rgba(127,127,127,0.2))' } as const,
  body: { display: 'flex', flexDirection: 'column' as const, flex: '1 1 auto', minHeight: 0, paddingBottom: 18, overflow: 'auto' } as const,
  toolbar: { display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' as const, padding: '10px 0' } as const,
  muted: { color: 'var(--dsw-text-tertiary, rgba(127,127,127,0.9))', fontSize: 12 } as const,
  danger: { color: 'var(--dsw-color-danger, #dc2626)', fontSize: 12 } as const,
  grid: { display: 'grid', gridTemplateColumns: 'repeat(auto-fill, minmax(230px, 1fr))', gap: 12, padding: '12px 0' } as const,
  card: { display: 'flex', flexDirection: 'column' as const, gap: 8, border: '1px solid var(--dsw-border-subtle, rgba(127,127,127,0.22))', borderRadius: 12, padding: 12 } as const,
  input: { padding: '6px 8px', borderRadius: 6, border: '1px solid var(--dsw-border-subtle, rgba(127,127,127,0.28))', background: 'transparent', color: 'inherit', font: 'inherit' } as const,
  stage: { position: 'relative' as const, flex: '1 1 auto', minHeight: 380, border: '1px solid var(--dsw-border-subtle, rgba(127,127,127,0.22))', borderRadius: 12, overflow: 'hidden' } as const,
  canvas: { display: 'block', width: '100%', height: '100%' } as const,
  liveSplit: { display: 'flex', gap: 12, flex: '1 1 auto', minHeight: 0 } as const,
  side: { flex: '0 0 280px', display: 'flex', flexDirection: 'column' as const, gap: 8 } as const,
  row: { display: 'flex', alignItems: 'center', gap: 8, padding: '6px 8px', borderRadius: 8 } as const,
}

async function api<T>(path: string, body?: Record<string, unknown>): Promise<T> {
  const response = await fetch(`/cockpit-scene/${path}`, body === undefined
    ? { credentials: 'same-origin' }
    : { method: 'POST', credentials: 'same-origin', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) })
  const data = await response.json().catch(() => ({}))
  if (!response.ok) {
    // A 404 here means the host never mounted this bundle — the profile was
    // edited after the process started. Say so instead of echoing "HTTP 404".
    if (response.status === 404) throw new Error(t('error.notLoaded'))
    throw new Error(String((data as { error?: string })?.error || `HTTP ${response.status}`))
  }
  return data as T
}

const ACTIVITY_TONE: Record<string, 'success' | 'info' | 'warning' | 'neutral' | 'quiet'> = {
  working: 'success',
  waiting: 'info',
  blocked: 'warning',
  idle: 'neutral',
  away: 'quiet',
}

function activityTone(activity: string | undefined): 'success' | 'info' | 'warning' | 'neutral' | 'quiet' {
  return ACTIVITY_TONE[activity ?? 'away'] ?? 'neutral'
}

function activityColor(activity: string | undefined): string {
  if (activity === 'working') return 'var(--dsw-color-success, #16a34a)'
  if (activity === 'waiting') return 'var(--dsw-color-info, #38bdf8)'
  if (activity === 'blocked') return 'var(--dsw-color-warning, #d97706)'
  if (activity === 'idle') return 'var(--dsw-text-tertiary, #6b7280)'
  return 'var(--dsw-text-quaternary, #4b5563)'
}

function when(value: unknown): string {
  const at = Number(value)
  if (!Number.isFinite(at) || at <= 0) return '—'
  return new Date(at).toLocaleString(undefined, { month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' })
}

/** One isometric cover per template, drawn as flat SVG so the gallery needs no WebGL. */
function Cover(props: { template: Template }) {
  // Each template gets its own hue so a wall of cards is scannable, and the
  // gradient is strong enough to read on both host themes.
  const hue = props.template === 'office'
    ? { from: 'rgba(255,178,106,0.55)', to: 'rgba(255,178,106,0.12)', line: 'rgba(255,196,140,0.95)' }
    : props.template === 'carrier'
      ? { from: 'rgba(116,164,255,0.5)', to: 'rgba(116,164,255,0.1)', line: 'rgba(158,196,255,0.95)' }
      : { from: 'rgba(148,124,255,0.5)', to: 'rgba(148,124,255,0.1)', line: 'rgba(190,170,255,0.95)' }
  const id = `scene-cover-${props.template}`
  return (
    <svg viewBox="0 0 240 120" width="100%" height="96" role="img" aria-label={t(`template.${props.template}` as 'template.office')}>
      <defs>
        <linearGradient id={id} x1="0" y1="0" x2="0" y2="1">
          <stop offset="0%" stopColor={hue.from} />
          <stop offset="100%" stopColor={hue.to} />
        </linearGradient>
      </defs>
      <rect x="0" y="0" width="240" height="120" rx="10" fill={`url(#${id})`} />
      <g stroke={hue.line} fill="none" strokeWidth="1.6" strokeLinecap="round">
        {props.template === 'office' ? (
          <>
            <path d="M40 84h60v-18H40z" />
            <path d="M100 66h18v-10h-18z" />
            <path d="M140 84h60v-18h-60z" />
            <path d="M138 66h14v-10h-14z" />
            <circle cx="70" cy="92" r="5" />
            <circle cx="170" cy="92" r="5" />
            <path d="M112 92h16" strokeDasharray="4 4" />
          </>
        ) : null}
        {props.template === 'warroom' ? (
          <>
            <ellipse cx="120" cy="74" rx="52" ry="20" />
            <ellipse cx="120" cy="74" rx="30" ry="11" />
            {[0, 1, 2, 3, 4, 5, 6, 7].map((index) => {
              const angle = (index / 8) * Math.PI * 2
              return <circle key={index} cx={120 + Math.sin(angle) * 62} cy={74 + Math.cos(angle) * 24} r="4" />
            })}
            <path d="M120 34v12M120 92v10" strokeDasharray="4 4" />
          </>
        ) : null}
        {props.template === 'carrier' ? (
          <>
            <path d="M30 78h180" />
            <path d="M46 78v-10h16v10M86 78v-10h16v10M126 78v-10h16v10M166 78v-10h16v10" />
            <path d="M30 92h180" strokeDasharray="8 6" />
            <path d="M120 46l14 22h-28z" />
            <circle cx="120" cy="76" r="4" />
          </>
        ) : null}
      </g>
    </svg>
  )
}

/** A small `⋯` menu on a gallery card. */
function CardMenu(props: { label: string; items: Array<{ id: string; label: string; danger?: boolean; onSelect: () => void }> }) {
  const [open, setOpen] = useState(false)
  return (
    <Menu
      open={open}
      onClose={() => setOpen(false)}
      align="end"
      minWidthFromAnchor
      anchor={(
        <Button
          variant="ghost"
          size="sm"
          aria-label={props.label}
          aria-haspopup="menu"
          aria-expanded={open}
          icon={<Icon.Ellipsis />}
          // The card itself is a click target; the menu must not also open the scene.
          onClick={(event) => { event.stopPropagation(); setOpen((value) => !value) }}
        />
      )}
    >
      {props.items.map((item) => (
        <MenuItemButton key={item.id} onSelect={() => { setOpen(false); item.onSelect() }} {...(item.danger ? { danger: true } : {})}>
          {item.label}
        </MenuItemButton>
      ))}
    </Menu>
  )
}

/** The stage: vendored Harness scenes, chosen by template. */
function StageView(props: {
  scene: Scene
  roster: readonly RosterMember[]
  selected: string
  onPick: (id: string) => void
}) {
  const options = props.scene.config.prefs
  const agents = useMemo(
    () => props.scene.config.cast.map((member) => stageAgent(member, props.roster)),
    [props.scene.config.cast, props.roster],
  )
  return (
    <HarnessStage
      template={props.scene.template}
      agents={agents}
      selected={props.selected}
      onSelect={(id) => props.onPick(id)}
      light={options.light}
      motion={options.motion}
    />
  )
}

export function ScenePanel(props: any) {
  const [scenes, setScenes] = useState<Scene[]>([])
  const [activeId, setActiveId] = useState(() => readStored('scene.active', ''))
  const [tab, setTab] = useState<Tab>(() => {
    const stored = readStored('scene.tab', 'gallery')
    return (['gallery', 'live', 'execution'] as const).includes(stored as Tab) ? (stored as Tab) : 'gallery'
  })
  const [rosterQuery, setRosterQuery] = useState('')
  const [sceneQuery, setSceneQuery] = useState('')
  const [sceneSort, setSceneSort] = useState<'updated' | 'name'>('updated')
  const [deleted, setDeleted] = useState<Scene | null>(null)
  const [sideWidth, setSideWidth] = usePaneWidth('scene.side', 300, 220, 560)
  const [execLeft, setExecLeft] = usePaneWidth('scene.exec', 380, 240, 720)
  const [dragging, setDragging] = useState(false)
  const [runningOnly, setRunningOnly] = useState(false)
  const [hintSeen, setHintSeen] = useState(() => readStored('scene.hint', '') === 'seen')
  const [selected, setSelected] = useState('')
  const [creating, setCreating] = useState(false)
  const [name, setName] = useState('')
  const [template, setTemplate] = useState<Template>('office')
  const [renaming, setRenaming] = useState<{ id: string; value: string } | null>(null)
  const [notice, setNotice] = useState('')
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)

  const sessionState = typeof props?.useSessions === 'function'
    ? props.useSessions((state: unknown) => state)
    : null
  const roster = useMemo(() => buildRoster(sessionState as never), [sessionState])

  const active = scenes.find((scene) => scene.id === activeId) ?? scenes[0] ?? null

  const load = async () => {
    setError('')
    try {
      const data = await api<{ scenes: Scene[] }>('scenes')
      const list = data.scenes || []
      setScenes(list)
      // A deleted scene (or another window) may have removed the remembered id.
      setActiveId((current) => (list.some((scene) => scene.id === current) ? current : list[0]?.id ?? ''))
    } catch (reason) {
      setError(String((reason as Error).message || reason))
    }
  }

  useEffect(() => { void load() }, [])

  useEffect(() => {
    if (typeof EventSource === 'undefined') return undefined
    const source = new EventSource('/cockpit-scene/events')
    let pending: ReturnType<typeof setTimeout> | null = null
    const refresh = () => {
      // Coalesce bursts (a cast edit touches several fields) into one reload.
      if (pending) clearTimeout(pending)
      pending = setTimeout(() => { void load() }, 250)
    }
    source.addEventListener('change', refresh)
    return () => {
      if (pending) clearTimeout(pending)
      source.close()
    }
  }, [])

  // The panel reopens where the person left it: same scene, same tab.
  useEffect(() => { writeStored('scene.active', activeId) }, [activeId])
  useEffect(() => { writeStored('scene.tab', tab) }, [tab])

  // The saved notice is a transient acknowledgement, not page state.
  useEffect(() => {
    if (!notice) return undefined
    const timer = setTimeout(() => setNotice(''), 2400)
    return () => clearTimeout(timer)
  }, [notice])

  const run = async (path: string, body: Record<string, unknown>, after?: (result: any) => void) => {
    setBusy(true)
    setError('')
    try {
      const result = await api<any>(path, body)
      after?.(result)
      return result
    } catch (reason) {
      setError(String((reason as Error).message || reason))
      return null
    } finally {
      setBusy(false)
    }
  }

  const create = async () => {
    if (!name.trim()) return
    await run('scenes/create', { name: name.trim(), template }, async (result) => {
      setName('')
      setCreating(false)
      await load()
      setActiveId(result.scene.id)
      setTab('live')
    })
  }

  /** Change a scene's template; seats that the smaller room lacks fall back to auto. */
  const changeTemplate = async (next: Template) => {
    if (!active || next === active.template) return
    const limit = SEATS[next]
    let remapped = 0
    const cast = active.config.cast.map((member) => {
      if (member.seat === null || member.seat < limit) return member
      remapped += 1
      return { ...member, seat: null }
    })
    const result = await run('scenes/update', { id: active.id, template: next, cast }, (value) => {
      setScenes((list) => list.map((scene) => (scene.id === value.scene.id ? value.scene : scene)))
    })
    if (result) setNotice(remapped > 0 ? t('template.remapped', { n: remapped }) : t('saved'))
  }

  /** Delete with one-step undo: the scene JSON is enough to recreate it. */
  const deleteScene = async (scene: Scene) => {
    const result = await run('scenes/delete', { id: scene.id })
    if (!result) return
    if (activeId === scene.id) setActiveId('')
    setDeleted(scene)
    await load()
    setNotice(t('gallery.deleted'))
  }

  const undoDelete = async () => {
    if (!deleted) return
    const created = await run('scenes/create', { name: deleted.name, template: deleted.template }) as { scene: Scene } | null
    if (!created?.scene) return
    await run('scenes/update', { id: created.scene.id, cast: deleted.config.cast, prefs: deleted.config.prefs })
    setDeleted(null)
    await load()
    setActiveId(created.scene.id)
    setNotice(t('gallery.restored'))
  }

  const commitRename = async (id: string, value: string) => {
    const name = value.trim()
    setRenaming(null)
    if (!name) return
    await run('scenes/update', { id, name }, async () => { await load() })
  }

  const savePrefs = async (patch: Partial<Prefs>) => {
    if (!active) return
    const previous = active.config.prefs
    const prefs = { ...previous, ...patch }
    // Optimistic: the switch must not lag behind the pointer.
    setScenes((list) => list.map((scene) => (scene.id === active.id ? { ...scene, config: { ...scene.config, prefs } } : scene)))
    const result = await run('scenes/prefs', { id: active.id, prefs }, (value) => {
      setScenes((list) => list.map((scene) => (scene.id === value.scene.id ? value.scene : scene)))
    })
    if (result) setNotice(t('saved'))
    else setScenes((list) => list.map((scene) => (scene.id === active.id ? { ...scene, config: { ...scene.config, prefs: previous } } : scene)))
  }

  const saveCast = async (cast: CastMember[]) => {
    if (!active) return
    const result = await run('scenes/update', { id: active.id, cast }, (value) => {
      setScenes((list) => list.map((scene) => (scene.id === value.scene.id ? value.scene : scene)))
    })
    if (result) setNotice(t('saved'))
  }

  const addAgent = async (member: RosterMember) => {
    if (!active) return
    const used = new Set(active.config.cast.map((entry) => entry.seat).filter((seat): seat is number => seat !== null))
    let seat: number | null = null
    for (let index = 0; index < SEATS[active.template]; index += 1) {
      if (!used.has(index)) { seat = index; break }
    }
    // A fresh team starts with one lead and workers; a reviewer is a choice the
    // person makes on the execution tab, not something inferred from a session.
    const role: Role = active.config.cast.length === 0 ? 'lead' : 'worker'
    await run('scenes/cast', { id: active.id, agentId: member.id, role, seat, displayName: member.name }, async (result) => {
      setScenes((list) => list.map((scene) => (scene.id === result.scene.id ? result.scene : scene)))
    })
  }

  const autoFill = async () => {
    if (!active) return
    const used = new Set<number>()
    const cast: CastMember[] = active.config.cast.map((member) => {
      if (member.seat !== null) used.add(member.seat)
      return member
    })
    for (const member of roster) {
      if (cast.some((entry) => entry.agentId === member.id)) continue
      let seat: number | null = null
      for (let index = 0; index < SEATS[active.template]; index += 1) {
        if (!used.has(index)) { seat = index; used.add(index); break }
      }
      if (seat === null) break
      cast.push({
        agentId: member.id,
        role: cast.length === 0 ? 'lead' : 'worker',
        seat,
        displayName: member.name,
      })
    }
    await saveCast(cast)
    setNotice(t('saved'))
  }

  /** Import one or more scenes from an exported JSON payload. */
  const importScenes = async (file: File) => {
    setError('')
    let payload: unknown
    try {
      payload = JSON.parse(await file.text())
    } catch {
      setError(t('import.badJson'))
      return
    }
    const items = Array.isArray(payload) ? payload : [payload]
    let imported = 0
    for (const raw of items) {
      if (!raw || typeof raw !== 'object') continue
      const record = raw as Record<string, any>
      // Accept both `{ scene }` (our export) and a bare scene object.
      const scene = record.scene && typeof record.scene === 'object' ? record.scene : record
      const name = typeof scene.name === 'string' ? scene.name.trim() : ''
      if (!name) continue
      const template = (['office', 'warroom', 'carrier'] as const).includes(scene.template) ? scene.template : 'office'
      const created = await run('scenes/create', { name, template }) as { scene: Scene } | null
      if (!created?.scene) break
      const config = scene.config && typeof scene.config === 'object' ? scene.config : {}
      await run('scenes/update', {
        id: created.scene.id,
        ...(Array.isArray(config.cast) ? { cast: config.cast } : {}),
        ...(config.prefs && typeof config.prefs === 'object' ? { prefs: config.prefs } : {}),
      })
      imported += 1
    }
    await load()
    if (imported > 0) setNotice(t('import.done', { n: imported }))
    else setError(t('import.empty'))
  }

  const exportScene = async () => {
    if (!active) return
    const result = await run('scenes/export', { id: active.id })
    if (!result) return
    try {
      await navigator.clipboard.writeText(String(result.markdown || ''))
      setNotice(t('gallery.exported'))
    } catch {
      setError(t('gallery.exportFailed'))
    }
  }

  const shownScenes = useMemo(() => {
    const needle = sceneQuery.trim().toLowerCase()
    const list = scenes.filter((scene) => {
      if (!needle) return true
      return scene.name.toLowerCase().includes(needle)
        || t(`template.${scene.template}` as 'template.office').toLowerCase().includes(needle)
        || scene.template.includes(needle)
    })
    return [...list].sort((a, b) => (sceneSort === 'name' ? a.name.localeCompare(b.name) : b.updatedAt - a.updatedAt))
  }, [scenes, sceneQuery, sceneSort])

  const visibleRoster = roster.filter((member) => {
    if (runningOnly && !member.running) return false
    if (!rosterQuery.trim()) return true
    const needle = rosterQuery.trim().toLowerCase()
    return member.name.toLowerCase().includes(needle) || member.id.toLowerCase().includes(needle)
  })

  const activeCast = active ? orderedCast(active.config.cast) : []
  const selectedMember = active?.config.cast.find((member) => member.agentId === selected) ?? null
  const selectedAgent = selectedMember ? stageAgent(selectedMember, roster) : null
  const selectedLive = roster.find((member) => member.id === selected) ?? null
  const counts = active ? summarize(active.config.cast, roster) : { members: 0, running: 0 }

  return (
    <div style={{ ...layout.page, padding: '8px 0 0' }}>
      <div style={{ ...layout.tabs, gap: 8, alignItems: 'center' }}>
        <SegmentedTabs
          label={t('app')}
          size="sm"
          value={tab}
          onChange={(value) => setTab(value as Tab)}
          items={([
            ['gallery', t('tabs.gallery')],
            ['live', t('tabs.live')],
            ['execution', t('tabs.execution')],
          ] as const).map(([value, label]) => ({ value, label, id: `scene-${value}`, panelId: `scene-panel-${value}` })) as never}
        />
        {active && scenes.length > 1 ? (
          <select
            aria-label={t('app')}
            value={active.id}
            onChange={(event) => { setActiveId(event.target.value); setSelected('') }}
            style={{ ...layout.input, maxWidth: 180 }}
          >
            {scenes.map((scene) => (
              <option key={scene.id} value={scene.id}>{scene.name} · {t(`template.${scene.template}` as 'template.office')}</option>
            ))}
          </select>
        ) : active ? (
          <span style={{ ...layout.muted, marginLeft: 4 }}>{active.name} · {t(`template.${active.template}` as 'template.office')} · {t('gallery.cast', { n: counts.members })}</span>
        ) : null}
        <span style={{ marginLeft: 'auto', display: 'flex', alignItems: 'center', gap: 6 }}>
          <Button variant="ghost" size="sm" icon={<Icon.Refresh />} onClick={() => void load()}>{t('refresh')}</Button>
          <Button variant="outline" size="sm" icon={<Icon.Plus />} onClick={() => setCreating((value) => !value)}>{t('gallery.new')}</Button>
        </span>
      </div>

      <div style={layout.body}>
        {error ? (
          <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
            <span style={layout.danger}>{error}</span>
            <Button variant="outline" size="sm" icon={<Icon.Refresh />} onClick={() => void load()}>{t('error.retry')}</Button>
          </div>
        ) : null}
        {notice ? <div style={{ ...layout.muted, paddingTop: 6 }}>· {notice}</div> : null}

        {creating ? (
          <div style={layout.toolbar}>
            <input
              autoFocus
              value={name}
              placeholder={t('gallery.namePlaceholder')}
              aria-label={t('gallery.namePlaceholder')}
              onChange={(event) => setName(event.target.value)}
              onKeyDown={(event) => { if (event.key === 'Enter') void create() }}
              style={{ ...layout.input, flex: '1 1 200px' }}
            />
            {TEMPLATES.map((value) => (
              <Pill key={value} active={template === value} onClick={() => setTemplate(value)}>{t(`template.${value}` as 'template.office')}</Pill>
            ))}
            <Button variant="primary" size="sm" disabled={!name.trim() || busy} onClick={() => void create()}>{t('gallery.new')}</Button>
            <Button variant="ghost" size="sm" icon={<Icon.Close />} onClick={() => setCreating(false)}>{t('cancel')}</Button>
          </div>
        ) : null}

        {tab === 'gallery' && scenes.length > 0 ? (
          <div style={{ ...layout.toolbar, paddingTop: 10 }}>
            <input
              value={sceneQuery}
              placeholder={t('gallery.search')}
              aria-label={t('gallery.search')}
              onChange={(event) => setSceneQuery(event.target.value)}
              style={{ ...layout.input, flex: '1 1 200px', maxWidth: 260 }}
            />
            <select
              aria-label={t('gallery.sort.updated')}
              value={sceneSort}
              onChange={(event) => setSceneSort(event.target.value as 'updated' | 'name')}
              style={layout.input}
            >
              <option value="updated">{t('gallery.sort.updated')}</option>
              <option value="name">{t('gallery.sort.name')}</option>
            </select>
            <span style={layout.muted}>{shownScenes.length} / {scenes.length}</span>
            <label style={{ ...layout.input, cursor: 'pointer', display: 'inline-flex', alignItems: 'center', gap: 6 }}>
              {t('import.action')}
              <input
                type="file"
                accept="application/json,.json"
                style={{ display: 'none' }}
                onChange={(event) => {
                  const file = event.target.files?.[0]
                  event.target.value = ''
                  if (file) void importScenes(file)
                }}
              />
            </label>
          </div>
        ) : null}

        {deleted ? (
          <div style={{ ...layout.toolbar, paddingTop: 8 }}>
            <span style={layout.muted}>{t('gallery.deleted')} · {deleted.name}</span>
            <Button variant="outline" size="sm" onClick={() => void undoDelete()}>{t('gallery.undo')}</Button>
            <Button variant="ghost" size="sm" onClick={() => setDeleted(null)}>{t('cancel')}</Button>
          </div>
        ) : null}

        {tab === 'gallery' ? (
          scenes.length === 0
            ? (
              <div style={{ display: 'flex', flexDirection: 'column', alignItems: 'center', gap: 6, padding: '56px 12px', textAlign: 'center' }}>
                <div style={{ fontSize: 13, fontWeight: 550 }}>{t('gallery.empty')}</div>
                <div style={layout.muted}>{t('gallery.emptyHint')}</div>
              </div>
            )
            : (
              <div style={layout.grid}>
                {shownScenes.map((scene) => (
                  <div
                    key={scene.id}
                    role="button"
                    tabIndex={0}
                    onClick={() => { setActiveId(scene.id); setTab('live') }}
                    onKeyDown={(event) => { if (event.key === 'Enter' || event.key === ' ') { event.preventDefault(); setActiveId(scene.id); setTab('live') } }}
                    style={{ ...layout.card, cursor: 'pointer', outline: scene.id === active?.id ? '1px solid var(--dsw-accent-strong, #4d6bfe)' : 'none' }}
                  >
                    <Cover template={scene.template} />
                    {renaming?.id === scene.id ? (
                      <input
                        autoFocus
                        value={renaming.value}
                        aria-label={t('gallery.rename')}
                        onChange={(event) => setRenaming({ id: scene.id, value: event.target.value })}
                        onKeyDown={(event) => {
                          if (event.key === 'Escape') { event.preventDefault(); setRenaming(null); return }
                          if (event.key !== 'Enter') return
                          void commitRename(scene.id, renaming.value)
                        }}
                        onBlur={() => { if (renaming.value.trim() && renaming.value !== scene.name) void commitRename(scene.id, renaming.value) }}
                        style={layout.input}
                      />
                    ) : (
                      <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                        <span style={{ fontWeight: 600, fontSize: 13.5, flex: '1 1 auto', minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{scene.name}</span>
                        <CardMenu
                          label={t('tabs.gallery')}
                          items={[
                            { id: 'open', label: t('gallery.enter'), onSelect: () => { setActiveId(scene.id); setTab('live') } },
                            { id: 'rename', label: t('gallery.rename'), onSelect: () => setRenaming({ id: scene.id, value: scene.name }) },
                            { id: 'copy', label: t('gallery.duplicate'), onSelect: () => void run('scenes/duplicate', { id: scene.id }, async () => { await load() }) },
                            { id: 'export', label: t('gallery.export'), onSelect: () => { setActiveId(scene.id); void exportScene() } },
                            { id: 'delete', label: t('gallery.delete'), danger: true, onSelect: () => void deleteScene(scene) },
                          ]}
                        />
                      </div>
                    )}
                    <div style={layout.muted}>
                      {t(`template.${scene.template}` as 'template.office')} · {t('gallery.cast', { n: scene.config.cast.length })} · {t('gallery.updated', { at: when(scene.updatedAt) })}
                    </div>
                  </div>
                ))}
                {shownScenes.length === 0 ? <div style={layout.muted}>{t('gallery.noMatch')}</div> : null}
              </div>
            )
        ) : null}

        {tab !== 'gallery' && !active ? <div style={layout.muted}>{t('gallery.empty')}</div> : null}

        {tab === 'live' && active ? (
          <>
          <div style={{ ...layout.toolbar, padding: '10px 0 0', gap: 8, flexWrap: 'wrap' }} aria-label={t('lights.title')}>
            <span style={layout.muted}>{t('lights.title')}</span>
            {LIGHTS.map((value) => (
              <Pill key={value} active={active.config.prefs.light === value} onClick={() => void savePrefs({ light: value })}>
                {t(`lights.${value}` as 'lights.auto')}
              </Pill>
            ))}
            <span style={{ ...layout.muted, marginLeft: 8 }}>{t('lights.motion')}</span>
            {MOTIONS.map((value) => (
              <Pill key={value} active={active.config.prefs.motion === value} onClick={() => void savePrefs({ motion: value })}>
                {t(`lights.motion.${value}` as 'lights.motion.calm')}
              </Pill>
            ))}
            <span style={{ marginLeft: 'auto' }}>
              <Checkbox checked={active.config.prefs.showLinks} onChange={(next) => void savePrefs({ showLinks: next })} label={t('lights.links')} />
            </span>
          </div>

          <div style={{ ...layout.liveSplit, paddingTop: 8, userSelect: dragging ? 'none' : undefined, cursor: dragging ? 'col-resize' : undefined }}>
            <div style={{ ...layout.stage, display: 'flex', flexDirection: 'column', background: 'transparent' }}>
              <StageView scene={active} roster={roster} selected={selected} onPick={setSelected} />
              {/* Screen readers get the cast as text; the stage itself is one graphic. */}
              <ul style={{ position: 'absolute', width: 1, height: 1, overflow: 'hidden', clip: 'rect(0 0 0 0)', margin: -1, padding: 0, listStyle: 'none' }}>
                {active.config.cast.map((member) => {
                  const staged = stageAgent(member, roster)
                  return <li key={member.agentId}>{staged.label} · {t(`activity.${staged.activity}` as 'activity.idle')}{staged.taskText ? ` · ${staged.taskText}` : ''}</li>
                })}
              </ul>
            </div>
            <SplitHandle
              side="right"
              value={sideWidth}
              onChange={setSideWidth}
              min={220}
              max={560}
              label={t('layout.sideHandle')}
              onDragChange={setDragging}
            />
            <div style={{ ...layout.side, flex: `0 0 ${sideWidth}px` }}>
              {active.config.cast.length === 0 ? (
                <div>
                  <div style={{ fontWeight: 600, fontSize: 13 }}>{t('live.empty')}</div>
                  <div style={layout.muted}>{t('live.emptyHint')}</div>
                  <div style={{ marginTop: 8, display: 'flex', gap: 6 }}>
                    <Button variant="primary" size="sm" disabled={busy || roster.length === 0} onClick={() => void autoFill()}>{t('execution.autoFill')}</Button>
                    <Button variant="outline" size="sm" onClick={() => setTab('execution')}>{t('execution.add')}</Button>
                  </div>
                </div>
              ) : null}
              {selectedMember ? (
                <div style={layout.card}>
                  <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
                    <span style={{ fontWeight: 600 }}>{selectedMember.displayName || selectedLive?.name || selectedMember.agentId.slice(-6)}</span>
                    <Tag tone={activityTone(selectedAgent?.activity)}>{t(`activity.${selectedAgent?.activity ?? 'away'}` as 'activity.away')}</Tag>
                  </div>
                  <div style={layout.muted}>
                    {t('live.role')} · {selectedMember.role} · {selectedMember.seat === null ? t('live.seatAuto') : t('live.seat', { n: selectedMember.seat })}
                  </div>
                  {selectedLive?.label ? <div style={layout.muted}>{selectedLive.label}</div> : null}
                  {selectedAgent?.taskText ? <div style={{ ...layout.muted, overflow: 'hidden', textOverflow: 'ellipsis' }}>{selectedAgent.taskBlocked ? '⛔ ' : '▸ '}{selectedAgent.taskText}</div> : null}
                  {selectedAgent?.taskCounts ? (
                    <div style={layout.muted}>{t('live.tasks', { n: selectedAgent.taskCounts.pending, done: selectedAgent.taskCounts.done })}</div>
                  ) : null}
                  {typeof props?.openSession === 'function' ? (
                    <Button variant="outline" size="sm" onClick={() => props.openSession(selectedMember.agentId)}>{t('live.openSession')}</Button>
                  ) : null}
                </div>
              ) : <div style={layout.muted}>{t('live.select')}</div>}
              <div style={{ ...layout.card, gap: 4 }}>
                {active.config.cast.map((member) => {
                  const live = roster.find((entry) => entry.id === member.agentId)
                  return (
                    (() => {
                      const staged = stageAgent(member, roster)
                      return (
                        <button
                          key={member.agentId}
                          type="button"
                          onClick={() => setSelected(member.agentId)}
                          style={{ ...layout.row, flexDirection: 'column', alignItems: 'stretch', gap: 2, border: 0, background: selected === member.agentId ? 'var(--dsw-surface-secondary, rgba(127,127,127,0.12))' : 'transparent', color: 'inherit', font: 'inherit', textAlign: 'left', cursor: 'pointer' }}
                        >
                          <span style={{ display: 'flex', alignItems: 'center', gap: 6, minWidth: 0 }}>
                            <span aria-hidden="true" style={{ width: 7, height: 7, borderRadius: '50%', flex: '0 0 auto', background: activityColor(staged.activity) }} />
                            <span style={{ flex: '1 1 auto', minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', fontSize: 12.5 }}>{member.displayName || live?.name || member.agentId.slice(-6)}</span>
                            <Tag tone={activityTone(staged.activity)}>{t(`activity.${staged.activity}` as 'activity.away')}</Tag>
                          </span>
                          {staged.taskText ? (
                            <span style={{ ...layout.muted, paddingLeft: 13, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                              {staged.taskBlocked ? '⛔ ' : '▸ '}{staged.taskText}
                            </span>
                          ) : null}
                        </button>
                      )
                    })()
                  )
                })}
              </div>
            </div>
          </div>
          </>
        ) : null}

        {tab === 'execution' && active ? (
          <div style={{ display: 'flex', gap: 12, paddingTop: 12, userSelect: dragging ? 'none' : undefined, cursor: dragging ? 'col-resize' : undefined }}>
            <div style={{ flex: `0 0 ${execLeft}px`, minWidth: 0, overflow: 'auto' }}>
              <div style={{ display: 'flex', alignItems: 'center', gap: 8, marginBottom: 6 }}>
                <span style={{ fontWeight: 600 }}>{t('execution.roster')}</span>
                <span style={layout.muted}>{roster.length}</span>
                <Button variant="outline" size="sm" icon={<Icon.Sparkle />} disabled={busy} onClick={() => void autoFill()}>{t('execution.autoFill')}</Button>
              </div>
              <div style={layout.muted}>{t('execution.autoFillHint')}</div>
              <div style={{ ...layout.toolbar, marginTop: 8 }}>
                <input
                  value={rosterQuery}
                  placeholder={t('execution.search')}
                  aria-label={t('execution.search')}
                  onChange={(event) => setRosterQuery(event.target.value)}
                  style={{ ...layout.input, flex: '1 1 160px' }}
                />
                <Checkbox checked={runningOnly} onChange={setRunningOnly} label={t('execution.runningOnly')} />
              </div>
              <div style={{ display: 'flex', flexDirection: 'column', gap: 2, marginTop: 8 }}>
                {roster.length === 0 ? <div style={layout.muted}>{t('execution.rosterEmpty')}</div> : null}
                {roster.length > 0 && visibleRoster.length === 0 ? <div style={layout.muted}>{t('execution.noMatch')}</div> : null}
                {visibleRoster.map((member) => {
                  const inCast = active.config.cast.some((entry) => entry.agentId === member.id)
                  return (
                    <div key={member.id} style={layout.row}>
                      <span aria-hidden="true" style={{ width: 7, height: 7, borderRadius: '50%', background: member.running ? 'var(--dsw-color-success, #16a34a)' : 'var(--dsw-text-tertiary, #6b7280)' }} />
                      <span style={{ flex: '1 1 auto', minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                        {member.name}{member.origin === 'subagent' ? <span style={layout.muted}> · 子 Agent</span> : null}
                      </span>
                      {inCast
                        ? <Button variant="ghost" size="sm" disabled={busy} onClick={() => void saveCast(active.config.cast.filter((entry) => entry.agentId !== member.id))}>{t('execution.remove')}</Button>
                        : <Button variant="outline" size="sm" disabled={busy} onClick={() => void addAgent(member)}>{t('execution.add')}</Button>}
                    </div>
                  )
                })}
              </div>
            </div>

            <SplitHandle
              side="left"
              value={execLeft}
              onChange={setExecLeft}
              min={240}
              max={720}
              label={t('layout.execHandle')}
              onDragChange={setDragging}
            />
            <div style={{ flex: '1 1 320px', minWidth: 0 }}>
              <div style={{ fontWeight: 600, marginBottom: 6 }}>{t('template.change')}</div>
              <div style={{ ...layout.toolbar, marginBottom: 12 }}>
                {TEMPLATES.map((value) => (
                  <Pill key={value} active={active.template === value} onClick={() => void changeTemplate(value)}>
                    {t(`template.${value}` as 'template.office')}
                  </Pill>
                ))}
              </div>

              <div style={{ fontWeight: 600, marginBottom: 6 }}>{t('execution.cast')}</div>
              {active.config.cast.length === 0 ? <div style={layout.muted}>{t('execution.castEmpty')}</div> : null}
              <div style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
                {activeCast.map((member) => (
                  <div key={member.agentId} style={{ ...layout.row, border: '1px solid var(--dsw-border-subtle, rgba(127,127,127,0.2))', borderRadius: 8 }}>
                    <span style={{ flex: '1 1 auto', minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{member.displayName || member.agentId.slice(-6)}</span>
                    <select
                      aria-label={t('live.role')}
                      value={member.role}
                      onChange={(event) => void saveCast(active.config.cast.map((entry) => (entry.agentId === member.agentId ? { ...entry, role: event.target.value as Role } : entry)))}
                      style={layout.input}
                    >
                      {ROLES.map((role) => <option key={role} value={role}>{role}</option>)}
                    </select>
                    <select
                      aria-label={t('live.seat')}
                      value={member.seat === null ? '' : String(member.seat)}
                      onChange={(event) => void saveCast(active.config.cast.map((entry) => (
                        entry.agentId === member.agentId ? { ...entry, seat: event.target.value === '' ? null : Number(event.target.value) } : entry
                      )))}
                      style={layout.input}
                    >
                      <option value="">{t('execution.seatAuto')}</option>
                      {Array.from({ length: SEATS[active.template] }, (_, index) => index).map((seat) => {
                        const taken = active.config.cast.some((entry) => entry.agentId !== member.agentId && entry.seat === seat)
                        return <option key={seat} value={seat} disabled={taken}>{seat}{taken ? ` · ${t('execution.taken')}` : ''}</option>
                      })}
                    </select>
                    <Button variant="ghost" size="sm" icon={<Icon.Trash />} disabled={busy} onClick={() => void saveCast(active.config.cast.filter((entry) => entry.agentId !== member.agentId))}>{t('execution.remove')}</Button>
                  </div>
                ))}
              </div>

              <div style={{ fontWeight: 600, margin: '16px 0 6px' }}>{t('execution.prefs')}</div>
              <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
                <Switch checked={active.config.prefs.reviewGate} onChange={(next) => void savePrefs({ reviewGate: next })} label={t('execution.reviewGate')} />
                <Switch checked={active.config.prefs.escalate} onChange={(next) => void savePrefs({ escalate: next })} label={t('execution.escalate')} />
                <Switch checked={active.config.prefs.inject} onChange={(next) => void savePrefs({ inject: next })} label={t('execution.inject')} />
              </div>
            </div>
          </div>
        ) : null}
      </div>
      {busy ? <TextShimmer active>{t('loading')}</TextShimmer> : null}
    </div>
  )
}

/** The sidebar glyph: an isometric room, drawn at the size the sidebar asks for. */
export function SceneIcon(props: { size?: number }) {
  const size = Number(props?.size) || 18
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" aria-hidden="true" style={{ display: 'block' }}>
      <path d="M12 3 21 7.5v9L12 21 3 16.5v-9L12 3Z" stroke="currentColor" strokeWidth="1.6" strokeLinejoin="round" />
      <path d="M3 7.5 12 12l9-4.5M12 12v9" stroke="currentColor" strokeWidth="1.6" strokeLinejoin="round" />
    </svg>
  )
}

/** ReactNode import keeps the JSX namespace resolvable under strict settings. */
export type SceneNode = ReactNode
