/**
 * Wiki surface, laid out the way Cockpit Harness lays out Notes: one tab row
 * (pages / sources / review / trash / graph), a list column with per-row menus,
 * and a detail column that owns the editor and the review actions.
 *
 * Every write here is a human action. The agent keeps its own path, which
 * queues suggestions for reviewed pages; this file is the half that decides
 * them, always with the diff in front of the person clicking.
 */

import { useEffect, useState } from 'react'
import { qs, read, write } from './api.js'
import { t } from './copy.js'
import { Graph } from './graph.js'
import {
  Button, DiffBlock, Icon, Pill, SegmentedTabs, Tag, TextShimmer,
} from './primitives.js'
import {
  Empty, ErrorLine, Meta, PageHeader, Row, RowMenu, SearchInput, Status, TabStrip, UndoToast, layout, tabItems, when,
} from './ui.js'

type Mode = 'pages' | 'sources' | 'review' | 'trash' | 'graph'

interface PageSummary {
  id: string
  slug: string
  title: string
  summary?: string
  status: 'draft' | 'reviewed' | 'stale'
  citations?: number
  chars?: number
  updatedAt?: number
}

interface PageView extends Omit<PageSummary, 'citations'> {
  content: string
  confidence?: string
  citations?: Array<{ id: string; sourceTitle?: string; quote: string; locator?: string }>
  backlinks?: Array<{ id: string; title: string }>
  reviewedAt?: number
}

interface Source {
  id: string
  title: string
  kind: string
  uri?: string
  chars: number
  createdAt: number
}

interface Suggestion {
  id: string
  kind: string
  targetId: string
  title: string
  payload: string
  status: string
  createdAt: number
}

interface Revision {
  id: string
  reason?: string
  status?: string
  createdAt: number
  chars?: number
}

interface TrashEntry {
  id: string
  title: string
  status: string
  deletedAt: number
}

interface ClaimCheck {
  ok: boolean
  activeClaims: string[]
  missing: string[]
}

const STATUS_FILTERS = ['', 'draft', 'reviewed', 'stale'] as const

const DIFF_LABELS = {
  codeLabel: '正文',
  wrapLabel: '换行显示',
  unwrapLabel: '取消换行',
  copy: '复制',
  copied: '已复制',
  collapseAria: '收起差异',
  expandAria: (hidden: number) => `展开其余 ${hidden} 行`,
  collapse: '收起',
  expand: (hidden: number) => `展开其余 ${hidden} 行`,
}

export function WikiTab(props: { version: number; onChanged: () => void }) {
  const [mode, setMode] = useState<Mode>('pages')

  return (
    <div style={{ display: 'flex', flexDirection: 'column', flex: '1 1 auto', minHeight: 0 }}>
      <TabStrip>
        <SegmentedTabs
          label={t('tab.wiki')}
          size="sm"
          value={mode}
          onChange={(value) => setMode(value as Mode)}
          items={tabItems([
            ['pages', t('wiki.pages')],
            ['sources', t('wiki.sources')],
            ['review', t('wiki.queue')],
            ['trash', t('wiki.trash')],
            ['graph', t('wiki.graph')],
          ] as const, 'wiki')}
        />
      </TabStrip>
      {mode === 'pages' ? <Pages {...props} /> : null}
      {mode === 'sources' ? <Sources version={props.version} onChanged={props.onChanged} /> : null}
      {mode === 'review' ? <Review version={props.version} onChanged={props.onChanged} /> : null}
      {mode === 'trash' ? <Trash version={props.version} onChanged={props.onChanged} /> : null}
      {mode === 'graph' ? <Graph /> : null}
    </div>
  )
}

/** Pages: filter, list, detail, editor, revisions. */
function Pages(props: { version: number; onChanged: () => void }) {
  const [status, setStatus] = useState<'' | 'draft' | 'reviewed' | 'stale'>('')
  const [search, setSearch] = useState('')
  const [applied, setApplied] = useState('')
  const [pages, setPages] = useState<PageSummary[]>([])
  const [selected, setSelected] = useState('')
  const [page, setPage] = useState<PageView | null>(null)
  const [revisions, setRevisions] = useState<Revision[]>([])
  const [draft, setDraft] = useState('')
  const [editing, setEditing] = useState(false)
  const [check, setCheck] = useState<ClaimCheck | null>(null)
  const [feedback, setFeedback] = useState('')
  const [diff, setDiff] = useState<{ oldText: string; newText: string; path: string } | null>(null)
  const [creating, setCreating] = useState(false)
  const [title, setTitle] = useState('')
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  const [toast, setToast] = useState('')

  const reload = async () => {
    setError('')
    try {
      const result = await read<{ pages: PageSummary[] }>(`wiki/pages${qs({ status, query: applied })}`)
      setPages(result.pages || [])
    } catch (reason) {
      setError(String((reason as Error).message || reason))
    }
  }

  const openPage = async (id: string) => {
    setSelected(id)
    setError('')
    setDiff(null)
    try {
      const result = await read<{ page: PageView }>(`wiki/page${qs({ id })}`)
      setPage(result.page)
      setDraft(result.page.content || '')
      const revs = await read<{ revisions: Revision[] }>(`wiki/revisions${qs({ id })}`)
      setRevisions(revs.revisions || [])
    } catch (reason) {
      setError(String((reason as Error).message || reason))
    }
  }

  useEffect(() => { void reload() }, [status, applied])

  useEffect(() => {
    if (props.version === 0) return
    void reload()
    if (selected && !editing) void openPage(selected)
  }, [props.version])

  const run = async (action: string, body: Record<string, unknown>, after?: () => Promise<void> | void) => {
    setBusy(true)
    setError('')
    try {
      await write(action, body)
      await (after ? after() : Promise.resolve())
      props.onChanged()
    } catch (reason) {
      setError(String((reason as Error).message || reason))
    } finally {
      setBusy(false)
    }
  }

  const review = (decision: 'accept' | 'reject' | 'stale') => {
    if (!page) return
    void run('wiki/review', { id: page.id, decision, feedback }, async () => {
      setFeedback('')
      await openPage(page.id)
      await reload()
    })
  }

  const save = (nextStatus: 'draft' | 'reviewed') => {
    if (!page) return
    void run('wiki/page/save', { id: page.id, content: draft, status: nextStatus, ...(feedback ? { feedback } : {}) }, async () => {
      setEditing(false)
      setCheck(null)
      await openPage(page.id)
      await reload()
    })
  }

  const remove = async (id: string) => {
    await run('wiki/page/delete', { id }, async () => {
      setPage(null)
      setSelected('')
      await reload()
      setToast(t('wiki.deleted'))
    })
  }

  const openRevision = async (revisionId: string) => {
    if (!page) return
    setError('')
    try {
      const result = await read<{ revision: { content: string; reason?: string } }>(`wiki/revision${qs({ id: revisionId })}`)
      setDiff({ oldText: String(result.revision.content || ''), newText: page.content || '', path: page.title })
    } catch (reason) {
      setError(String((reason as Error).message || reason))
    }
  }

  const createPage = async () => {
    await run('wiki/page/create', { title }, async () => {
      setCreating(false)
      setTitle('')
      await reload()
    })
  }

  return (
    <>
      <div style={{ ...layout.toolbar, padding: '10px 0' }}>
        <SearchInput value={search} placeholder={t('search')} onChange={setSearch} onSubmit={() => setApplied(search.trim())} />
        {STATUS_FILTERS.map((value) => (
          <Pill key={value || 'all'} active={status === value} onClick={() => setStatus(value)}>
            {value ? t(`status.${value}` as 'status.draft') : t('all')}
          </Pill>
        ))}
        <Button variant="outline" size="sm" icon={<Icon.Plus />} onClick={() => setCreating((value) => !value)}>
          {t('wiki.new')}
        </Button>
      </div>

      {creating ? (
        <div style={{ ...layout.toolbar, paddingBottom: 10 }}>
          <input
            autoFocus
            value={title}
            placeholder={t('wiki.title')}
            aria-label={t('wiki.title')}
            onChange={(event) => setTitle(event.target.value)}
            onKeyDown={(event) => { if (event.key === 'Enter') void createPage() }}
            style={{ flex: '1 1 220px', padding: '6px 8px', borderRadius: 6, border: '1px solid var(--dsw-border-subtle, rgba(127,127,127,0.3))', background: 'transparent', color: 'inherit', font: 'inherit' }}
          />
          <Button variant="primary" size="sm" disabled={!title.trim() || busy} onClick={() => void createPage()}>{t('save')}</Button>
          <Button variant="ghost" size="sm" onClick={() => setCreating(false)}>{t('cancel')}</Button>
        </div>
      ) : null}

      <ErrorLine message={error} />

      <div style={layout.body}>
        <div style={layout.list}>
          {pages.length === 0 ? <Empty title={t('wiki.empty')} hint={t('wiki.emptyHint')} /> : pages.map((entry) => (
            <Row
              key={entry.id}
              title={entry.title}
              active={selected === entry.id}
              onClick={() => { setEditing(false); void openPage(entry.id) }}
              meta={(
                <>
                  <Status value={entry.status} label={t(`status.${entry.status}` as 'status.draft')} />
                  {entry.citations ? <span>{entry.citations} {t('wiki.citations')}</span> : null}
                  <span>{when(entry.updatedAt)}</span>
                </>
              )}
              menu={(
                <RowMenu
                  label={t('actions')}
                  items={[
                    { id: 'open', label: t('open'), onSelect: () => void openPage(entry.id) },
                    { id: 'accept', label: t('accept'), onSelect: () => void run('wiki/review', { id: entry.id, decision: 'accept' }, reload) },
                    { id: 'stale', label: t('wiki.stale'), onSelect: () => void run('wiki/review', { id: entry.id, decision: 'stale' }, reload) },
                    { id: 'delete', label: t('delete'), danger: true, onSelect: () => void remove(entry.id) },
                  ]}
                />
              )}
            />
          ))}
        </div>

        <div style={layout.detail}>
          {!page ? <Empty title={t('select')} /> : (
            <>
              <PageHeader
                kicker={t('wiki.page')}
                title={page.title}
                subtitle={(
                  <>
                    <Status value={page.status} label={t(`status.${page.status}` as 'status.draft')} />
                    {page.updatedAt ? <span>{t('wiki.updated')} {when(page.updatedAt)}</span> : null}
                    {page.citations?.length ? <span>{page.citations.length} {t('wiki.citations')}</span> : null}
                  </>
                )}
                actions={(
                  <>
                    <Button variant="primary" size="sm" disabled={busy} onClick={() => review('accept')}>{t('accept')}</Button>
                    <Button variant="outline" size="sm" disabled={busy} onClick={() => review('reject')}>{t('reject')}</Button>
                    <Button variant="outline" size="sm" disabled={busy} onClick={() => review('stale')}>{t('wiki.stale')}</Button>
                    <Button
                      variant="ghost"
                      size="sm"
                      icon={editing ? <Icon.Close /> : <Icon.Edit />}
                      onClick={() => { setEditing((value) => !value); setCheck(null) }}
                    >
                      {editing ? t('cancel') : t('edit')}
                    </Button>
                  </>
                )}
              />

              {page.summary ? <div style={{ ...layout.muted, marginTop: 6 }}>{page.summary}</div> : null}

              {editing ? (
                <div style={layout.section}>
                  <textarea
                    value={draft}
                    aria-label={t('wiki.content')}
                    onChange={(event) => { setDraft(event.target.value); setCheck(null) }}
                    style={{ width: '100%', minHeight: 320, padding: 10, borderRadius: 8, border: '1px solid var(--dsw-border-subtle, rgba(127,127,127,0.28))', background: 'transparent', color: 'inherit', fontFamily: 'var(--dsw-font-mono, ui-monospace, monospace)', fontSize: 12.5, lineHeight: 1.6, resize: 'vertical' }}
                  />
                  <div style={layout.toolbar}>
                    <Button variant="ghost" size="sm" icon={<Icon.Check />} onClick={async () => {
                      setError('')
                      try {
                        setCheck(await write<ClaimCheck>('wiki/page/check', { id: page.id, content: draft }))
                      } catch (reason) {
                        setError(String((reason as Error).message || reason))
                      }
                    }}>
                      {t('wiki.check')}
                    </Button>
                    <Button variant="outline" size="sm" disabled={busy} onClick={() => save('draft')}>{t('wiki.saveDraft')}</Button>
                    <Button variant="primary" size="sm" disabled={busy} onClick={() => save('reviewed')}>{t('wiki.saveReviewed')}</Button>
                  </div>
                  {check ? (
                    <div>
                      <div style={check.ok ? layout.ok : layout.warn}>
                        {check.ok ? t('wiki.claimsOk') : t('wiki.claimsMissing', { n: check.missing.length })}
                      </div>
                      {check.missing.map((quote) => <div key={quote} style={layout.muted}>· {quote}</div>)}
                    </div>
                  ) : null}
                  <input
                    value={feedback}
                    placeholder={t('wiki.feedback')}
                    aria-label={t('wiki.feedback')}
                    onChange={(event) => setFeedback(event.target.value)}
                    style={{ padding: '6px 8px', borderRadius: 6, border: '1px solid var(--dsw-border-subtle, rgba(127,127,127,0.28))', background: 'transparent', color: 'inherit', font: 'inherit' }}
                  />
                </div>
              ) : (
                <pre style={layout.prose}>{page.content}</pre>
              )}

              {page.citations?.length ? (
                <div style={layout.section}>
                  <div style={layout.kicker}>{t('wiki.citations')}</div>
                  {page.citations.map((citation) => (
                    <div key={citation.id}>
                      <Meta>
                        <Icon.Link />
                        <strong style={{ fontWeight: 550 }}>{citation.sourceTitle}</strong>
                        {citation.locator ? <span>{citation.locator}</span> : null}
                      </Meta>
                      <div style={layout.muted}>{citation.quote}</div>
                    </div>
                  ))}
                </div>
              ) : null}

              {revisions.length > 0 ? (
                <div style={layout.section}>
                  <div style={layout.kicker}>{t('wiki.revisions')}</div>
                  {revisions.map((revision) => (
                    <Row
                      key={revision.id}
                      title={revision.status ? t(`status.${revision.status}` as 'status.draft') : (revision.reason || '—')}
                      onClick={() => void openRevision(revision.id)}
                      meta={<><Icon.Clock /><span>{when(revision.createdAt)}</span>{revision.chars ? <span>{revision.chars} chars</span> : null}</>}
                    />
                  ))}
                  {diff ? <div style={{ marginTop: 8 }}><DiffBlock diffs={[{ path: diff.path, oldText: diff.oldText, newText: diff.newText }]} labels={DIFF_LABELS} /></div> : null}
                </div>
              ) : null}
            </>
          )}
        </div>
      </div>
      {toast ? <UndoToast text={toast} onDone={() => setToast('')} /> : null}
    </>
  )
}

/** Sources: what the pages cite, plus the one import form a person needs. */
function Sources(props: { version: number; onChanged: () => void }) {
  const [sources, setSources] = useState<Source[]>([])
  const [open, setOpen] = useState(false)
  const [title, setTitle] = useState('')
  const [uri, setUri] = useState('')
  const [content, setContent] = useState('')
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)

  const reload = async () => {
    setError('')
    try {
      const result = await read<{ sources: Source[] }>('wiki/sources')
      setSources(result.sources || [])
    } catch (reason) {
      setError(String((reason as Error).message || reason))
    }
  }

  useEffect(() => { void reload() }, [props.version])

  const add = async () => {
    setBusy(true)
    setError('')
    try {
      await write('wiki/source/add', { content, ...(title.trim() ? { title: title.trim() } : {}), ...(uri.trim() ? { uri: uri.trim() } : {}) })
      setTitle('')
      setUri('')
      setContent('')
      setOpen(false)
      await reload()
      props.onChanged()
    } catch (reason) {
      setError(String((reason as Error).message || reason))
    } finally {
      setBusy(false)
    }
  }

  return (
    <>
      <div style={{ ...layout.toolbar, padding: '10px 0' }}>
        <Button variant="outline" size="sm" icon={<Icon.Plus />} onClick={() => setOpen((value) => !value)}>{t('wiki.sourceAdd')}</Button>
      </div>
      <ErrorLine message={error} />
      {open ? (
        <div style={{ ...layout.toolbar, alignItems: 'flex-start', paddingBottom: 10 }}>
          <div style={{ display: 'flex', flexDirection: 'column', gap: 6, flex: '1 1 320px' }}>
            <input value={title} placeholder={t('wiki.title')} aria-label={t('wiki.title')} onChange={(event) => setTitle(event.target.value)} style={inputStyle} />
            <input value={uri} placeholder="https://…" aria-label={t('wiki.sourceUri')} onChange={(event) => setUri(event.target.value)} style={inputStyle} />
            <textarea value={content} placeholder={t('wiki.content')} aria-label={t('wiki.content')} onChange={(event) => setContent(event.target.value)} style={{ ...inputStyle, minHeight: 120 }} />
          </div>
          <Button variant="primary" size="sm" disabled={busy || !content.trim()} onClick={() => void add()}>{t('save')}</Button>
        </div>
      ) : null}
      {sources.length === 0 ? <Empty title={t('wiki.sourceEmpty')} /> : (
        <div style={{ display: 'flex', flexDirection: 'column', gap: 2, overflow: 'auto' }}>
          {sources.map((source) => (
            <Row
              key={source.id}
              title={source.title}
              meta={(
                <>
                  <Tag tone="outline">{source.kind}</Tag>
                  <span>{source.chars} chars</span>
                  <span>{when(source.createdAt)}</span>
                  {source.uri ? <span>{source.uri}</span> : null}
                </>
              )}
            />
          ))}
        </div>
      )}
    </>
  )
}

/** Review queue: each suggestion opens with the diff it would write. */
function Review(props: { version: number; onChanged: () => void }) {
  const [suggestions, setSuggestions] = useState<Suggestion[]>([])
  const [selected, setSelected] = useState('')
  const [preview, setPreview] = useState<{ oldText: string; newText: string; path: string } | null>(null)
  const [evidence, setEvidence] = useState<string[]>([])
  const [loaded, setLoaded] = useState(false)
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  const [feedback, setFeedback] = useState('')

  const reload = async () => {
    setError('')
    try {
      const result = await read<{ suggestions: Suggestion[] }>('wiki/suggestions?status=pending')
      setSuggestions(result.suggestions || [])
    } catch (reason) {
      setError(String((reason as Error).message || reason))
    }
  }

  useEffect(() => { void reload() }, [props.version])

  const open = async (suggestion: Suggestion) => {
    setSelected(suggestion.id)
    setPreview(null)
    setEvidence([])
    setLoaded(false)
    setError('')
    try {
      const page = await read<{ page: PageView }>(`wiki/page${qs({ id: suggestion.targetId })}`)
      let payload: { content?: string; summary?: string; evidence?: unknown[]; sourceId?: string; quote?: string } = {}
      try {
        payload = JSON.parse(suggestion.payload || '{}')
      } catch { /* a malformed payload leaves the page body as the only truth */ }
      const next = typeof payload.content === 'string' && payload.content.trim() ? payload.content : page.page.content || ''
      // Only a body suggestion has something to diff; a citation or merge
      // suggestion is judged by its evidence, the way Cockpit Harness does it.
      setPreview(next === (page.page.content || '') ? null : { oldText: page.page.content || '', newText: next, path: page.page.title })
      const lines = (payload.evidence || [])
        .map((item) => (typeof item === 'string' ? item : String((item as { quote?: string })?.quote || '')))
        .map((line) => line.trim())
        .filter(Boolean)
      if (payload.summary) lines.unshift(payload.summary)
      if (payload.quote) lines.unshift(payload.quote)
      setEvidence([...new Set(lines)])
      setLoaded(true)
    } catch (reason) {
      setError(String((reason as Error).message || reason))
    }
  }

  const decide = async (decision: 'accept' | 'reject') => {
    if (!selected) return
    setBusy(true)
    setError('')
    try {
      await write('wiki/suggestion/resolve', { id: selected, decision, ...(feedback ? { feedback } : {}) })
      setSelected('')
      setPreview(null)
      setEvidence([])
      setLoaded(false)
      setFeedback('')
      await reload()
      props.onChanged()
    } catch (reason) {
      setError(String((reason as Error).message || reason))
    } finally {
      setBusy(false)
    }
  }

  return (
    <>
      <ErrorLine message={error} />
      <div style={layout.body}>
        <div style={layout.list}>
          {suggestions.length === 0 ? <Empty title={t('wiki.suggestion.empty')} /> : suggestions.map((suggestion) => (
            <Row
              key={suggestion.id}
              title={suggestion.title}
              active={selected === suggestion.id}
              onClick={() => void open(suggestion)}
              meta={<><Tag tone="info">{suggestion.kind}</Tag><span>{when(suggestion.createdAt)}</span></>}
            />
          ))}
        </div>
        <div style={layout.detail}>
          {!selected ? <Empty title={t('select')} hint={t('wiki.reviewHint')} /> : (
            <>
              <div style={layout.toolbar}>
                <Button variant="primary" size="sm" disabled={busy} onClick={() => void decide('accept')}>{t('wiki.suggestion.accept')}</Button>
                <Button variant="outline" size="sm" disabled={busy} onClick={() => void decide('reject')}>{t('wiki.suggestion.reject')}</Button>
                <input value={feedback} placeholder={t('wiki.feedback')} aria-label={t('wiki.feedback')} onChange={(event) => setFeedback(event.target.value)} style={{ ...inputStyle, flex: '1 1 200px' }} />
              </div>
              {evidence.length > 0 ? (
                <div style={layout.section}>
                  <div style={layout.kicker}>{t('wiki.evidence')}</div>
                  {evidence.map((line) => <div key={line} style={layout.muted}>· {line}</div>)}
                </div>
              ) : null}
              {preview ? (
                <div style={layout.section}>
                  <div style={layout.kicker}>{t('wiki.diff')}</div>
                  <DiffBlock diffs={[{ path: preview.path, oldText: preview.oldText, newText: preview.newText }]} labels={DIFF_LABELS} />
                </div>
              ) : !loaded ? <TextShimmer active>{t('loading')}</TextShimmer> : <div style={layout.muted}>{t('wiki.noBodyChange')}</div>}
            </>
          )}
        </div>
      </div>
    </>
  )
}

/** Trash: restore or purge, with the count in front of the destructive action. */
function Trash(props: { version: number; onChanged: () => void }) {
  const [entries, setEntries] = useState<TrashEntry[]>([])
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  const [toast, setToast] = useState('')

  const reload = async () => {
    setError('')
    try {
      const result = await read<{ pages: TrashEntry[] }>('wiki/trash')
      setEntries(result.pages || [])
    } catch (reason) {
      setError(String((reason as Error).message || reason))
    }
  }

  useEffect(() => { void reload() }, [props.version])

  const act = async (action: string, body: Record<string, unknown>, message: string) => {
    setBusy(true)
    setError('')
    try {
      await write(action, body)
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
    <>
      <div style={{ ...layout.toolbar, padding: '10px 0' }}>
        <Button
          variant="outline"
          size="sm"
          icon={<Icon.Trash />}
          disabled={busy || entries.length === 0}
          onClick={() => void act('wiki/trash/purge', {}, t('wiki.purged'))}
        >
          {t('wiki.purge')}
        </Button>
      </div>
      <ErrorLine message={error} />
      {entries.length === 0 ? <Empty title={t('wiki.trash.empty')} /> : (
        <div style={{ display: 'flex', flexDirection: 'column', gap: 2, overflow: 'auto' }}>
          {entries.map((entry) => (
            <Row
              key={entry.id}
              title={entry.title}
              meta={<><Status value={entry.status} label={t(`status.${entry.status}` as 'status.draft')} /><span>{when(entry.deletedAt)}</span></>}
              menu={(
                <RowMenu
                  label={t('actions')}
                  items={[
                    { id: 'restore', label: t('wiki.restore'), onSelect: () => void act('wiki/trash/restore', { id: entry.id }, t('wiki.restored')) },
                    { id: 'purge', label: t('delete'), danger: true, onSelect: () => void act('wiki/trash/purge', { id: entry.id }, t('wiki.purged')) },
                  ]}
                />
              )}
            />
          ))}
        </div>
      )}
      {toast ? <UndoToast text={toast} onDone={() => setToast('')} /> : null}
    </>
  )
}

/** One input shape for the small inline forms. */
const inputStyle = {
  padding: '6px 8px',
  borderRadius: 6,
  border: '1px solid var(--dsw-border-subtle, rgba(127,127,127,0.28))',
  background: 'transparent',
  color: 'inherit',
  font: 'inherit',
} as const
