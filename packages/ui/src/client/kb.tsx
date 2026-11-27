/**
 * Knowledge surface: documents, full-text hits, one document's chunks, and the
 * two maintenance actions a person owns — reparse and remove.
 *
 * Same shape as the Wiki surface: list column with row menus, detail column
 * with the chunk reader, host primitives for every control.
 */

import { useEffect, useState } from 'react'
import { qs, read, write } from './api.js'
import { t } from './copy.js'
import { Button, Icon, Tag } from './primitives.js'
import { Empty, ErrorLine, Meta, Row, RowMenu, SearchInput, UndoToast, layout, when } from './ui.js'

interface Document {
  id: string
  title: string
  status?: string
  parser?: string
  chunks?: number
  pagesTotal?: number
  createdAt?: number
}

interface Hit {
  docId: string
  docTitle: string
  chunkId: number
  locator?: string
  text: string
  pageNo?: number
}

interface ReadResult {
  document?: Document
  totalChunks?: number
  chunks?: Array<{ id: string | number; pageNo?: number; heading?: string; text: string }>
}

/** Retrieval mode reported by the host: `mode` is what ran, `degraded` why vectors were skipped. */
interface SearchMode {
  mode?: 'fts' | 'hybrid' | undefined
  degraded?: 'no-vector' | 'no-key' | 'embed-failed' | null | undefined
}

export function KnowledgeTab(props: { version: number; onChanged: () => void }) {
  const [documents, setDocuments] = useState<Document[]>([])
  const [hits, setHits] = useState<Hit[]>([])
  const [query, setQuery] = useState('')
  const [applied, setApplied] = useState('')
  const [detail, setDetail] = useState<ReadResult | null>(null)
  const [selected, setSelected] = useState('')
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  const [toast, setToast] = useState('')
  const [mode, setMode] = useState<SearchMode | null>(null)

  const reload = async () => {
    setError('')
    try {
      if (applied) {
        const result = await read<{ hits: Hit[] } & SearchMode>(`kb/search${qs({ q: applied, limit: 30 })}`)
        setHits(result.hits || [])
        setMode({ mode: result.mode, degraded: result.degraded })
      } else {
        const result = await read<{ documents: Document[] }>('kb/documents?limit=200')
        setDocuments(result.documents || [])
        setMode(null)
      }
    } catch (reason) {
      setError(String((reason as Error).message || reason))
    }
  }

  const open = async (id: string) => {
    setSelected(id)
    setError('')
    try {
      setDetail(await read<ReadResult>(`kb/read${qs({ id, maxChars: 60_000 })}`))
    } catch (reason) {
      setError(String((reason as Error).message || reason))
    }
  }

  useEffect(() => {
    setDetail(null)
    setSelected('')
    void reload()
  }, [applied])

  useEffect(() => {
    if (props.version === 0) return
    void reload()
    if (selected) void open(selected)
  }, [props.version])

  const act = async (action: string, body: Record<string, unknown>, message: string, drop: boolean) => {
    setBusy(true)
    setError('')
    try {
      await write(action, body)
      if (drop) {
        setDetail(null)
        setSelected('')
      }
      await reload()
      props.onChanged()
      setToast(message)
    } catch (reason) {
      setError(String((reason as Error).message || reason))
    } finally {
      setBusy(false)
    }
  }

  return (
    <div style={{ display: 'flex', flexDirection: 'column', flex: '1 1 auto', minHeight: 0 }}>
      <div style={{ ...layout.toolbar, padding: '10px 0' }}>
        <SearchInput value={query} placeholder={t('kb.searchPlaceholder')} onChange={setQuery} onSubmit={() => setApplied(query.trim())} />
        {applied ? <Button variant="ghost" size="sm" icon={<Icon.Close />} onClick={() => { setQuery(''); setApplied('') }}>{t('cancel')}</Button> : null}
        {/* The index can answer without vectors; say so instead of silently ranking by keyword. */}
        {applied && mode ? (
          <Tag tone={mode.degraded ? 'warning' : 'info'}>
            {mode.degraded ? t(`kb.degraded.${mode.degraded}` as 'kb.degraded.no-vector') : t(mode.mode === 'hybrid' ? 'kb.modeHybrid' : 'kb.modeFts')}
          </Tag>
        ) : null}
      </div>
      <ErrorLine message={error} />

      <div style={layout.body}>
        <div style={layout.list}>
          {applied ? (
            hits.length === 0
              ? <Empty title={t('kb.noHits')} />
              : hits.map((hit) => (
                <Row
                  key={`${hit.docId}-${hit.chunkId}`}
                  title={hit.docTitle}
                  active={selected === hit.docId}
                  onClick={() => void open(hit.docId)}
                  meta={(
                    <>
                      {hit.locator ? <Tag tone="outline">{hit.locator}</Tag> : null}
                      {hit.pageNo ? <span>{t('kb.page', { n: hit.pageNo })}</span> : null}
                    </>
                  )}
                />
              ))
          ) : documents.length === 0 ? (
            <Empty title={t('kb.empty')} hint={t('kb.emptyHint')} />
          ) : documents.map((document) => (
            <Row
              key={document.id}
              title={document.title}
              active={selected === document.id}
              onClick={() => void open(document.id)}
              meta={(
                <>
                  {document.status ? <Tag tone="outline">{document.status}</Tag> : null}
                  {document.chunks !== undefined ? <span>{t('kb.chunks', { n: document.chunks })}</span> : null}
                  {document.createdAt ? <span>{when(document.createdAt)}</span> : null}
                </>
              )}
              menu={(
                <RowMenu
                  label={t('actions')}
                  items={[
                    { id: 'open', label: t('open'), onSelect: () => void open(document.id) },
                    { id: 'reparse', label: t('kb.reparse'), onSelect: () => void act('kb/reparse', { id: document.id }, t('kb.reparsed'), false) },
                    { id: 'remove', label: t('kb.remove'), danger: true, onSelect: () => void act('kb/remove', { id: document.id }, t('kb.removed'), true) },
                  ]}
                />
              )}
            />
          ))}
        </div>

        <div style={layout.detail}>
          {!detail ? <Empty title={t('select')} /> : (
            <>
              <div style={{ fontSize: 16, fontWeight: 600 }}>{detail.document?.title || selected}</div>
              <Meta>
                {detail.document?.status ? <Tag tone="outline">{detail.document.status}</Tag> : null}
                {detail.document?.parser ? <span>{t('kb.parser')} · {detail.document.parser}</span> : null}
                {detail.totalChunks !== undefined ? <span>{t('kb.chunks', { n: detail.totalChunks })}</span> : null}
              </Meta>
              <div style={{ ...layout.toolbar, marginTop: 8 }}>
                <Button variant="outline" size="sm" icon={<Icon.Refresh />} disabled={busy} onClick={() => void act('kb/reparse', { id: selected }, t('kb.reparsed'), false)}>{t('kb.reparse')}</Button>
                <Button variant="outline" size="sm" icon={<Icon.Trash />} disabled={busy} onClick={() => void act('kb/remove', { id: selected }, t('kb.removed'), true)}>{t('kb.remove')}</Button>
              </div>
              <div style={layout.section}>
                {(detail.chunks || []).map((chunk) => (
                  <div key={String(chunk.id)}>
                    <Meta>
                      {chunk.pageNo ? <Tag tone="outline">{t('kb.page', { n: chunk.pageNo })}</Tag> : null}
                      {chunk.heading ? <span>{chunk.heading}</span> : null}
                    </Meta>
                    <pre style={layout.prose}>{chunk.text}</pre>
                  </div>
                ))}
              </div>
            </>
          )}
        </div>
      </div>
      {toast ? <UndoToast text={toast} onDone={() => setToast('')} /> : null}
    </div>
  )
}
