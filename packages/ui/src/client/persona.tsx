/**
 * People surface: cards, the pending-observation queue, the confirmed-fact
 * review queue, merge suggestions and conflicts.
 *
 * The rule this file must not break: a profile is an observation, not a
 * verdict. Confirm only confirms what already carries a quote or a source
 * reference, "retire" keeps history through `valid_to`, and a sensitive
 * observation never reaches the card or the injection text.
 */

import { useEffect, useState } from 'react'
import { qs, read, write } from './api.js'
import { t } from './copy.js'
import { Button, Icon, SegmentedTabs, Tag } from './primitives.js'
import { Empty, ErrorLine, Meta, Row, RowMenu, TabStrip, UndoToast, layout, tabItems, when } from './ui.js'

interface Person {
  id: string
  name: string
  relation?: string
  completeness?: number
  confirmed?: number
  pending?: number
  review?: number
  oneLiner?: string
}

interface CardRow {
  field: string
  label: string
  values: string[]
  conflict?: string | null
  evidence?: Array<{ id: string; value: string; quote: string; sourceKind: string; sourceRef: string }>
}

interface Card {
  person: Person
  sections: Array<{ id: string; title: string; rows: CardRow[] }>
  completeness?: number
  oneLiner?: string
}

interface Observation {
  id: string
  personId: string
  person: string
  field: string
  value: string
  quote?: string
  sourceKind?: string
  sourceRef?: string
  sensitive?: boolean
  conflict?: string
  createdAt?: number
}

interface MergeSuggestion {
  field: string
  label: string
  person: string
  personId: string
  keep: { id: string; value: string; evidence?: number }
  drop: { id: string; value: string; evidence?: number }
  score: number
}

interface Conflict {
  personId: string
  person: string
  field: string
  label: string
  value: string[]
  note: string
}

type Mode = 'people' | 'pending' | 'review' | 'merge' | 'conflicts'

export function PersonaTab(props: { version: number; onChanged: () => void }) {
  const [mode, setMode] = useState<Mode>('people')
  const [people, setPeople] = useState<Person[]>([])
  const [card, setCard] = useState<Card | null>(null)
  const [observations, setObservations] = useState<Observation[]>([])
  const [merges, setMerges] = useState<MergeSuggestion[]>([])
  const [conflicts, setConflicts] = useState<Conflict[]>([])
  const [selected, setSelected] = useState('')
  const [timeline, setTimeline] = useState<Array<Record<string, unknown>>>([])
  const [adding, setAdding] = useState(false)
  const [field, setField] = useState('')
  const [value, setValue] = useState('')
  const [quote, setQuote] = useState('')
  const [toast, setToast] = useState('')
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)

  const reload = async () => {
    setError('')
    try {
      if (mode === 'people') {
        const result = await read<{ people: Person[] }>('persona/people')
        setPeople(result.people || [])
      } else if (mode === 'pending') {
        const result = await read<{ observations: Observation[] }>('persona/pending?limit=200')
        setObservations(result.observations || [])
      } else if (mode === 'review') {
        const result = await read<{ observations: Observation[] }>('persona/review?limit=100')
        setObservations(result.observations || [])
      } else if (mode === 'merge') {
        const result = await read<{ suggestions: MergeSuggestion[] }>('persona/merge?limit=60')
        setMerges(result.suggestions || [])
      } else {
        const result = await read<{ conflicts: Conflict[] }>('persona/conflicts')
        setConflicts(result.conflicts || [])
      }
    } catch (reason) {
      setError(String((reason as Error).message || reason))
    }
  }

  useEffect(() => {
    setSelected('')
    setCard(null)
    setTimeline([])
    void reload()
  }, [mode])

  useEffect(() => {
    if (props.version === 0) return
    void reload()
    if (selected && !adding) void openPerson(selected)
  }, [props.version])

  const openPerson = async (id: string) => {
    setSelected(id)
    setError('')
    try {
      const result = await read<{ card: Card }>(`persona/card${qs({ id })}`)
      setCard(result.card)
      const events = await read<{ timeline: Array<Record<string, unknown>> }>(`persona/timeline${qs({ id })}`)
      setTimeline(events.timeline || [])
    } catch (reason) {
      setError(String((reason as Error).message || reason))
    }
  }

  const run = async (action: string, body: Record<string, unknown>, message?: string, refreshCard = false) => {
    setBusy(true)
    setError('')
    try {
      await write(action, body)
      await reload()
      if (refreshCard && selected) await openPerson(selected)
      props.onChanged()
      if (message) setToast(message)
    } catch (reason) {
      setError(String((reason as Error).message || reason))
    } finally {
      setBusy(false)
    }
  }

  const addFact = async () => {
    if (!selected) return
    await run('persona/manual', { personId: selected, field, value, ...(quote ? { quote } : {}) }, t('persona.factAdded'), true)
    setAdding(false)
    setField('')
    setValue('')
    setQuote('')
  }

  return (
    <div style={{ display: 'flex', flexDirection: 'column', flex: '1 1 auto', minHeight: 0 }}>
      <TabStrip>
        <SegmentedTabs
          label={t('tab.persona')}
          size="sm"
          value={mode}
          onChange={(next) => setMode(next as Mode)}
          items={tabItems([
            ['people', t('persona.people')],
            ['pending', t('persona.pending')],
            ['review', t('persona.review')],
            ['merge', t('persona.merge')],
            ['conflicts', t('persona.conflicts')],
          ] as const, 'persona')}
        />
      </TabStrip>

      <ErrorLine message={error} />

      <div style={layout.body}>
        <div style={layout.list}>
          {mode === 'people' ? (
            people.length === 0
              ? <Empty title={t('persona.empty')} hint={t('persona.emptyHint')} />
              : people.map((person) => (
                <Row
                  key={person.id}
                  title={person.name}
                  active={selected === person.id}
                  onClick={() => void openPerson(person.id)}
                  meta={(
                    <>
                      {person.relation ? <span>{person.relation}</span> : null}
                      {person.completeness !== undefined ? <span>{t('persona.completeness', { n: person.completeness })}</span> : null}
                      {person.pending ? <Tag tone="warning">{t('persona.pending')} {person.pending}</Tag> : null}
                    </>
                  )}
                />
              ))
          ) : null}

          {mode === 'pending' || mode === 'review' ? (
            observations.length === 0
              ? <Empty title={mode === 'pending' ? t('persona.pending.empty') : t('persona.review.empty')} />
              : observations.map((observation) => {
                const sourced = Boolean(observation.quote || observation.sourceRef)
                const items = mode === 'pending'
                  ? [
                    { id: 'accept', label: t('accept'), disabled: !sourced, onSelect: () => void run('persona/resolve', { id: observation.id, accept: true }, t('persona.confirmed')) },
                    { id: 'reject', label: t('reject'), danger: true, onSelect: () => void run('persona/resolve', { id: observation.id, accept: false }, t('persona.rejected')) },
                  ]
                  : [
                    { id: 'keep', label: t('persona.keep'), onSelect: () => void run('persona/keep', { id: observation.id }, t('persona.kept')) },
                    { id: 'drop', label: t('persona.drop'), danger: true, onSelect: () => void run('persona/drop', { id: observation.id }, t('persona.dropped')) },
                  ]
                return (
                  <Row
                    key={observation.id}
                    title={`${observation.person || t('persona.unknown')} · ${observation.field}`}
                    meta={(
                      <>
                        <span>{observation.value}</span>
                        {observation.sensitive ? <Tag tone="danger">sensitive</Tag> : null}
                        {observation.createdAt ? <span>{when(observation.createdAt)}</span> : null}
                      </>
                    )}
                    menu={<RowMenu label={t('actions')} items={items} />}
                  />
                )
              })
          ) : null}

          {mode === 'merge' ? (
            merges.length === 0 ? <Empty title={t('persona.merge.empty')} /> : merges.map((suggestion) => (
              <Row
                key={`${suggestion.keep.id}-${suggestion.drop.id}`}
                title={`${suggestion.person} · ${suggestion.label}`}
                meta={(
                  <>
                    <span>{suggestion.keep.value}</span>
                    <Icon.ChevronRight />
                    <span>{suggestion.drop.value}</span>
                    <Tag tone="outline">{suggestion.score}</Tag>
                  </>
                )}
                menu={(
                  <RowMenu
                    label={t('actions')}
                    items={[{ id: 'merge', label: t('persona.mergeApply'), onSelect: () => void run('persona/merge/apply', { keepId: suggestion.keep.id, dropId: suggestion.drop.id }, t('persona.merged')) }]}
                  />
                )}
              />
            ))
          ) : null}

          {mode === 'conflicts' ? (
            conflicts.length === 0 ? <Empty title={t('persona.conflict.empty')} /> : conflicts.map((conflict, index) => (
              <Row
                key={`${conflict.personId}-${conflict.field}-${index}`}
                title={`${conflict.person} · ${conflict.label}`}
                meta={<><span>{conflict.value.join(' / ')}</span><Tag tone="warning">{conflict.note}</Tag></>}
              />
            ))
          ) : null}
        </div>

        <div style={layout.detail}>
          {mode !== 'people' ? <Empty title={t('persona.queueHint')} /> : null}
          {mode === 'people' && !card ? <Empty title={t('select')} /> : null}
          {mode === 'people' && card ? (
            <>
              <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                <span style={{ fontSize: 17, fontWeight: 600 }}>{card.person.name}</span>
                {card.completeness !== undefined ? <Tag tone="outline">{t('persona.completeness', { n: card.completeness })}</Tag> : null}
              </div>
              <Meta>
                {card.person.relation ? <span>{card.person.relation}</span> : null}
                {card.person.confirmed !== undefined ? <span>{t('persona.confirmedCount', { n: card.person.confirmed })}</span> : null}
                {card.person.pending ? <span>{t('persona.pendingCount', { n: card.person.pending })}</span> : null}
              </Meta>
              {card.oneLiner || card.person.oneLiner ? <div style={{ ...layout.prose, marginTop: 6 }}>{card.oneLiner || card.person.oneLiner}</div> : null}
              <div style={{ ...layout.toolbar, marginTop: 10 }}>
                <Button variant="outline" size="sm" icon={<Icon.Plus />} onClick={() => setAdding((next) => !next)}>
                  {adding ? t('cancel') : t('persona.addFact')}
                </Button>
              </div>
              {adding ? (
                <div style={{ ...layout.toolbar, marginTop: 8 }}>
                  <input value={field} placeholder={t('persona.field')} aria-label={t('persona.field')} onChange={(event) => setField(event.target.value)} style={inputStyle} />
                  <input value={value} placeholder={t('persona.value')} aria-label={t('persona.value')} onChange={(event) => setValue(event.target.value)} style={inputStyle} />
                  <input value={quote} placeholder={t('persona.quote')} aria-label={t('persona.quote')} onChange={(event) => setQuote(event.target.value)} style={inputStyle} />
                  <Button variant="primary" size="sm" disabled={busy || !field.trim() || !value.trim()} onClick={() => void addFact()}>{t('save')}</Button>
                </div>
              ) : null}

              {card.sections.length === 0 ? <Empty title={t('persona.cardEmpty')} /> : null}
              {card.sections.map((section) => (
                <div key={section.id} style={layout.section}>
                  <div style={layout.kicker}>{section.title}</div>
                  {section.rows.map((row) => (
                    <div key={row.field}>
                      <Meta>
                        <strong style={{ fontWeight: 550 }}>{row.label}</strong>
                        <span>{row.values.join(' / ')}</span>
                        {row.conflict ? <Tag tone="warning">{t('persona.conflicts')}</Tag> : null}
                      </Meta>
                      {(row.evidence || []).map((evidence) => (
                        <div key={evidence.id} style={{ ...layout.muted, display: 'flex', alignItems: 'center', gap: 6 }}>
                          <span>{evidence.quote || evidence.value}</span>
                          <Tag tone="outline">{evidence.sourceKind}</Tag>
                          <RowMenu
                            label={t('actions')}
                            items={[{ id: 'drop', label: t('persona.drop'), danger: true, onSelect: () => void run('persona/drop', { id: evidence.id }, t('persona.dropped'), true) }]}
                          />
                        </div>
                      ))}
                    </div>
                  ))}
                </div>
              ))}

              {timeline.length > 0 ? (
                <div style={layout.section}>
                  <div style={layout.kicker}>{t('persona.timeline')}</div>
                  {timeline.map((item, index) => (
                    <Meta key={index}>
                      <Tag tone="outline">{String(item.field || item.kind || '—')}</Tag>
                      <span>{String(item.value || '')}</span>
                      {item.at ? <span>{when(item.at)}</span> : null}
                    </Meta>
                  ))}
                </div>
              ) : null}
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
  flex: '1 1 120px',
} as const
