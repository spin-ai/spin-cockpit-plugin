/**
 * Shared surface for the Cockpit views.
 *
 * Controls come from the host's own primitive library
 * (`@deepseek-ai/dsh-client-ui-primitives`, a platform module the web shell
 * already seeds), so a Cockpit panel looks like the sidebar, the settings page
 * and every shipped plugin: same buttons, menus, tags, dots, inputs and empty
 * states. Only layout lives here (flex, gaps, padding) — no colour, radius,
 * shadow or font decisions of our own.
 *
 * The information architecture follows Cockpit Harness: a page header carrying
 * title, stats, actions and the tab row; list rows with a row menu; a detail
 * column that keeps its scroll position.
 */

import { useState } from 'react'
import type { ReactNode } from 'react'
import { Button, Icon, Input, Menu, MenuItemButton, Tag, TextShimmer, Toast } from './primitives.js'
import type { SegmentedTab } from './primitives.js'

export type { ReactNode }

export const layout = {
  page: {
    display: 'flex',
    flexDirection: 'column',
    height: '100%',
    minHeight: 0,
    overflow: 'hidden',
    gap: 12,
    padding: '18px 22px 0',
  } as const,
  header: { display: 'flex', alignItems: 'flex-start', gap: 12, flexWrap: 'wrap' as const } as const,
  headerCopy: { display: 'flex', flexDirection: 'column' as const, gap: 2, minWidth: 0, flex: '1 1 auto' } as const,
  headerActions: { display: 'flex', alignItems: 'center', gap: 6, marginLeft: 'auto' } as const,
  kicker: { color: 'var(--dsw-text-tertiary, rgba(127,127,127,0.9))', fontSize: 11.5, letterSpacing: '0.04em', textTransform: 'uppercase' as const } as const,
  title: { margin: 0, fontSize: 19, fontWeight: 600, lineHeight: 1.25, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' as const } as const,
  subtitle: { display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' as const, color: 'var(--dsw-text-secondary, rgba(127,127,127,0.95))', fontSize: 12 } as const,
  tabs: { display: 'flex', alignItems: 'center', gap: 8, borderBottom: '1px solid var(--dsw-border-subtle, rgba(127,127,127,0.2))' } as const,
  body: { display: 'flex', gap: 12, flex: '1 1 auto', minHeight: 0 } as const,
  list: {
    display: 'flex',
    flexDirection: 'column' as const,
    gap: 2,
    flex: '0 0 300px',
    minWidth: 0,
    overflow: 'auto',
    padding: '4px 12px 16px 0',
    borderRight: '1px solid var(--dsw-border-subtle, rgba(127,127,127,0.18))',
  } as const,
  detail: { flex: '1 1 auto', minWidth: 0, overflow: 'auto', padding: '4px 0 24px 16px' } as const,
  toolbar: { display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' as const } as const,
  section: { display: 'flex', flexDirection: 'column' as const, gap: 6, marginTop: 14 } as const,
  rowTitle: { fontSize: 13, fontWeight: 550, lineHeight: 1.4 } as const,
  rowMeta: { display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' as const, color: 'var(--dsw-text-tertiary, rgba(127,127,127,0.9))', fontSize: 11.5 } as const,
  prose: {
    margin: '8px 0 0',
    fontSize: 13,
    lineHeight: 1.7,
    whiteSpace: 'pre-wrap' as const,
    wordBreak: 'break-word' as const,
    fontFamily: 'var(--dsw-font-mono, ui-monospace, SFMono-Regular, Menlo, monospace)',
  } as const,
  muted: { color: 'var(--dsw-text-tertiary, rgba(127,127,127,0.9))', fontSize: 12 } as const,
  danger: { color: 'var(--dsw-color-danger, #dc2626)', fontSize: 12 } as const,
  ok: { color: 'var(--dsw-color-success, #16a34a)', fontSize: 12 } as const,
  warn: { color: 'var(--dsw-color-warning, #d97706)', fontSize: 12 } as const,
  inlineField: { display: 'flex', flexDirection: 'column' as const, gap: 4 } as const,
}

/** The page header Cockpit Harness uses: kicker, title, stats, actions, tabs. */
export function PageHeader(props: {
  kicker?: string
  title: string
  subtitle?: ReactNode
  actions?: ReactNode
  tabs?: ReactNode
}) {
  return (
    <>
      <div style={layout.header}>
        <div style={layout.headerCopy}>
          {props.kicker ? <span style={layout.kicker}>{props.kicker}</span> : null}
          <h1 style={layout.title}>{props.title}</h1>
          {props.subtitle ? <div style={layout.subtitle}>{props.subtitle}</div> : null}
        </div>
        {props.actions ? <div style={layout.headerActions}>{props.actions}</div> : null}
      </div>
      {props.tabs ? <div style={layout.tabs}>{props.tabs}</div> : null}
    </>
  )
}

/** A page-level empty state: one line of what is missing, one hint of what to do. */
export function Empty(props: { title: string; hint?: string; action?: ReactNode }) {
  return (
    <div style={{ display: 'flex', flexDirection: 'column', alignItems: 'center', gap: 6, padding: '48px 12px', textAlign: 'center' }}>
      <div style={{ fontSize: 13, fontWeight: 550 }}>{props.title}</div>
      {props.hint ? <div style={layout.muted}>{props.hint}</div> : null}
      {props.action}
    </div>
  )
}

/** Loading state that does not shift the layout. */
export function Loading(props: { label: string }) {
  return <div style={{ padding: '24px 4px' }}><TextShimmer active>{props.label}</TextShimmer></div>
}

/** Inline failure; the view around it stays usable. */
export function ErrorLine(props: { message: string }) {
  if (!props.message) return null
  return <div style={layout.danger}>{props.message}</div>
}

const TONES = {
  draft: 'neutral',
  reviewed: 'success',
  stale: 'warning',
  active: 'neutral',
  archived: 'quiet',
  new: 'info',
  verified: 'success',
  rejected: 'danger',
  pending: 'warning',
} as const

/** One status chip; the store vocabulary maps to host tag tones in one place. */
export function Status(props: { value: string; label?: string }) {
  const tone = (TONES as Record<string, (typeof TONES)[keyof typeof TONES]>)[props.value] ?? 'outline'
  return <Tag tone={tone}>{props.label ?? props.value}</Tag>
}

/** A row in a list column, with an optional trailing row menu. */
export function Row(props: {
  title: ReactNode
  meta?: ReactNode
  active?: boolean
  onClick?: () => void
  menu?: ReactNode
}) {
  const [hovered, setHovered] = useState(false)
  return (
    <div
      style={{ display: 'flex', alignItems: 'flex-start', gap: 6, padding: '6px 8px', borderRadius: 8, background: props.active ? 'var(--dsw-surface-secondary, rgba(127,127,127,0.12))' : hovered ? 'var(--dsw-surface-secondary, rgba(127,127,127,0.06))' : 'transparent' }}
      onPointerEnter={() => setHovered(true)}
      onPointerLeave={() => setHovered(false)}
    >
      <button
        type="button"
        onClick={props.onClick}
        style={{ flex: '1 1 auto', minWidth: 0, display: 'flex', flexDirection: 'column', gap: 2, border: 0, background: 'transparent', color: 'inherit', textAlign: 'left', padding: 0, font: 'inherit', cursor: props.onClick ? 'pointer' : 'default' }}
      >
        <span style={{ ...layout.rowTitle, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{props.title}</span>
        {props.meta ? <span style={layout.rowMeta}>{props.meta}</span> : null}
      </button>
      {props.menu ? <div style={{ flex: '0 0 auto', opacity: hovered || props.active ? 1 : 0.55 }}>{props.menu}</div> : null}
    </div>
  )
}

/** The per-row `…` menu, using the host's anchored menu surface. */
export function RowMenu(props: {
  label: string
  items: Array<{ id: string; label: string; danger?: boolean; disabled?: boolean; onSelect: () => void }>
}) {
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
          onClick={() => setOpen((value) => !value)}
          icon={<Icon.Ellipsis />}
        />
      )}
    >
      {props.items.map((item) => (
        <MenuItemButton
          key={item.id}
          onSelect={() => { setOpen(false); item.onSelect() }}
          {...(item.danger ? { danger: true } : {})}
          {...(item.disabled ? { disabled: true } : {})}
        >
          {item.label}
        </MenuItemButton>
      ))}
    </Menu>
  )
}

/** A short-lived confirmation with one optional undo action. */
export function UndoToast(props: { text: string; undoLabel?: string; onUndo?: () => void; onDone: () => void }) {
  const actions = props.onUndo && props.undoLabel ? [{ label: props.undoLabel, onClick: () => { props.onUndo?.(); props.onDone() } }] : []
  return <Toast text={props.text} tone="success" actions={actions} onDone={props.onDone} holdMs={6000} />
}

/** A toolbar row: children size to content instead of stretching across the panel. */
export function TabStrip(props: { children: ReactNode; aside?: ReactNode }) {
  return (
    <div style={{ display: 'flex', alignItems: 'center', gap: 8, padding: '10px 0', flexWrap: 'wrap' }}>
      {props.children}
      {props.aside ? <div style={{ marginLeft: 'auto', display: 'flex', alignItems: 'center', gap: 8 }}>{props.aside}</div> : null}
    </div>
  )
}

/** Build the non-empty tab tuple the host tab strip requires. */
export function tabItems<T extends string>(
  pairs: ReadonlyArray<readonly [T, string]>,
  prefix: string,
): [SegmentedTab<T>, ...SegmentedTab<T>[]] {
  const [first, ...rest] = pairs.map(([value, label]) => ({ value, label, id: `${prefix}-${value}`, panelId: `${prefix}-panel-${value}` }))
  if (!first) throw new Error('a tab strip needs at least one tab')
  return [first, ...rest]
}

/** A labelled text input sized to the toolbar it sits in. */
export function SearchInput(props: { value: string; placeholder: string; onChange: (value: string) => void; onSubmit: () => void }) {
  return (
    <Input
      icon={<Icon.Search />}
      value={props.value}
      placeholder={props.placeholder}
      aria-label={props.placeholder}
      onChange={(event) => props.onChange(event.target.value)}
      onKeyDown={(event) => { if (event.key === 'Enter') props.onSubmit() }}
      style={{ flex: '1 1 200px', minWidth: 0 }}
    />
  )
}

/** A key/value line used by the detail column. */
export function Meta(props: { children: ReactNode }) {
  return <div style={layout.rowMeta}>{props.children}</div>
}

/** Format an epoch millisecond value the way the host lists do. */
export function when(value: unknown): string {
  const at = Number(value)
  if (!Number.isFinite(at) || at <= 0) return '—'
  return new Date(at).toLocaleString(undefined, { year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' })
}
