/**
 * The Cockpit page: one header, one tab row, four stores.
 *
 * Renders in two places — the main panel opened from the left sidebar and the
 * `conversation.view` tab — so a review done from either surface is the same
 * request, and both look like the rest of the host.
 */

import { useEffect, useState } from 'react'
import { read, subscribe } from './api.js'
import { t } from './copy.js'
import { KnowledgeTab } from './kb.js'
import { MemoryTab } from './memory.js'
import { PersonaTab } from './persona.js'
import { Button, Icon, SegmentedTabs, Tag } from './primitives.js'
import { ErrorLine, PageHeader, layout, tabItems } from './ui.js'
import { WikiTab } from './wiki.js'

type Tab = 'wiki' | 'kb' | 'memory' | 'persona' | 'scene'

interface Overview {
  wiki?: { pages?: number; reviewed?: number; pendingSuggestions?: number }
  knowledge?: { documents?: number; chunks?: number }
  memory?: { byLayer?: Record<string, number>; notes?: number }
  persona?: { people?: number; pending?: number }
}

const TABS = ['wiki', 'kb', 'memory', 'persona', 'scene'] as const

export function CockpitPage(props: any) {
  const [tab, setTab] = useState<Tab>('wiki')
  const [overview, setOverview] = useState<Overview | null>(null)
  const [version, setVersion] = useState(0)
  const [live, setLive] = useState(false)
  const [error, setError] = useState('')

  const refresh = () => setVersion((value) => value + 1)

  useEffect(() => {
    const controller = new AbortController()
    read<Overview>('overview', controller.signal)
      .then(setOverview)
      .catch((reason) => { if (!controller.signal.aborted) setError(String((reason as Error).message || reason)) })
    return () => controller.abort()
  }, [version])

  useEffect(() => subscribe(() => setVersion((value) => value + 1), setLive), [])

  const stats = [
    overview?.wiki?.pages === undefined ? null : `${overview.wiki.pages} ${t('stat.pages')}`,
    overview?.wiki?.pendingSuggestions ? `${overview.wiki.pendingSuggestions} ${t('wiki.queue')}` : null,
    overview?.knowledge?.documents === undefined ? null : `${overview.knowledge.documents} ${t('stat.docs')}`,
    overview?.memory?.byLayer?.L4 === undefined ? null : `${overview.memory.byLayer.L4} ${t('stat.l4')}`,
    overview?.persona?.people === undefined ? null : `${overview.persona.people} ${t('stat.people')}`,
  ].filter((entry): entry is string => Boolean(entry))

  return (
    <div style={layout.page}>
      <PageHeader
        kicker={t('app')}
        title={t(`tab.${tab}` as 'tab.wiki')}
        subtitle={(
          <>
            {/* The scene tab carries its own summary inside the view; store counts here would be noise. */}
            {tab === 'scene' ? null : stats.map((entry) => <Tag key={entry} tone="outline">{entry}</Tag>)}
            <Tag tone={live ? 'success' : 'quiet'}>{live ? `● ${t('live')}` : `○ ${t('offline')}`}</Tag>
          </>
        )}
        actions={(
          <Button
            variant="ghost"
            size="sm"
            icon={<Icon.Refresh />}
            onClick={refresh}
          >
            {t('refresh')}
          </Button>
        )}
        tabs={(
          <SegmentedTabs
            label={t('app')}
            value={tab}
            onChange={(value) => setTab(value as Tab)}
            items={tabItems(TABS.map((value) => [value, t(`tab.${value}` as 'tab.wiki')] as const), 'cockpit-tab')}
          />
        )}
      />

      <div role="tabpanel" id={`cockpit-panel-${tab}`} aria-labelledby={`cockpit-tab-${tab}`} style={{ ...layout.body, paddingBottom: 16 }}>
        <div style={{ display: 'flex', flexDirection: 'column', flex: '1 1 auto', minWidth: 0, minHeight: 0 }}>
          <ErrorLine message={error} />
          {tab === 'wiki' ? <WikiTab version={version} onChanged={refresh} /> : null}
          {tab === 'kb' ? <KnowledgeTab version={version} onChanged={refresh} /> : null}
          {tab === 'memory' ? <MemoryTab version={version} onChanged={refresh} /> : null}
          {tab === 'persona' ? <PersonaTab version={version} onChanged={refresh} /> : null}
          {tab === 'scene' ? (
            typeof props?.renderSlot === 'function'
              ? props.renderSlot('cockpit.scene', {})
              : <div style={{ padding: '24px 4px', color: 'var(--dsw-text-tertiary, rgba(127,127,127,0.9))', fontSize: 12 }}>{t('scene.missing')}</div>
          ) : null}
        </div>
      </div>
    </div>
  )
}
