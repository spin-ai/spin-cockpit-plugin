export type PageStatus = 'draft' | 'reviewed' | 'stale'
export type SourceKind = 'text' | 'url' | 'file'
export type SuggestionStatus = 'pending' | 'accepted' | 'rejected' | 'needs_rebase'

export interface WikiSource {
  id: string
  title: string
  kind: SourceKind
  uri: string
  content: string
  hash: string
  createdAt: number
}

export interface WikiPage {
  id: string
  slug: string
  title: string
  summary: string
  content: string
  status: PageStatus
  confidence: 'low' | 'medium' | 'high'
  sourceIds: string[]
  createdAt: number
  updatedAt: number
  reviewedAt?: number
}

export interface WikiCitation {
  id: string
  pageId: string
  sourceId: string
  quote: string
  locator: string
  createdAt: number
}

export interface WikiRevision {
  id: string
  pageId: string
  content: string
  status: PageStatus
  reason: string
  createdAt: number
}

export interface WikiReview {
  id: string
  pageId: string
  status: PageStatus
  feedback: string
  createdAt: number
}

/**
 * A human-owned sentence. Agents and deterministic curation must not drop it;
 * losing one blocks the write instead of silently rewriting knowledge.
 */
export interface WikiClaim {
  id: string
  pageId: string
  quote: string
  kind: 'line' | 'explicit'
  provenance: 'human' | 'carry'
  from: string
  status: 'active' | 'removed'
  checkedAt: number
}

export interface WikiSuggestion {
  id: string
  kind: 'content' | 'citation' | 'merge'
  targetId: string
  title: string
  payload: string
  baseHash: string
  status: SuggestionStatus
  feedback: string
  createdAt: number
  decidedAt?: number
}

export interface WikiLogEntry {
  id: string
  kind: string
  text: string
  at: number
}

export interface WikiTrashEntry {
  id: string
  page: WikiPage
  citations: WikiCitation[]
  createdAt: number
}

export interface WikiData {
  version: 2
  sources: WikiSource[]
  pages: WikiPage[]
  citations: WikiCitation[]
  revisions: WikiRevision[]
  reviews: WikiReview[]
  claims: WikiClaim[]
  suggestions: WikiSuggestion[]
  log: WikiLogEntry[]
  trash: WikiTrashEntry[]
  vaultPath: string
}

export interface VaultFile {
  path: string
  title: string
  folder: string
  mtime: number
  size: number
}

export interface VaultIndex {
  path: string
  files: VaultFile[]
  indexedAt: number
  error: string
}

export interface PageSummary {
  id: string
  slug: string
  title: string
  summary: string
  status: PageStatus
  updatedAt: number
  citations: number
  sources: number
}

export interface SearchHit extends PageSummary {
  score: number
  snippet: string
}

export interface CurateIssue {
  pageId: string
  title: string
  reason: string
}

export interface CurateResult {
  dryRun: boolean
  pages: number
  updated: PageSummary[]
  protected: PageSummary[]
  issues: CurateIssue[]
}
