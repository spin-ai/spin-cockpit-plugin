/**
 * Cockpit tool cards and the Cockpit surfaces.
 *
 * Three registration faces, one component each:
 *
 * - `tool.call.toolview` — a compact row for every `cockpit_*` host tool, in
 *   chat, for replay and live streaming alike.
 * - `main` — the full Cockpit page as a main panel, opened from the left
 *   sidebar; this is the entry that does not require an open chat.
 * - `sidebar.panellist` — the icon row entry selecting that panel.
 * - `conversation.view` — the same page as a conversation tab, so it can be
 *   read beside the chat that produced the data.
 */

import { useState } from 'react'
import { CockpitPage } from './CockpitPage.js'
import { TOOL_NAMES, prettyArgs, readArgsRaw, readResultText, stateOf, summarize, toolLabel } from './format.js'

export const inject = ['slots']

/** Panel identity shared by the sidebar entry and the main-slot occupant. */
const PANEL_ID = 'cockpit'

const MUTED = 'var(--dsw-text-secondary, rgba(127,127,127,0.92))'
const BORDER = '1px solid var(--dsw-border-subtle, rgba(127,127,127,0.24))'
const SURFACE = 'var(--dsw-surface-secondary, rgba(127,127,127,0.07))'
const CODE = 'var(--dsw-surface-tertiary, rgba(127,127,127,0.1))'

const styles = {
  card: { border: BORDER, borderRadius: 10, background: SURFACE, margin: '6px 0', overflow: 'hidden', fontSize: 12.5 } as const,
  head: {
    display: 'flex',
    alignItems: 'center',
    gap: 8,
    width: '100%',
    padding: '7px 10px',
    border: 0,
    background: 'transparent',
    color: 'inherit',
    cursor: 'pointer',
    textAlign: 'left',
    font: 'inherit',
  } as const,
  label: { flex: '0 0 auto', fontWeight: 600, whiteSpace: 'nowrap' } as const,
  summary: { flex: '1 1 auto', minWidth: 0, color: MUTED, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' } as const,
  chevron: { flex: '0 0 auto', color: MUTED, width: 14, textAlign: 'center' } as const,
  body: { borderTop: BORDER, padding: '8px 10px 10px' } as const,
  caption: { color: MUTED, fontSize: 11, margin: '2px 0 4px' } as const,
  pre: {
    margin: '0 0 8px',
    padding: 8,
    borderRadius: 8,
    background: CODE,
    color: 'inherit',
    fontFamily: 'var(--dsw-font-mono, ui-monospace, SFMono-Regular, Menlo, monospace)',
    fontSize: 11.5,
    lineHeight: 1.5,
    whiteSpace: 'pre-wrap',
    wordBreak: 'break-word',
    maxHeight: 260,
    overflow: 'auto',
  } as const,
  icon: { display: 'block', width: '100%', height: '100%' } as const,
}

function statusColor(state: 'running' | 'ok' | 'error'): string {
  if (state === 'ok') return 'var(--dsw-color-success, #16a34a)'
  if (state === 'error') return 'var(--dsw-color-danger, #dc2626)'
  return 'var(--dsw-color-warning, #d97706)'
}

function CockpitToolRow(props: any) {
  const [open, setOpen] = useState(false)
  const state = stateOf(props.phase, props.block)
  const argsRaw = readArgsRaw(props.phase, props.block)
  const result = readResultText(props.block)
  const summary = summarize(String(props.toolName || ''), argsRaw, result)

  return (
    <div style={styles.card}>
      <button
        type="button"
        style={styles.head}
        aria-expanded={open}
        aria-label={`${toolLabel(props.toolName)}，${state === 'running' ? '运行中' : state === 'ok' ? '完成' : '失败'}，点击${open ? '收起' : '展开'}详情`}
        onClick={() => setOpen((value) => !value)}
      >
        <span aria-hidden="true" style={{ flex: '0 0 auto', width: 7, height: 7, borderRadius: '50%', background: statusColor(state) }} />
        <span style={styles.label}>{toolLabel(String(props.toolName || ''))}</span>
        <span style={styles.summary}>{summary}</span>
        <span aria-hidden="true" style={styles.chevron}>{open ? '▾' : '▸'}</span>
      </button>
      {open ? (
        <div style={styles.body}>
          <div style={styles.caption}>参数</div>
          <pre style={styles.pre}>{prettyArgs(argsRaw)}</pre>
          {result ? (
            <>
              <div style={styles.caption}>结果</div>
              <pre style={styles.pre}>{result.slice(0, 12_000)}{result.length > 12_000 ? '\n…' : ''}</pre>
            </>
          ) : null}
        </div>
      ) : null}
    </div>
  )
}

/** The sidebar asks for a square glyph; the sidebar owns the button around it. */
function CockpitIcon(props: any) {
  const size = Number(props?.size) || 18
  return (
    <svg style={styles.icon} width={size} height={size} viewBox="0 0 24 24" fill="none" aria-hidden="true">
      <rect x="3" y="4" width="18" height="16" rx="3" stroke="currentColor" strokeWidth="1.6" />
      <path d="M3 9h18" stroke="currentColor" strokeWidth="1.6" />
      <circle cx="8" cy="14.5" r="1.6" fill="currentColor" />
      <path d="M12 14.5h6" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" />
    </svg>
  )
}

export function apply(ctx: any): void {
  ctx.slots.inject('tool.call.toolview', function* () {
    for (const tool of TOOL_NAMES) {
      yield ctx.slots.register({ name: 'tool.call.toolview', key: tool }, CockpitToolRow)
    }
  })
  ctx.slots.inject('conversation.view', () => ctx.slots.register(
    { name: 'conversation.view', id: 'cockpit', order: 50, label: () => 'Cockpit' },
    CockpitPage,
  ))
  // The main panel declares one child slot, `cockpit.scene`, so a scene bundle
  // can contribute a view without either package importing the other. A
  // composition without that bundle renders the tab's built-in empty state.
  ctx.slots.inject('main', () => ctx.slots.register(
    {
      name: 'main',
      key: PANEL_ID,
      children: { 'cockpit.scene': { kind: 'single', scope: 'root' } },
    },
    CockpitPage,
  ))
  ctx.slots.inject('sidebar.panellist', () => ctx.slots.register(
    { name: 'sidebar.panellist', id: PANEL_ID, order: 60, label: () => 'Cockpit' },
    CockpitIcon,
  ))
}
