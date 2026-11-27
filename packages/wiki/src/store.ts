/**
 * Native LLM Wiki store, ported from Cockpit Harness `plugins/notes`.
 *
 * The model is Source → Page → Citation → Review. The invariants that matter:
 * - agents and curation only write `draft` pages;
 * - a `reviewed` or `stale` page can only be replaced through a pending suggestion;
 * - a human-owned claim that would disappear blocks the write.
 */

import { mkdirSync } from 'node:fs'
import { readFile, readdir, stat, writeFile, mkdir } from 'node:fs/promises'
import { join, resolve, dirname } from 'node:path'
import {
  bulletsInSection,
  hashText,
  normalizeMarkdown,
  expandPath,
  readJson,
  scoreFields,
  slugify,
  snippet,
  tokens,
  writeJsonAtomic,
} from 'spin-cockpit-shared'
import type {
  CurateIssue,
  CurateResult,
  PageStatus,
  PageSummary,
  SearchHit,
  SourceKind,
  VaultFile,
  VaultIndex,
  WikiCitation,
  WikiClaim,
  WikiData,
  WikiPage,
  WikiSource,
  WikiSuggestion,
} from './types.js'

const EMPTY: WikiData = {
  version: 2,
  sources: [],
  pages: [],
  citations: [],
  revisions: [],
  reviews: [],
  claims: [],
  suggestions: [],
  log: [],
  trash: [],
  vaultPath: '',
}

const SECTION_POINTS = '要点'
const SECTION_EXCERPT = '原文摘录'
const SECTION_RELATED = '相关'

function now(): number {
  return Date.now()
}

function clone<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T
}

function compact(text: string): string {
  return normalizeMarkdown(text).replace(/\s+/g, ' ').trim()
}

function firstParagraph(markdown: string): string {
  return normalizeMarkdown(markdown)
    .split(/\n{2,}/)
    .map((part) => part.replace(/^#+\s*/, '').trim())
    .find((part) => part && !part.startsWith('```')) || ''
}

function firstHeading(markdown: string): string {
  return (normalizeMarkdown(markdown).match(/^#\s+(.+)$/m) || [])[1]?.trim() || ''
}

function titleFromSource(source: WikiSource): string {
  const heading = firstHeading(source.content)
  if (heading && heading.length >= 2 && heading.length <= 80) return heading
  const base = source.title.replace(/\.[a-z0-9]+$/i, '').replace(/[._-]+/g, ' ').trim()
  return base || 'Untitled source'
}

function sectionBody(markdown: string, heading: string): string {
  const lines = normalizeMarkdown(markdown).split('\n')
  const wanted = heading.toLowerCase()
  let inside = false
  const body: string[] = []
  for (const line of lines) {
    const match = /^#{1,6}\s+(.+)$/.exec(line)
    if (match) {
      inside = (match[1] || '').trim().toLowerCase() === wanted
      continue
    }
    if (inside) body.push(line)
  }
  return body.join('\n').trim()
}

function skeletonContent(title: string, summary: string, excerpt: string, related: string[]): string {
  return [
    `# ${title}`,
    '',
    summary ? `> ${summary}` : '',
    '',
    `## ${SECTION_POINTS}`,
    '',
    '- 待整理',
    '',
    `## ${SECTION_EXCERPT}`,
    '',
    excerpt || '（source 没有正文）',
    '',
    `## ${SECTION_RELATED}`,
    '',
    ...(related.length > 0 ? related.map((link) => `- [[${link}]]`) : ['- 待补充']),
  ].filter((line, index, all) => !(line === '' && all[index - 1] === '')).join('\n').trim()
}

const VAULT_IGNORE = new Set(['.obsidian', '.git', '.trash', 'node_modules'])
const VAULT_MAX_BYTES = 5 * 1024 * 1024
const VAULT_MAX_FILES = 5000

function posix(value: string): string {
  return String(value).replace(/\\/g, '/')
}

function vaultTitle(raw: string, relative: string): string {
  const front = String(raw || '').match(/^---\r?\n([\s\S]*?)\r?\n---/)
  const frontTitle = front?.[1]?.match(/^title\s*:\s*(.+)$/mi)?.[1]?.trim().replace(/^["']|["']$/g, '')
  const heading = String(raw || '').match(/^#\s+(.+)$/m)?.[1]?.trim()
  return String(frontTitle || heading || relative.split('/').pop()?.replace(/\.md$/i, '') || relative).slice(0, 200)
}

function lineDiff(before: string, after: string): { added: string[]; removed: string[]; truncated: boolean } {
  const a = String(before || '').split('\n')
  const b = String(after || '').split('\n')
  if (a.length > 2000 || b.length > 2000) return { added: [], removed: [], truncated: true }
  const dp = Array.from({ length: a.length + 1 }, () => new Uint32Array(b.length + 1))
  for (let i = a.length - 1; i >= 0; i -= 1) {
    for (let j = b.length - 1; j >= 0; j -= 1) {
      dp[i]![j] = a[i] === b[j] ? (dp[i + 1]![j + 1] as number) + 1 : Math.max(dp[i + 1]![j] as number, dp[i]![j + 1] as number)
    }
  }
  const added: string[] = []
  const removed: string[] = []
  let i = 0
  let j = 0
  while (i < a.length && j < b.length) {
    if (a[i] === b[j]) { i += 1; j += 1; continue }
    if ((dp[i + 1]![j] as number) >= (dp[i]![j + 1] as number)) removed.push(a[i++] as string)
    else added.push(b[j++] as string)
  }
  while (i < a.length) removed.push(a[i++] as string)
  while (j < b.length) added.push(b[j++] as string)
  return { added, removed, truncated: false }
}

export interface PageView extends WikiPage {
  citations: Array<WikiCitation & { sourceTitle: string }>
  backlinks: Array<{ id: string; title: string }>
}

export class WikiStore {
  readonly dir: string
  readonly file: string
  private data: WikiData = clone(EMPTY)
  private seq = 0
  private loaded = false
  private writeChain: Promise<void> = Promise.resolve()
  private vaultCache: VaultIndex | null = null

  constructor(dir: string) {
    this.dir = dir
    this.file = join(dir, 'wiki.json')
  }

  private async ensureLoaded(): Promise<void> {
    if (this.loaded) return
    mkdirSync(this.dir, { recursive: true })
    const raw = await readJson<Partial<WikiData>>(this.file, {})
    this.data = {
      ...clone(EMPTY),
      ...raw,
      sources: raw.sources || [],
      pages: raw.pages || [],
      citations: raw.citations || [],
      revisions: raw.revisions || [],
      reviews: raw.reviews || [],
      claims: raw.claims || [],
      suggestions: raw.suggestions || [],
      log: raw.log || [],
      trash: raw.trash || [],
      vaultPath: raw.vaultPath || '',
    }
    this.loaded = true
  }

  private id(prefix: string): string {
    this.seq += 1
    return `${prefix}${Date.now().toString(36)}${this.seq.toString(36)}`
  }

  private log(kind: string, text: string): void {
    this.data.log.unshift({ id: this.id('log'), kind, text, at: now() })
    if (this.data.log.length > 500) this.data.log.length = 500
  }

  /** Serialize writes and snapshot at call time so concurrent tools cannot clobber each other. */
  private async persist(): Promise<void> {
    const snapshot = clone(this.data)
    this.writeChain = this.writeChain.then(() => writeJsonAtomic(this.file, snapshot))
    await this.writeChain
  }

  private findPage(idOrSlug: string): WikiPage | undefined {
    const key = String(idOrSlug || '').trim()
    return this.data.pages.find((page) => page.id === key || page.slug === key || page.title === key)
  }

  private summary(page: WikiPage): PageSummary {
    return {
      id: page.id,
      slug: page.slug,
      title: page.title,
      summary: page.summary,
      status: page.status,
      updatedAt: page.updatedAt,
      citations: this.data.citations.filter((citation) => citation.pageId === page.id).length,
      sources: new Set(this.data.citations.filter((citation) => citation.pageId === page.id).map((citation) => citation.sourceId)).size,
    }
  }

  private activeClaims(pageId: string): WikiClaim[] {
    return this.data.claims.filter((claim) => claim.pageId === pageId && claim.status === 'active')
  }

  private missingClaims(pageId: string, content: string): WikiClaim[] {
    const body = compact(content)
    return this.activeClaims(pageId).filter((claim) => !body.includes(compact(claim.quote)))
  }

  private assertClaimsPreserved(pageId: string, content: string): void {
    const missing = this.missingClaims(pageId, content)
    if (missing.length === 0) return
    throw new Error(`refusing to write: ${missing.length} human claim(s) would be lost — ${missing.map((claim) => JSON.stringify(claim.quote)).join(', ')}`)
  }

  private recordRevision(page: WikiPage, reason: string): void {
    this.data.revisions.push({
      id: this.id('rev'),
      pageId: page.id,
      content: page.content,
      status: page.status,
      reason,
      createdAt: now(),
    })
    if (this.data.revisions.length > 5000) this.data.revisions.splice(0, this.data.revisions.length - 5000)
  }

  private captureClaims(page: WikiPage, from: string): void {
    const bullets = bulletsInSection(page.content, SECTION_POINTS)
    const existing = this.activeClaims(page.id)
    const seen = new Set<string>()
    for (const bullet of bullets) {
      const quote = bullet.replace(/^[-*]\s*/, '').trim()
      if (quote.length < 4 || quote === '待整理') continue
      const normalized = compact(quote)
      const claim = existing.find((item) => compact(item.quote) === normalized)
      if (claim) {
        claim.checkedAt = now()
        seen.add(claim.id)
      } else {
        const created: WikiClaim = {
          id: this.id('claim'),
          pageId: page.id,
          quote,
          kind: 'line',
          provenance: 'human',
          from,
          status: 'active',
          checkedAt: now(),
        }
        this.data.claims.push(created)
        seen.add(created.id)
      }
    }
    for (const claim of existing) {
      if (!seen.has(claim.id)) claim.status = 'removed'
    }
  }

  private suggest(page: WikiPage, kind: WikiSuggestion['kind'], payload: unknown): WikiSuggestion {
    const suggestion: WikiSuggestion = {
      id: this.id('sug'),
      kind,
      targetId: page.id,
      title: page.title,
      payload: JSON.stringify(payload),
      baseHash: hashText(page.content),
      status: 'pending',
      feedback: '',
      createdAt: now(),
    }
    this.data.suggestions.push(suggestion)
    this.log('suggestion.create', `${kind} ${page.title}`)
    return suggestion
  }

  async status(): Promise<Record<string, unknown>> {
    await this.ensureLoaded()
    return {
      dataFile: this.file,
      pages: this.data.pages.length,
      sources: this.data.sources.length,
      drafts: this.data.pages.filter((page) => page.status === 'draft').length,
      reviewed: this.data.pages.filter((page) => page.status === 'reviewed').length,
      stale: this.data.pages.filter((page) => page.status === 'stale').length,
      citations: this.data.citations.length,
      claims: this.data.claims.filter((claim) => claim.status === 'active').length,
      pendingSuggestions: this.data.suggestions.filter((suggestion) => suggestion.status === 'pending').length,
    }
  }

  async listPages(filter: { status?: PageStatus; query?: string } = {}): Promise<PageSummary[]> {
    await this.ensureLoaded()
    const query = filter.query ? tokens(filter.query) : []
    return this.data.pages
      .filter((page) => !filter.status || page.status === filter.status)
      .filter((page) => query.length === 0 || scoreFields([
        { text: page.title, weight: 5 },
        { text: page.summary, weight: 3 },
        { text: page.content, weight: 1 },
      ], query) > 0)
      .sort((a, b) => b.updatedAt - a.updatedAt)
      .map((page) => this.summary(page))
  }

  async getPage(idOrSlug: string): Promise<PageView> {
    await this.ensureLoaded()
    const page = this.findPage(idOrSlug)
    if (!page) throw new Error(`page not found: ${idOrSlug}`)
    const citations = this.data.citations
      .filter((citation) => citation.pageId === page.id)
      .map((citation) => ({
        ...citation,
        sourceTitle: this.data.sources.find((source) => source.id === citation.sourceId)?.title || '(missing source)',
      }))
    const backlinks = this.data.pages
      .filter((other) => other.id !== page.id && other.content.includes(`[[${page.title}]]`))
      .map((other) => ({ id: other.id, title: other.title }))
    return { ...clone(page), citations, backlinks }
  }

  async createPage(input: { title: string; summary?: string | undefined; content?: string | undefined; sourceIds?: string[] | undefined }): Promise<PageSummary> {
    await this.ensureLoaded()
    const title = String(input.title || '').trim()
    if (!title) throw new Error('page title is required')
    const slug = slugify(title)
    const existing = this.data.pages.find((page) => page.slug === slug || page.title.toLowerCase() === title.toLowerCase())
    if (existing) throw new Error(`page already exists: ${existing.title} (${existing.id})`)
    const createdAt = now()
    const page: WikiPage = {
      id: this.id('page'),
      slug,
      title,
      summary: String(input.summary || '').trim(),
      content: normalizeMarkdown(input.content || skeletonContent(title, input.summary || '', '', [])),
      status: 'draft',
      confidence: 'medium',
      sourceIds: [...new Set(input.sourceIds || [])],
      createdAt,
      updatedAt: createdAt,
    }
    this.data.pages.push(page)
    this.recordRevision(page, 'create')
    this.log('page.create', page.title)
    await this.persist()
    return this.summary(page)
  }

  /**
   * Agent-facing write. Existing reviewed/stale pages become suggestions; a
   * draft write must preserve every active human claim.
   */
  async writePage(input: {
    title: string
    content: string
    summary?: string | undefined
    sourceIds?: string[] | undefined
    confidence?: WikiPage['confidence'] | undefined
  }): Promise<Record<string, unknown>> {
    await this.ensureLoaded()
    const title = String(input.title || '').trim()
    const content = normalizeMarkdown(input.content || '')
    if (!title) throw new Error('page title is required')
    if (!content) throw new Error('page content is required')
    const existing = this.data.pages.find((page) => page.slug === slugify(title) || page.title.toLowerCase() === title.toLowerCase())

    if (!existing) {
      const created = await this.createPage({ title, summary: input.summary, content, sourceIds: input.sourceIds })
      return { action: 'created', page: created }
    }

    if (existing.status !== 'draft') {
      const suggestion = this.suggest(existing, 'content', { content, summary: input.summary || existing.summary })
      await this.persist()
      return {
        action: 'suggested',
        suggestionId: suggestion.id,
        page: this.summary(existing),
        note: 'the page is reviewed or stale; the write is queued for human review instead of overwriting it',
      }
    }

    this.assertClaimsPreserved(existing.id, content)
    existing.content = content
    if (input.summary !== undefined) existing.summary = String(input.summary).trim()
    if (input.sourceIds) existing.sourceIds = [...new Set([...existing.sourceIds, ...input.sourceIds])]
    if (input.confidence) existing.confidence = input.confidence
    existing.updatedAt = now()
    this.recordRevision(existing, 'agent')
    this.log('page.agentWrite', existing.title)
    await this.persist()
    return { action: 'updated', page: this.summary(existing) }
  }

  /** Human save: may change any status, captures claims, records a review. */
  async saveHumanPage(input: {
    idOrSlug: string
    content?: string | undefined
    title?: string | undefined
    summary?: string | undefined
    status?: PageStatus | undefined
    feedback?: string | undefined
  }): Promise<PageSummary> {
    await this.ensureLoaded()
    const page = this.findPage(input.idOrSlug)
    if (!page) throw new Error(`page not found: ${input.idOrSlug}`)
    if (input.content !== undefined) page.content = normalizeMarkdown(input.content)
    if (input.title) page.title = String(input.title).trim()
    if (input.summary !== undefined) page.summary = String(input.summary).trim()
    if (input.status) page.status = input.status
    page.updatedAt = now()
    if (page.status === 'reviewed') page.reviewedAt = now()
    this.captureClaims(page, 'human')
    this.recordRevision(page, 'human')
    this.data.reviews.push({
      id: this.id('review'),
      pageId: page.id,
      status: page.status,
      feedback: String(input.feedback || ''),
      createdAt: now(),
    })
    this.log('page.humanWrite', page.title)
    await this.persist()
    return this.summary(page)
  }

  async reviewPage(input: { idOrSlug: string; decision: 'accept' | 'reject' | 'stale'; feedback?: string | undefined }): Promise<PageSummary> {
    await this.ensureLoaded()
    const page = this.findPage(input.idOrSlug)
    if (!page) throw new Error(`page not found: ${input.idOrSlug}`)
    const status: PageStatus = input.decision === 'accept' ? 'reviewed' : input.decision === 'stale' ? 'stale' : 'draft'
    page.status = status
    page.updatedAt = now()
    if (status === 'reviewed') page.reviewedAt = now()
    this.captureClaims(page, 'human')
    this.recordRevision(page, `review:${input.decision}`)
    this.data.reviews.push({
      id: this.id('review'),
      pageId: page.id,
      status,
      feedback: String(input.feedback || ''),
      createdAt: now(),
    })
    this.log('page.review', `${input.decision} ${page.title}`)
    await this.persist()
    return this.summary(page)
  }

  async importSource(input: { title?: string | undefined; content: string; kind?: SourceKind | undefined; uri?: string | undefined }): Promise<Record<string, unknown>> {
    await this.ensureLoaded()
    const content = String(input.content || '').trim()
    if (!content) throw new Error('source content is required')
    const hash = hashText(content)
    const uri = String(input.uri || '').trim()
    const existing = this.data.sources.find((source) => (uri && source.uri === uri) || source.hash === hash)
    if (existing) return { source: { ...existing, content: undefined }, duplicate: true }
    const createdAt = now()
    const source: WikiSource = {
      id: this.id('src'),
      title: String(input.title || '').trim() || `Source ${this.data.sources.length + 1}`,
      kind: input.kind || (uri.startsWith('http') ? 'url' : 'text'),
      uri,
      content,
      hash,
      createdAt,
    }
    this.data.sources.push(source)
    this.log('source.add', source.title)
    await this.persist()
    return { source: { ...source, content: undefined }, duplicate: false }
  }

  async listSources(): Promise<Array<Omit<WikiSource, 'content'> & { chars: number }>> {
    await this.ensureLoaded()
    return this.data.sources
      .map(({ content, ...source }) => ({ ...source, chars: content.length }))
      .sort((a, b) => b.createdAt - a.createdAt)
  }

  async generateFromSources(input: { sourceIds?: string[] | undefined; limit?: number | undefined } = {}): Promise<Record<string, unknown>> {
    await this.ensureLoaded()
    const wanted = input.sourceIds?.length
      ? this.data.sources.filter((source) => input.sourceIds?.includes(source.id))
      : this.data.sources
    const limit = Math.max(1, Math.min(Number(input.limit) || 20, 200))
    const created: PageSummary[] = []
    for (const source of wanted.slice(0, limit)) {
      const title = titleFromSource(source)
      const slug = slugify(title)
      if (this.data.pages.some((page) => page.slug === slug || page.title.toLowerCase() === title.toLowerCase())) continue
      const body = normalizeMarkdown(source.content)
      const summary = firstParagraph(body).slice(0, 240)
      const page = await this.createPage({
        title,
        summary,
        content: skeletonContent(title, summary, body.slice(0, 1200), []),
        sourceIds: [source.id],
      })
      if (summary) {
        this.data.citations.push({
          id: this.id('cite'),
          pageId: page.id,
          sourceId: source.id,
          quote: summary.slice(0, 300),
          locator: 'summary',
          createdAt: now(),
        })
      }
      created.push(page)
    }
    if (created.length > 0) {
      this.log('wiki.generate', `${created.length} pages`)
      await this.persist()
    }
    return { created: created.length, pages: created, totalSources: this.data.sources.length }
  }

  async search(query: string, limit = 40): Promise<SearchHit[]> {
    await this.ensureLoaded()
    const queryTokens = tokens(query)
    if (queryTokens.length === 0) return []
    const hits: SearchHit[] = []
    for (const page of this.data.pages) {
      const score = scoreFields([
        { text: page.title, weight: 5 },
        { text: page.summary, weight: 3 },
        { text: page.content, weight: 1 },
      ], queryTokens)
      if (score <= 0) continue
      hits.push({ ...this.summary(page), score, snippet: snippet(page.content, queryTokens) })
    }
    return hits
      .sort((a, b) => b.score - a.score || b.updatedAt - a.updatedAt)
      .slice(0, Math.max(1, Math.min(Number(limit) || 40, 200)))
  }

  async claimCheck(pageId: string, content: string): Promise<Record<string, unknown>> {
    await this.ensureLoaded()
    const page = this.findPage(pageId)
    if (!page) throw new Error(`page not found: ${pageId}`)
    const missing = this.missingClaims(page.id, content)
    return {
      page: this.summary(page),
      ok: missing.length === 0,
      activeClaims: this.activeClaims(page.id).map((claim) => claim.quote),
      missing: missing.map((claim) => claim.quote),
    }
  }

  async curate(input: { dryRun?: boolean | undefined } = {}): Promise<CurateResult> {
    await this.ensureLoaded()
    const dryRun = Boolean(input.dryRun)
    const protectedPages: PageSummary[] = []
    const issues: CurateIssue[] = []
    const updated: PageSummary[] = []
    const bySource = new Map<string, WikiPage[]>()
    for (const page of this.data.pages) {
      for (const sourceId of page.sourceIds) {
        const list = bySource.get(sourceId) || []
        list.push(page)
        bySource.set(sourceId, list)
      }
    }

    for (const page of this.data.pages) {
      if (page.status !== 'draft') {
        protectedPages.push(this.summary(page))
        continue
      }
      const missing = this.missingClaims(page.id, page.content)
      if (missing.length > 0) {
        issues.push({ pageId: page.id, title: page.title, reason: `would lose ${missing.length} human claim(s)` })
        continue
      }
      const related = new Set<string>()
      for (const sourceId of page.sourceIds) {
        for (const other of bySource.get(sourceId) || []) {
          if (other.id !== page.id) related.add(other.title)
        }
      }
      for (const match of page.content.matchAll(/\[\[([^\]]+)\]\]/g)) {
        if (match[1]) related.add(match[1].trim())
      }
      const points = bulletsInSection(page.content, SECTION_POINTS)
      const excerpt = sectionBody(page.content, SECTION_EXCERPT) || page.content.slice(0, 1200)
      const next = [
        `# ${page.title}`,
        '',
        page.summary ? `> ${page.summary}` : '',
        '',
        `## ${SECTION_POINTS}`,
        '',
        ...(points.length > 0 ? points.map((item) => `- ${item}`) : ['- 待整理']),
        '',
        `## ${SECTION_EXCERPT}`,
        '',
        excerpt,
        '',
        `## ${SECTION_RELATED}`,
        '',
        ...(related.size > 0 ? [...related].map((title) => `- [[${title}]]`) : ['- 待补充']),
      ].filter((line, index, all) => !(line === '' && all[index - 1] === '')).join('\n').trim()
      if (next === normalizeMarkdown(page.content)) continue
      if (!dryRun) {
        page.content = next
        page.updatedAt = now()
        this.recordRevision(page, 'curate')
      }
      updated.push(this.summary(page))
    }

    if (!dryRun && updated.length > 0) {
      this.log('wiki.curate', `${updated.length} pages`)
      await this.persist()
    }
    return { dryRun, pages: this.data.pages.length, updated, protected: protectedPages, issues }
  }


  async suggestionList(options: { status?: WikiSuggestion['status'] | undefined; limit?: number | undefined } = {}): Promise<WikiSuggestion[]> {
    await this.ensureLoaded()
    return this.data.suggestions
      .filter((suggestion) => !options.status || suggestion.status === options.status)
      .sort((a, b) => b.createdAt - a.createdAt)
      .slice(0, Math.max(1, Math.min(Number(options.limit) || 100, 500)))
  }

  /** Queue a model or deterministic curation result; accepted later by a human. */
  async suggestSummary(input: {
    pageId: string
    content: string
    summary?: string
    confidence?: WikiPage['confidence']
    evidence?: unknown[]
  }): Promise<Record<string, unknown>> {
    await this.ensureLoaded()
    const page = this.findPage(input.pageId)
    if (!page) throw new Error(`page not found: ${input.pageId}`)
    const suggestion = this.suggest(page, 'content', {
      content: normalizeMarkdown(input.content),
      summary: input.summary !== undefined ? String(input.summary) : page.summary,
      confidence: input.confidence || 'medium',
      evidence: input.evidence || [],
    })
    await this.persist()
    return { queued: true, suggestion }
  }

  /** Retrieval context for a model-backed answer or the extractive fallback. */
  async askContext(question: string, limit = 4): Promise<{
    question: string
    pages: Array<{ id: string; title: string; content: string }>
    hits: SearchHit[]
  }> {
    await this.ensureLoaded()
    const hits = await this.search(question, Math.max(4, limit * 2))
    const pages: Array<{ id: string; title: string; content: string }> = []
    for (const hit of hits) {
      const page = this.findPage(hit.id)
      if (!page || pages.some((item) => item.id === page.id)) continue
      pages.push({ id: page.id, title: page.title, content: page.content.slice(0, 4000) })
      if (pages.length >= limit) break
    }
    return { question, pages, hits: hits.slice(0, limit) }
  }

  /** Extractive answer used when no model route is available; every line carries a page ref. */
  async ask(question: string, limit = 4): Promise<Record<string, unknown>> {
    const context = await this.askContext(question, limit)
    if (context.pages.length === 0) {
      return { found: false, answer: 'No matching wiki pages.', citations: [], hits: [], via: 'extractive', question }
    }
    const queryTokens = tokens(question)
    const lines: string[] = []
    const citations: Array<Record<string, unknown>> = []
    context.pages.forEach((page, index) => {
      const paragraphs = page.content
        .split(/\n{2,}/)
        .map((paragraph) => paragraph.replace(/^#+\s*/, '').replace(/\s+/g, ' ').trim())
        .filter((paragraph) => paragraph.length >= 20)
      const scored = paragraphs
        .map((text) => ({ text, score: scoreFields([{ text, weight: 1 }], queryTokens) }))
        .sort((a, b) => b.score - a.score)
      const picked = scored.filter((item) => item.score > 0).slice(0, 2)
      const chosen = picked.length > 0 ? picked : scored.slice(0, 1)
      for (const item of chosen) lines.push(`- [${index + 1}] ${page.title}: ${item.text.slice(0, 320)}`)
      citations.push({
        ref: index + 1,
        pageId: page.id,
        title: page.title,
        quote: (chosen[0]?.text || '').slice(0, 200),
        locator: 'page',
      })
    })
    return {
      found: lines.length > 0,
      answer: lines.join('\n'),
      citations,
      hits: context.hits,
      via: 'extractive',
      question,
    }
  }

  /**
   * Deterministic maintenance suggestions: missing citations and duplicate
   * pages. Nothing is written to a page; `dryRun` only previews candidates.
   */
  async maintenance(options: { dryRun?: boolean } = {}): Promise<Record<string, unknown>> {
    await this.ensureLoaded()
    const dryRun = Boolean(options.dryRun)
    const created: WikiSuggestion[] = []
    const pending = new Set(this.data.suggestions.filter((suggestion) => suggestion.status === 'pending').map((suggestion) => `${suggestion.kind}:${suggestion.targetId}:${suggestion.payload}`))
    const make = (page: WikiPage, kind: WikiSuggestion['kind'], payload: Record<string, unknown>): void => {
      const key = `${kind}:${page.id}:${JSON.stringify(payload)}`
      if (pending.has(key)) return
      pending.add(key)
      if (dryRun) {
        created.push({
          id: 'dry-run',
          kind,
          targetId: page.id,
          title: page.title,
          payload: JSON.stringify(payload),
          baseHash: hashText(page.content),
          status: 'pending',
          feedback: '',
          createdAt: now(),
        })
      } else {
        created.push(this.suggest(page, kind, payload))
      }
    }

    for (const page of this.data.pages) {
      for (const sourceId of page.sourceIds) {
        if (this.data.citations.some((citation) => citation.pageId === page.id && citation.sourceId === sourceId)) continue
        const source = this.data.sources.find((item) => item.id === sourceId)
        if (!source) continue
        const queryTokens = tokens(`${page.title} ${page.summary}`)
        const paragraphs = source.content
          .split(/\n{2,}/)
          .map((paragraph) => paragraph.replace(/\s+/g, ' ').trim())
          .filter((paragraph) => paragraph.length >= 20)
        const best = paragraphs
          .map((text) => ({ text, score: scoreFields([{ text, weight: 1 }], queryTokens) }))
          .sort((a, b) => b.score - a.score)[0]
        make(page, 'citation', {
          sourceId,
          quote: (best?.text || source.content.slice(0, 300)).slice(0, 300),
          locator: 'auto',
        })
      }
    }

    const sameTopic = (a: WikiPage, b: WikiPage): boolean => {
      const ta = new Set(tokens(`${a.title} ${a.summary}`))
      const tb = new Set(tokens(`${b.title} ${b.summary}`))
      if (ta.size === 0 || tb.size === 0) return false
      let intersection = 0
      for (const token of ta) if (tb.has(token)) intersection += 1
      return intersection / (ta.size + tb.size - intersection) >= 0.45
        || a.title.toLowerCase() === b.title.toLowerCase()
    }
    for (let i = 0; i < this.data.pages.length; i += 1) {
      for (let j = i + 1; j < this.data.pages.length; j += 1) {
        const a = this.data.pages[i] as WikiPage
        const b = this.data.pages[j] as WikiPage
        const sharedSource = a.sourceIds.some((sourceId) => b.sourceIds.includes(sourceId))
        if (!sharedSource && !sameTopic(a, b)) continue
        const points = [...new Set([
          ...bulletsInSection(a.content, SECTION_POINTS),
          ...bulletsInSection(b.content, SECTION_POINTS),
        ])].filter((point) => point !== '待整理')
        const content = [
          `# ${a.title}`,
          '',
          a.summary || b.summary ? `> ${a.summary || b.summary}` : '',
          '',
          `## ${SECTION_POINTS}`,
          '',
          ...(points.length > 0 ? points.map((point) => `- ${point}`) : ['- 待整理']),
          '',
          `## ${SECTION_EXCERPT}`,
          '',
          `### ${a.title}`,
          '',
          a.content.slice(0, 800),
          '',
          `### ${b.title}`,
          '',
          b.content.slice(0, 800),
          '',
          `## ${SECTION_RELATED}`,
          '',
          `- [[${b.title}]]`,
        ].filter((line, index, all) => !(line === '' && all[index - 1] === '')).join('\n')
        make(a, 'merge', { title: a.title, content, pages: [a.id, b.id] })
      }
    }

    if (!dryRun && created.length > 0) {
      this.log('wiki.maintenance', `${created.length} suggestions`)
      await this.persist()
    }
    return { dryRun, created, count: created.length }
  }

  async resolveSuggestion(input: { id: string; decision: 'accept' | 'reject'; feedback?: string | undefined }): Promise<Record<string, unknown>> {
    await this.ensureLoaded()
    const suggestion = this.data.suggestions.find((item) => item.id === input.id)
    if (!suggestion) throw new Error(`suggestion not found: ${input.id}`)
    if (suggestion.status !== 'pending') return { suggestion, changed: false, note: `already ${suggestion.status}` }
    if (input.decision === 'reject') {
      suggestion.status = 'rejected'
      suggestion.feedback = String(input.feedback || '')
      suggestion.decidedAt = now()
      await this.persist()
      return { suggestion, changed: true }
    }
    let createdPageId = ''
    const page = this.data.pages.find((item) => item.id === suggestion.targetId)
    if (!page) {
      suggestion.status = 'needs_rebase'
      suggestion.feedback = 'target page is gone'
      suggestion.decidedAt = now()
      await this.persist()
      return { suggestion, changed: false }
    }
    if (hashText(page.content) !== suggestion.baseHash) {
      suggestion.status = 'needs_rebase'
      suggestion.feedback = 'page changed after the suggestion was created'
      suggestion.decidedAt = now()
      await this.persist()
      return { suggestion, changed: false }
    }
    if (suggestion.kind === 'content') {
      const payload = JSON.parse(suggestion.payload || '{}') as { content?: string; summary?: string }
      if (!payload.content) throw new Error('suggestion has no content payload')
      this.assertClaimsPreserved(page.id, payload.content)
      page.content = normalizeMarkdown(payload.content)
      if (payload.summary !== undefined) page.summary = String(payload.summary)
      page.updatedAt = now()
      this.recordRevision(page, `suggest:${suggestion.id}`)
    } else if (suggestion.kind === 'citation') {
      const payload = JSON.parse(suggestion.payload || '{}') as { sourceId?: string; quote?: string; locator?: string }
      if (!payload.sourceId) throw new Error('suggestion has no sourceId payload')
      if (!this.data.citations.some((citation) => citation.pageId === page.id && citation.sourceId === payload.sourceId)) {
        this.data.citations.push({
          id: this.id('cite'),
          pageId: page.id,
          sourceId: payload.sourceId,
          quote: String(payload.quote || '').slice(0, 1000),
          locator: String(payload.locator || ''),
          createdAt: now(),
        })
      }
      page.updatedAt = now()
      this.recordRevision(page, `suggest:${suggestion.id}`)
    } else if (suggestion.kind === 'merge') {
      const payload = JSON.parse(suggestion.payload || '{}') as { title?: string; content?: string; pages?: string[] }
      if (!payload.title || !payload.content) throw new Error('merge suggestion has no content payload')
      const existing = this.data.pages.find((item) => item.title.toLowerCase() === String(payload.title).toLowerCase())
      if (!existing) {
        const created = await this.createPage({
          title: String(payload.title),
          content: String(payload.content),
          summary: `Merged from ${suggestion.title}`,
          sourceIds: page.sourceIds,
        })
        createdPageId = created.id
      }
    } else {
      return { suggestion, changed: false, note: `unsupported suggestion kind: ${suggestion.kind}` }
    }
    suggestion.status = 'accepted'
    suggestion.feedback = String(input.feedback || '')
    suggestion.decidedAt = now()
    this.log('suggestion.accept', `${suggestion.kind} ${suggestion.title}`)
    await this.persist()
    return { suggestion, page: this.summary(page), changed: true, ...(createdPageId ? { createdPageId } : {}) }
  }

  async deleteSource(id: string): Promise<Record<string, unknown>> {
    await this.ensureLoaded()
    const before = this.data.sources.length
    this.data.sources = this.data.sources.filter((source) => source.id !== id)
    this.data.citations = this.data.citations.filter((citation) => citation.sourceId !== id)
    for (const page of this.data.pages) page.sourceIds = page.sourceIds.filter((sourceId) => sourceId !== id)
    if (this.data.sources.length === before) return { deleted: false }
    this.log('source.delete', id)
    await this.persist()
    return { deleted: true }
  }

  async deletePage(idOrSlug: string): Promise<Record<string, unknown>> {
    await this.ensureLoaded()
    const page = this.findPage(idOrSlug)
    if (!page) throw new Error(`page not found: ${idOrSlug}`)
    const citations = this.data.citations.filter((citation) => citation.pageId === page.id)
    this.data.trash.unshift({
      id: this.id('trash'),
      page: clone(page),
      citations,
      createdAt: now(),
    })
    this.data.pages = this.data.pages.filter((item) => item.id !== page.id)
    this.data.citations = this.data.citations.filter((citation) => citation.pageId !== page.id)
    this.data.claims = this.data.claims.filter((claim) => claim.pageId !== page.id)
    this.data.suggestions = this.data.suggestions.filter((suggestion) => suggestion.targetId !== page.id)
    this.log('page.delete', page.title)
    await this.persist()
    return { deleted: true, trashId: this.data.trash[0]?.id }
  }

  // ── local Markdown vault ──────────────────────────────────────────
  private vaultRoot(): string {
    if (!this.data.vaultPath) throw new Error('no vault is open; call cockpit_wiki_vault_open first')
    return resolve(this.data.vaultPath)
  }

  private withinVault(relative = ''): { root: string; full: string } {
    const root = this.vaultRoot()
    const full = resolve(root, String(relative || ''))
    if (full !== root && !full.startsWith(root + '/')) throw new Error('path must stay inside the vault')
    return { root, full }
  }

  async vaultIndex(force = false): Promise<VaultIndex> {
    await this.ensureLoaded()
    if (!this.data.vaultPath) return { path: '', files: [], indexedAt: 0, error: '' }
    const root = this.vaultRoot()
    if (!force && this.vaultCache && this.vaultCache.path === root && Date.now() - this.vaultCache.indexedAt < 1500) return this.vaultCache
    try {
      const info = await stat(root)
      if (!info.isDirectory()) throw new Error('not a directory')
      const files: VaultFile[] = []
      const walk = async (dir: string): Promise<void> => {
        let entries
        try { entries = await readdir(dir, { withFileTypes: true }) } catch { return }
        for (const entry of entries) {
          if (files.length >= VAULT_MAX_FILES) return
          if (entry.name.startsWith('.') && VAULT_IGNORE.has(entry.name)) continue
          const full = join(dir, entry.name)
          if (entry.isDirectory()) {
            if (VAULT_IGNORE.has(entry.name)) continue
            await walk(full)
          } else if (entry.isFile() && /\.md$/i.test(entry.name)) {
            try {
              const metadata = await stat(full)
              if (metadata.size > VAULT_MAX_BYTES) continue
              const raw = await readFile(full, 'utf8')
              const relative = posix(full.slice(root.length + 1))
              files.push({
                path: relative,
                title: vaultTitle(raw, relative),
                folder: posix(dirname(relative) === '.' ? '' : dirname(relative)),
                mtime: metadata.mtimeMs,
                size: metadata.size,
              })
            } catch { /* skip unreadable */ }
          }
        }
      }
      await walk(root)
      files.sort((a, b) => a.path.localeCompare(b.path))
      this.vaultCache = { path: root, files, indexedAt: Date.now(), error: '' }
    } catch (error) {
      this.vaultCache = { path: root, files: [], indexedAt: Date.now(), error: String((error as Error).message || error) }
    }
    return this.vaultCache
  }

  async vaultOpen(path: string): Promise<VaultIndex> {
    await this.ensureLoaded()
    const root = resolve(expandPath(path))
    this.data.vaultPath = root
    this.vaultCache = null
    this.log('vault.open', root)
    await this.persist()
    return this.vaultIndex(true)
  }

  async vaultRead(relative: string): Promise<VaultFile & { content: string }> {
    const { full } = this.withinVault(relative)
    if (!/\.md$/i.test(full)) throw new Error('only Markdown files are supported')
    const [raw, metadata] = await Promise.all([readFile(full, 'utf8'), stat(full)])
    if (metadata.size > VAULT_MAX_BYTES) throw new Error('file exceeds 5MB')
    const safe = posix(full.slice(this.vaultRoot().length + 1))
    return {
      path: safe,
      title: vaultTitle(raw, safe),
      folder: posix(dirname(safe) === '.' ? '' : dirname(safe)),
      content: raw,
      mtime: metadata.mtimeMs,
      size: metadata.size,
    }
  }

  async vaultWrite(input: { path: string; content: string; mtime?: number }): Promise<VaultFile & { content: string }> {
    const { full } = this.withinVault(input.path)
    if (!/\.md$/i.test(full)) throw new Error('only Markdown files are supported')
    if (input.mtime !== undefined) {
      try {
        const current = await stat(full)
        if (Math.abs(current.mtimeMs - Number(input.mtime)) > 1.5) throw new Error('file changed on disk; reopen it before saving')
      } catch (error) {
        if (String((error as Error).message || error).includes('changed on disk')) throw error
      }
    }
    await writeFile(full, String(input.content ?? ''), 'utf8')
    this.vaultCache = null
    this.log('vault.save', input.path)
    await this.persist()
    return this.vaultRead(input.path)
  }

  async vaultImport(input: { path?: string; limit?: number } = {}): Promise<Record<string, unknown>> {
    const index = await this.vaultIndex(true)
    const files = input.path ? [index.files.find((file) => file.path === input.path) || { path: input.path }] : index.files
    const limit = Math.max(1, Math.min(Number(input.limit) || 200, 1000))
    const imported: Array<Record<string, unknown>> = []
    const deduped: Array<Record<string, unknown>> = []
    for (const file of files.slice(0, limit)) {
      try {
        const read = await this.vaultRead(file.path)
        const result = await this.importSource({ title: read.title, content: read.content, kind: 'file', uri: `vault:${read.path}` })
        if (result.duplicate) deduped.push(result.source as Record<string, unknown>)
        else imported.push(result.source as Record<string, unknown>)
      } catch { /* skip unreadable file */ }
    }
    if (imported.length > 0) this.log('vault.import', `${imported.length} files`)
    return { imported: imported.length, deduped: deduped.length, files: imported.slice(0, 20) }
  }

  /** Write every page (with a citation appendix) to a Markdown export directory. */
  async exportMarkdown(): Promise<Record<string, unknown>> {
    await this.ensureLoaded()
    const dir = join(this.dir, 'export')
    await mkdir(dir, { recursive: true })
    const errors: string[] = []
    let count = 0
    const index: string[] = ['# Wiki export', '']
    for (const page of this.data.pages) {
      const citations = this.data.citations
        .filter((citation) => citation.pageId === page.id)
        .map((citation) => `- ${this.data.sources.find((source) => source.id === citation.sourceId)?.title || citation.sourceId}${citation.quote ? `: ${citation.quote}` : ''}`)
        .join('\n')
      const body = `${page.content || ''}\n\n${citations ? `## 引用\n\n${citations}\n` : ''}`
      const name = `${page.slug || slugify(page.title)}.md`
      try {
        await writeFile(join(dir, name), body, 'utf8')
        index.push(`- [${page.title}](${name}) · ${page.status}`)
        count += 1
      } catch (error) {
        errors.push(`${name}: ${String((error as Error).message || error)}`)
      }
    }
    await writeFile(join(dir, 'index.md'), index.join('\n') + '\n', 'utf8')
    this.log('wiki.export', `${count} pages → ${dir}`)
    return { dir, count, errors: errors.slice(0, 5) }
  }

  // ── trash / revisions ─────────────────────────────────────────────
  async trashList(): Promise<Array<{ id: string; title: string; status: PageStatus; deletedAt: number }>> {
    await this.ensureLoaded()
    return this.data.trash.map((entry) => ({
      id: entry.id,
      title: entry.page.title,
      status: entry.page.status,
      deletedAt: entry.createdAt,
    }))
  }

  async restoreTrash(id: string): Promise<Record<string, unknown>> {
    await this.ensureLoaded()
    const entry = this.data.trash.find((item) => item.id === id)
    if (!entry) throw new Error(`trash entry not found: ${id}`)
    if (!this.data.pages.some((page) => page.id === entry.page.id)) this.data.pages.unshift(clone(entry.page))
    for (const citation of entry.citations) {
      if (!this.data.citations.some((item) => item.id === citation.id)) this.data.citations.push(clone(citation))
    }
    this.data.trash = this.data.trash.filter((item) => item.id !== id)
    this.log('trash.restore', entry.page.title)
    await this.persist()
    return { restored: true, page: this.summary(entry.page) }
  }

  async purgeTrash(id?: string): Promise<Record<string, unknown>> {
    await this.ensureLoaded()
    const before = this.data.trash.length
    this.data.trash = id ? this.data.trash.filter((entry) => entry.id !== id) : []
    this.log('trash.purge', id || 'all')
    await this.persist()
    return { purged: before - this.data.trash.length }
  }

  async revisionList(pageId: string, limit = 50): Promise<Array<Record<string, unknown>>> {
    await this.ensureLoaded()
    const page = this.findPage(pageId)
    if (!page) throw new Error(`page not found: ${pageId}`)
    return this.data.revisions
      .filter((revision) => revision.pageId === page.id)
      .sort((a, b) => b.createdAt - a.createdAt)
      .slice(0, Math.max(1, Math.min(Number(limit) || 50, 200)))
      .map((revision) => ({
        id: revision.id,
        pageId: revision.pageId,
        status: revision.status,
        reason: revision.reason,
        createdAt: revision.createdAt,
        chars: revision.content.length,
      }))
  }

  async revisionGet(id: string): Promise<Record<string, unknown>> {
    await this.ensureLoaded()
    const revision = this.data.revisions.find((item) => item.id === id)
    if (!revision) throw new Error(`revision not found: ${id}`)
    return { ...revision }
  }

  async revisionDiff(id: string): Promise<Record<string, unknown>> {
    await this.ensureLoaded()
    const revision = this.data.revisions.find((item) => item.id === id)
    if (!revision) throw new Error(`revision not found: ${id}`)
    const page = this.data.pages.find((item) => item.id === revision.pageId)
    if (!page) throw new Error('page not found for this revision')
    return {
      revisionId: revision.id,
      pageId: page.id,
      title: page.title,
      reason: revision.reason,
      at: revision.createdAt,
      ...lineDiff(revision.content, page.content),
    }
  }

  async memoryMarkdown(maxChars = 12_000): Promise<string> {
    await this.ensureLoaded()
    const ordered = [
      ...this.data.pages.filter((page) => page.status === 'reviewed'),
      ...this.data.pages.filter((page) => page.status === 'stale'),
      ...this.data.pages.filter((page) => page.status === 'draft'),
    ]
    const lines: string[] = []
    let used = 0
    for (const page of ordered) {
      const entry = `- [${page.status}] ${page.title}${page.summary ? ` — ${compact(page.summary).slice(0, 160)}` : ''}`
      if (used + entry.length > maxChars) break
      lines.push(entry)
      used += entry.length
    }
    return lines.length > 0 ? `# Wiki memory\n\n${lines.join('\n')}` : '# Wiki memory\n\n(empty)'
  }

  async context(query: string | undefined, maxChars = 12_000): Promise<string> {
    await this.ensureLoaded()
    if (!query || !query.trim()) return this.memoryMarkdown(maxChars)
    const hits = await this.search(query, 8)
    const lines = hits.map((hit) => `- [${hit.status}] ${hit.title} — ${hit.snippet}`)
    const body = lines.join('\n')
    return `# Wiki context for: ${query}\n\n${body.slice(0, maxChars)}`
  }

  async graph(): Promise<Record<string, unknown>> {
    await this.ensureLoaded()
    const nodes = [
      ...this.data.pages.map((page) => ({ id: page.id, kind: 'page', title: page.title, status: page.status })),
      ...this.data.sources.map((source) => ({ id: source.id, kind: 'source', title: source.title, status: 'source' })),
    ]
    const edges = [
      ...this.data.citations.map((citation) => ({ from: citation.pageId, to: citation.sourceId, kind: 'citation' })),
      ...this.data.pages.flatMap((page) => [...page.content.matchAll(/\[\[([^\]]+)\]\]/g)]
        .map((match) => ({ from: page.id, to: match[1] || '', kind: 'link' }))),
    ]
    return { nodes, edges }
  }
}
