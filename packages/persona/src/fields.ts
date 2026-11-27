/** Persona field taxonomy and decay/expiry rules, ported from `electron/persona/index.mjs`. */

export const FIELD_GROUPS = {
  basic: ['identity', 'role', 'situation', 'capability', 'taboo'],
  character: ['traits', 'value', 'goal'],
  behavior: ['decision', 'conflict', 'stress', 'commitment', 'communication'],
  voice: ['style', 'voice'],
  facts: ['preference', 'constraint', 'stance', 'event', 'relation'],
} as const

export type FieldGroup = keyof typeof FIELD_GROUPS
export const FIELDS = [...new Set(Object.values(FIELD_GROUPS).flat())] as string[]
export type Field = (typeof FIELDS)[number]

/** Fields where a newer confirmed value replaces an older one. */
export const SINGLE_VALUED: readonly string[] = ['identity', 'role', 'situation', 'value', 'goal']
/** Completeness only counts these groups; facts do not make a better profile. */
export const CARD_FIELDS: readonly string[] = [
  ...FIELD_GROUPS.basic,
  ...FIELD_GROUPS.character,
  ...FIELD_GROUPS.behavior,
  ...FIELD_GROUPS.voice,
]

export const FIELD_LABEL: Record<string, string> = {
  identity: '身份',
  role: '角色 / 职务',
  situation: '处境',
  capability: '擅长 / 短板',
  taboo: '雷区',
  traits: '性格',
  value: '价值观',
  goal: '目标 / 动机',
  decision: '决策依据',
  conflict: '冲突处理',
  stress: '压力反应',
  commitment: '承诺可靠性',
  communication: '沟通方式',
  style: '说话习惯',
  voice: '语气样本',
  preference: '偏好',
  constraint: '硬约束',
  stance: '立场',
  event: '事件',
  relation: '关系',
}

/** Days to halve the weight; voice details fade faster than identity. */
export const HALF_LIFE: Record<string, number> = {
  event: 7, commitment: 21, constraint: 45, situation: 30,
  style: 60, voice: 60, communication: 120, traits: 180, capability: 180,
  goal: 240, stance: 240, decision: 365, conflict: 365, stress: 365, preference: 365,
  identity: 730, role: 365, value: 730, taboo: 730, relation: 730,
}

/** These facts are true for a period; after the TTL they go to review instead of being "current". */
export const TTL_DAYS: Record<string, number> = { event: 45, commitment: 90, constraint: 90 }

export const FIELD_CAP: Record<string, number> = {
  voice: 3, style: 8, traits: 12, capability: 8, preference: 8, constraint: 8, stance: 8,
  event: 10, communication: 8, decision: 6, conflict: 6, stress: 4, commitment: 4,
}

export const SECTION_QUOTA: Record<string, number> = { behavior: 0.4, character: 0.3, voice: 0.15, basic: 0.1, facts: 0.05 }
export const FIELD_PRIORITY: Record<string, number> = { behavior: 1, character: 0.92, basic: 0.8, voice: 0.62, facts: 0.5 }
export const BASE_CONFIDENCE: Record<string, number> = { style: 0.5, voice: 0.65, traits: 0.52, taboo: 0.55 }
export function baseConfidence(field: string): number { return BASE_CONFIDENCE[field] ?? 0.55 }
export const SECTION_OF: Record<string, FieldGroup> = Object.entries(FIELD_GROUPS).reduce((acc, [section, list]) => {
  for (const field of list) acc[field] = section as FieldGroup
  return acc
}, {} as Record<string, FieldGroup>)

export const DAY = 86_400_000

/** Normalize full-width punctuation, spaces, and case before comparing values. */
export function normalizeValue(value: unknown): string {
  return String(value || '')
    .replace(/[\uFF01-\uFF5E]/g, (ch) => String.fromCharCode(ch.charCodeAt(0) - 0xfee0))
    .replace(/\s+/g, '')
    .replace(/[，。、；：！？,.;:!?"'“”‘’（）()【】[\]]/g, '')
    .toLowerCase()
}

export function bigrams(text: string): Set<string> {
  const value = normalizeValue(text)
  const out = new Set<string>()
  for (let index = 0; index < value.length - 1; index += 1) out.add(value.slice(index, index + 2))
  if (value.length === 1) out.add(value)
  return out
}

/** Bigram Jaccard similarity; used only to suggest merges, never to auto-merge. */
export function similarity(a: string, b: string): number {
  const A = bigrams(a)
  const B = bigrams(b)
  if (A.size === 0 || B.size === 0) return 0
  let intersection = 0
  for (const item of A) if (B.has(item)) intersection += 1
  return intersection / (A.size + B.size - intersection)
}

const REL_TIME: Array<[RegExp, number]> = [
  [/大后天/, 3], [/后天/, 2], [/明天/, 1],
  [/本周|这周|周内/, 7], [/下周|下个?星期/, 14], [/月底/, 31], [/下个?月/, 45],
  [/今年内?底|年底/, 120], [/今年/, 180], [/明年/, 540],
]

/** Expiry for time-sensitive fields, reading "next week / end of month / next year" from the quote. */
export function inferExpiry(field: string, value: string, quote: string, at = Date.now()): number | null {
  const ttl = TTL_DAYS[field]
  if (!ttl) return null
  const text = `${value || ''} ${quote || ''}`
  let days = ttl
  for (const [regex, distance] of REL_TIME) {
    if (regex.test(text)) { days = Math.max(ttl, distance); break }
  }
  return at + days * DAY
}

export function median(list: readonly number[]): number {
  if (list.length === 0) return 0
  const sorted = [...list].sort((a, b) => a - b)
  return sorted[Math.floor(sorted.length / 2)] as number
}

/** Weight used at read time: confidence × decay × evidence × quote trust. */
export function heatOf(input: {
  field: string
  confidence: number
  evidenceCount: number
  lastSeenAt: number | null
  validFrom: number | null
  createdAt: number
  quoteVerified: boolean | null
}, at = Date.now()): number {
  const halfLife = HALF_LIFE[input.field] ?? 180
  const base = input.lastSeenAt || input.validFrom || input.createdAt || at
  const days = Math.max(0, (at - base) / DAY)
  const decay = Math.pow(0.5, days / halfLife)
  const evidence = Math.log2(2 + (input.evidenceCount || 1))
  const trust = input.quoteVerified === false ? 0.6 : 1
  return Math.round((input.confidence || 0.6) * decay * evidence * trust * 1000) / 1000
}

export function levelOf(support: number): string {
  return support >= 4 ? 'high' : support >= 2 ? 'medium' : support ? 'low' : 'none'
}
