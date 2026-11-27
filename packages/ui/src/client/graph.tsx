/**
 * Wiki graph: two columns, deterministic layout, degree-sized nodes.
 *
 * Cockpit Harness filters the graph by node kind; so does this, and the node
 * radius follows the link count so the hubs are visible without a legend.
 */

import { useEffect, useMemo, useState } from 'react'
import { read } from './api.js'
import { t } from './copy.js'
import { Pill, TextShimmer } from './primitives.js'
import { Empty, ErrorLine, Meta, layout } from './ui.js'

interface Node {
  id: string
  kind: 'page' | 'source'
  title: string
  status: string
}

interface Edge {
  from: string
  to: string
  kind: string
}

const WIDTH = 880
const ROW = 26
const HEIGHT_MAX = 560
type Kind = 'all' | 'page' | 'source'

export function Graph() {
  const [nodes, setNodes] = useState<Node[]>([])
  const [edges, setEdges] = useState<Edge[]>([])
  const [kind, setKind] = useState<Kind>('all')
  const [error, setError] = useState('')
  const [loading, setLoading] = useState(true)

  useEffect(() => {
    const controller = new AbortController()
    read<{ nodes?: Node[]; edges?: Edge[] }>('wiki/graph', controller.signal)
      .then((result) => {
        setNodes(result.nodes || [])
        setEdges(result.edges || [])
      })
      .catch((reason) => { if (!controller.signal.aborted) setError(String((reason as Error).message || reason)) })
      .finally(() => setLoading(false))
    return () => controller.abort()
  }, [])

  const view = useMemo(() => {
    const degree = new Map<string, number>()
    for (const edge of edges) {
      degree.set(edge.from, (degree.get(edge.from) || 0) + 1)
      degree.set(edge.to, (degree.get(edge.to) || 0) + 1)
    }
    const kept = kind === 'all' ? nodes : nodes.filter((node) => node.kind === kind)
    const keptIds = new Set(kept.map((node) => node.id))
    const links = edges.filter((edge) => keptIds.has(edge.from) && keptIds.has(edge.to))
    const pages = kept.filter((node) => node.kind === 'page')
    const sources = kept.filter((node) => node.kind === 'source')
    const height = Math.min(HEIGHT_MAX, Math.max(pages.length, sources.length, 1) * ROW + 24)
    const place = (list: Node[], x: number) => {
      const step = list.length > 1 ? (height - 24) / (list.length - 1) : 0
      const map = new Map<string, { x: number; y: number }>()
      list.forEach((node, index) => map.set(node.id, { x, y: 12 + step * index }))
      return map
    }
    return { pages, sources, links, height, degree, left: place(pages, 150), right: place(sources, WIDTH - 150) }
  }, [nodes, edges, kind])

  if (error) return <ErrorLine message={error} />
  if (loading) return <div style={{ padding: 24 }}><TextShimmer active>{t('loading')}</TextShimmer></div>
  if (nodes.length === 0) return <Empty title={t('wiki.graphEmpty')} />

  const at = (id: string) => view.left.get(id) || view.right.get(id) || null

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 8, paddingTop: 10, overflow: 'auto' }}>
      <div style={layout.toolbar}>
        {(['all', 'page', 'source'] as const).map((value) => (
          <Pill key={value} active={kind === value} onClick={() => setKind(value)}>
            {value === 'all' ? t('all') : value === 'page' ? t('wiki.pages') : t('wiki.sources')}
          </Pill>
        ))}
        <Meta><span>{nodes.length} nodes · {edges.length} links</span></Meta>
      </div>
      <svg width={WIDTH} height={view.height} role="img" aria-label={t('wiki.graph')} style={{ maxWidth: '100%' }}>
        {view.links.map((edge, index) => {
          const from = at(edge.from)
          const to = at(edge.to)
          if (!from || !to) return null
          return (
            <line
              key={`${edge.from}-${edge.to}-${index}`}
              x1={from.x}
              y1={from.y}
              x2={to.x}
              y2={to.y}
              stroke={edge.kind === 'citation' ? 'var(--dsw-border-strong, rgba(127,127,127,0.4))' : 'var(--dsw-accent, rgba(77,107,254,0.5))'}
              strokeWidth={1}
              strokeDasharray={edge.kind === 'link' ? '4 3' : undefined}
            />
          )
        })}
        {view.pages.map((node) => {
          const position = view.left.get(node.id)
          if (!position) return null
          const size = Math.min(7, 3 + Math.sqrt(view.degree.get(node.id) || 1) * 1.4)
          return (
            <g key={node.id}>
              <circle cx={position.x} cy={position.y} r={size} fill="var(--dsw-accent-strong, #4d6bfe)" />
              <text x={position.x - size - 6} y={position.y + 4} textAnchor="end" fontSize={11.5} fill="currentColor">
                {node.title.slice(0, 26)}
              </text>
            </g>
          )
        })}
        {view.sources.map((node) => {
          const position = view.right.get(node.id)
          if (!position) return null
          const size = Math.min(7, 3 + Math.sqrt(view.degree.get(node.id) || 1) * 1.4)
          return (
            <g key={node.id}>
              <rect x={position.x - size / 2} y={position.y - size / 2} width={size} height={size} fill="var(--dsw-text-tertiary, rgba(127,127,127,0.75))" />
              <text x={position.x + size + 6} y={position.y + 4} fontSize={11.5} fill="var(--dsw-text-secondary, rgba(127,127,127,0.95))">
                {node.title.slice(0, 26)}
              </text>
            </g>
          )
        })}
      </svg>
    </div>
  )
}
