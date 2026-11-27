/**
 * Memory surface: L2–L4 entries, the observation ledger, and the Dream
 * suggestion queue.
 *
 * The four kinds of forgetting stay distinct and readable in the row menu:
 * invalidate keeps the row in the history, archive hides it but stays
 * restorable, restore brings it back, demote drops it a layer. Nothing here
 * hard-deletes an entry.
 */

import { useEffect, useState } from 'react'
import { qs, read, write } from './api.js'
import { t } from './copy.js'
import { Button, Checkbox, Icon, SegmentedTabs, Tag } from './primitives.js'
import { Empty, ErrorLine, Meta, Row, RowMenu, Status, TabStrip, UndoToast, layout, tabItems, when } from './ui.js'

interface Entry {
  id: string
  layer: string
  title: string
  body: string
  status: string
  validFrom?: number
  invalidAt?: number
  supersededBy?: string
  updatedAt?: number
}

interface Note {
  id: string
  body: string
  kind: string
  status: string
  confidence?: number
  sourceRef?: string
  sourceKind?: string
  expiresAt?: number
  expired?: boolean
  createdAt?: number
}

interface Suggestion {
  id: string
  action: string
  title: string
  detail?: string
  status: string
  createdAt?: number
}

type Mode = 'entries' | 'notes' | 'suggestions'

export function MemoryTab(props: { version: number; onChanged: () => void }) {
  const [mode, setMode] = useState<Mode>('entries')
  const [entries, setEntries] = useState<Entry[]>([])
  const [notes, setNotes] = useState<Note[]>([])
  const [suggestions, setSuggestions] = useState<Suggestion[]>([])
  const [archived, setArchived] = useState(false)
  const [selected, setSelected] = useState<{ kind: 'entry'; value: Entry } | { kind: 'note'; value: Note } | null>(null)
  const [adding, setAdding] = useState(false)
  const [body, setBody] = useState('')
  const [sourceRef, setSourceRef] = useState('')
  const [kind, setKind] = useState('guess')
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  const [toast, setToast] = useState('')

  const reload = async () => {
    setError('')
    try {
      if (mode === 'entries') {
        const result = await read<{ entries: Entry[] }>(`memory/entries${qs({ archived: archived ? 1 : undefined, limit: 200 })}`)
        setEntries(result.entries || [])
      } else if (mode === 'notes') {
        const result = await read<{ notes: Note[] }>('memory/notes?limit=200')
        setNotes(result.notes || [])
      } else {
        const result = await read<{ suggestions: Suggestion[] }>('memory/suggestions?status=pending')
        setSuggestions(result.suggestions || [])
      }
    } catch (reason) {
      setError(String((reason as Error).message || reason))
    }
  }

  useEffect(() => {
    setSelected(null)
    void reload()
  }, [mode, archived])

  useEffect(() => {
    if (props.version === 0) return
    void reload()
  }, [props.version])

  const run = async (action: string, payload: Record<string, unknown>, message?: string) => {
    setBusy(true)
    setError('')
    try {
      await write(action, payload)
      await reload()
      props.onChanged()
      if (message) setToast(message)
    } catch (reason) {
      setError(String((reason as Error).message || reason))
    } finally {
      setBusy(false)
    }
  }

  const addNote = async () => {
    setError('')
    try {
      await write('memory/note/add', { body, sourceRef, kind })
      setBody('')
      setSourceRef('')
      setAdding(false)
      await reload()
      props.onChanged()
    } catch (reason) {
      setError(String((reason as Error).message || reason))
    }
  }

  return (
    <div style={{ display: 'flex', flexDirection: 'column', flex: '1 1 auto', minHeight: 0 }}>
      <TabStrip aside={mode === 'entries' ? <Checkbox checked={archived} onChange={setArchived} label={t('memory.archived')} /> : null}>
        <SegmentedTabs
          label={t('tab.memory')}
          size="sm"
          value={mode}
          onChange={(value) => setMode(value as Mode)}
          items={tabItems([
            ['entries', t('memory.entries')],
            ['notes', t('memory.notes')],
            ['suggestions', t('memory.suggestions')],
          ] as const, 'memory')}
        />
        {mode === 'notes' ? (
          <Button variant="outline" size="sm" icon={<Icon.Plus />} onClick={() => setAdding((value) => !value)}>{t('memory.addNote')}</Button>
        ) : null}
      </TabStrip>

      {adding ? (
        <div style={{ ...layout.toolbar, alignItems: 'flex-start', paddingBottom: 10 }}>
          <div style={{ display: 'flex', flexDirection: 'column', gap: 6, flex: '1 1 320px' }}>
            <textarea
              value={body}
              placeholder={t('memory.noteBody')}
              aria-label={t('memory.noteBody')}
              onChange={(event) => setBody(event.target.value)}
              style={{ ...inputStyle, minHeight: 72 }}
            />
            <input
              value={sourceRef}
              placeholder={t('memory.sourceRef')}
              aria-label={t('memory.sourceRef')}
              onChange={(event) => setSourceRef(event.target.value)}
              style={inputStyle}
            />
            <select value={kind} aria-label={t('memory.kind')} onChange={(event) => setKind(event.target.value)} style={inputStyle}>
              {['rule', 'gotcha', 'guess', 'preference', 'decision'].map((value) => <option key={value} value={value}>{value}</option>)}
            </select>
          </div>
          <Button variant="primary" size="sm" disabled={!body.trim() || !sourceRef.trim()} onClick={() => void addNote()}>{t('save')}</Button>
        </div>
      ) : null}

      <ErrorLine message={error} />

      <div style={layout.body}>
        <div style={layout.list}>
          {mode === 'suggestions' ? (
            suggestions.length === 0 ? <Empty title={t('memory.suggestion.empty')} /> : suggestions.map((suggestion) => (
              <Row
                key={suggestion.id}
                title={suggestion.title}
                meta={(
                  <>
                    <Tag tone="info">{suggestion.action}</Tag>
                    <span>{when(suggestion.createdAt)}</span>
                  </>
                )}
                menu={(
                  <RowMenu
                    label={t('actions')}
                    items={[
                      { id: 'accept', label: t('accept'), onSelect: () => void run('memory/suggestion/resolve', { id: suggestion.id, accept: true }, t('memory.suggestionAccepted')) },
                      { id: 'reject', label: t('reject'), danger: true, onSelect: () => void run('memory/suggestion/resolve', { id: suggestion.id, accept: false }, t('memory.suggestionRejected')) },
                    ]}
                  />
                )}
              />
            ))
          ) : mode === 'notes' ? (
            notes.length === 0 ? <Empty title={t('memory.notesEmpty')} hint={t('memory.notesHint')} /> : notes.map((note) => (
              <Row
                key={note.id}
                title={note.body}
                active={selected?.kind === 'note' && selected.value.id === note.id}
                onClick={() => setSelected({ kind: 'note', value: note })}
                meta={(
                  <>
                    <Tag tone="outline">{note.kind}</Tag>
                    <Status value={note.status} label={note.status} />
                    {note.expired ? <Tag tone="danger">{t('memory.expired')}</Tag> : null}
                  </>
                )}
                menu={(
                  <RowMenu
                    label={t('actions')}
                    items={[
                      { id: 'verify', label: t('memory.verify'), onSelect: () => void run('memory/note/status', { id: note.id, status: 'verified' }, t('memory.verified')) },
                      { id: 'stale', label: t('memory.decay'), onSelect: () => void run('memory/note/status', { id: note.id, status: 'stale' }, t('memory.decayed')) },
                      { id: 'promote', label: t('memory.promote'), onSelect: () => void run('memory/note/promote', { id: note.id }, t('memory.promoted')) },
                      { id: 'reject', label: t('reject'), danger: true, onSelect: () => void run('memory/note/status', { id: note.id, status: 'rejected' }, t('memory.rejected')) },
                    ]}
                  />
                )}
              />
            ))
          ) : entries.length === 0 ? (
            <Empty title={t('memory.entriesEmpty')} hint={t('memory.entriesHint')} />
          ) : entries.map((entry) => (
            <Row
              key={entry.id}
              title={entry.title}
              active={selected?.kind === 'entry' && selected.value.id === entry.id}
              onClick={() => setSelected({ kind: 'entry', value: entry })}
              meta={(
                <>
                  <Tag tone="outline">{entry.layer}</Tag>
                  {entry.invalidAt ? <Tag tone="warning">{t('memory.invalidated')}</Tag> : null}
                  {entry.status !== 'active' ? <Tag tone="quiet">{entry.status}</Tag> : null}
                  <span>{when(entry.updatedAt)}</span>
                </>
              )}
              menu={(
                <RowMenu
                  label={t('actions')}
                  items={[
                    { id: 'invalidate', label: t('memory.invalidate'), onSelect: () => void run('memory/entry/forget', { id: entry.id, mode: 'invalidate' }, t('memory.invalidatedToast')) },
                    { id: 'archive', label: t('memory.archive'), onSelect: () => void run('memory/entry/forget', { id: entry.id, mode: 'archive' }, t('memory.archivedToast')) },
                    { id: 'restore', label: t('memory.unarchive'), onSelect: () => void run('memory/entry/forget', { id: entry.id, mode: 'restore' }, t('memory.restoredToast')) },
                    { id: 'demote', label: t('memory.demote'), onSelect: () => void run('memory/entry/forget', { id: entry.id, mode: 'demote' }, t('memory.demotedToast')) },
                  ]}
                />
              )}
            />
          ))}
        </div>

        <div style={layout.detail}>
          {!selected ? <Empty title={t('select')} /> : null}
          {selected?.kind === 'note' ? (
            <>
              <div style={{ fontSize: 15, fontWeight: 600, lineHeight: 1.5 }}>{selected.value.body}</div>
              <Meta>
                <Tag tone="outline">{selected.value.kind}</Tag>
                <Status value={selected.value.status} label={selected.value.status} />
                <span>{selected.value.sourceKind} · {selected.value.sourceRef}</span>
                {selected.value.expiresAt ? <span>{t('memory.expiresAt')} {when(selected.value.expiresAt)}</span> : null}
              </Meta>
              <div style={{ ...layout.toolbar, marginTop: 10 }}>
                <Button variant="primary" size="sm" icon={<Icon.Check />} disabled={busy} onClick={() => void run('memory/note/status', { id: selected.value.id, status: 'verified' }, t('memory.verified'))}>{t('memory.verify')}</Button>
                <Button variant="outline" size="sm" disabled={busy} onClick={() => void run('memory/note/promote', { id: selected.value.id }, t('memory.promoted'))}>{t('memory.promote')}</Button>
                <Button variant="outline" size="sm" disabled={busy} onClick={() => void run('memory/note/status', { id: selected.value.id, status: 'stale' }, t('memory.decayed'))}>{t('memory.decay')}</Button>
              </div>
            </>
          ) : null}
          {selected?.kind === 'entry' ? (
            <>
              <div style={{ fontSize: 15, fontWeight: 600 }}>{selected.value.title}</div>
              <Meta>
                <Tag tone="outline">{selected.value.layer}</Tag>
                {selected.value.invalidAt ? <span>{t('memory.invalidated')} · {when(selected.value.invalidAt)}</span> : null}
                {selected.value.supersededBy ? <span>→ {selected.value.supersededBy}</span> : null}
              </Meta>
              <pre style={layout.prose}>{selected.value.body}</pre>
              <div style={{ ...layout.toolbar, marginTop: 10 }}>
                <Button variant="outline" size="sm" disabled={busy} onClick={() => void run('memory/entry/forget', { id: selected.value.id, mode: 'invalidate' }, t('memory.invalidatedToast'))}>{t('memory.invalidate')}</Button>
                <Button variant="outline" size="sm" disabled={busy} onClick={() => void run('memory/entry/forget', { id: selected.value.id, mode: 'archive' }, t('memory.archivedToast'))}>{t('memory.archive')}</Button>
                <Button variant="outline" size="sm" disabled={busy} onClick={() => void run('memory/entry/forget', { id: selected.value.id, mode: 'restore' }, t('memory.restoredToast'))}>{t('memory.unarchive')}</Button>
                <Button variant="outline" size="sm" disabled={busy} onClick={() => void run('memory/entry/forget', { id: selected.value.id, mode: 'demote' }, t('memory.demotedToast'))}>{t('memory.demote')}</Button>
              </div>
            </>
          ) : null}
        </div>
      </div>
      {toast ? <UndoToast text={toast} onDone={() => setToast('')} /> : null}
    </div>
  )
}

const inputStyle = {
  padding: '6px 8px',
  borderRadius: 6,
  border: '1px solid var(--dsw-border-subtle, rgba(127,127,127,0.28))',
  background: 'transparent',
  color: 'inherit',
  font: 'inherit',
} as const
