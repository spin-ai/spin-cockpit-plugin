/**
 * Chat export adapters, ported from Cockpit Harness
 * `electron/persona/chat-import.mjs`.
 *
 * Recognizes Telegram result.json, Feishu export JSON, WeChat text exports, and
 * CSVs with time/sender/text columns. If the format is not recognized it does
 * not guess: an empty result with warnings beats invented facts.
 */

export interface ChatMessage {
  speaker: string
  text: string
  at: number | null
}

export interface ChatParseResult {
  messages: ChatMessage[]
  format: string
  chatType?: 'group' | 'direct' | null
  warnings: string[]
}

const SYSTEM_SPEAKERS = new Set(['system', 'system message', '系统消息', '系统', '撤回', ''])

function clean(text: unknown): string {
  return String(text ?? '')
    .replace(/\u0000/g, '')
    .replace(/\u200b/g, '')
    .trim()
}

function telegramText(text: unknown): string {
  if (Array.isArray(text)) return text.map((part) => (typeof part === 'string' ? part : (part as { text?: string })?.text || '')).join('')
  return typeof text === 'string' ? text : ''
}

function tsOf(value: unknown): number | null {
  if (value === null || value === undefined || value === '') return null
  const n = Number(value)
  if (Number.isFinite(n) && n > 1e11) return n
  if (Number.isFinite(n) && n > 1e9) return n * 1000
  const date = new Date(String(value))
  return Number.isNaN(date.getTime()) ? null : date.getTime()
}

export function detectFormat(text: string): string {
  const raw = String(text || '').trim()
  if (!raw) return 'empty'
  if (raw.startsWith('{') || raw.startsWith('[')) {
    try {
      const data = JSON.parse(raw) as { messages?: unknown[]; data?: unknown[] }
      const list = Array.isArray(data) ? data : data.messages || data.data || []
      if (Array.isArray(list) && list.length > 0) {
        const sample = list.slice(0, 8) as Array<Record<string, unknown>>
        const has = (key: string) => sample.some((item) => item && item[key] !== undefined)
        if (has('from_id') || has('date_unixtime')) return 'telegram'
        if (sample.some((item) => item?.body || item?.msg_type)) return 'feishu'
        if (has('from') || has('author')) return 'json'
        if (has('sender')) return 'json'
      }
      return 'json'
    } catch {
      return 'text'
    }
  }
  const head = raw.split('\n').slice(0, 3).join('\n')
  if (/\t/.test(head) && /[tT]ime|时间/.test(head)) return 'csv'
  if (/^[^,]{1,20},[^,]{1,40},/m.test(head) && /时间|time|时间戳/i.test(head)) return 'csv'
  if (/\d{4}[-/]\d{1,2}[-/]\d{1,2}\s+\d{1,2}:\d{2}/.test(raw)) return 'wechat'
  if (/^[^:：]{1,24}[:：]\s*\S/m.test(raw)) return 'wechat'
  return 'text'
}

const GROUP_CHAT_TYPES = new Set(['private_group', 'private_supergroup', 'public_supergroup', 'private_channel', 'public_channel', 'group', 'supergroup', 'channel'])
const DIRECT_CHAT_TYPES = new Set(['personal_chat', 'saved_messages', 'private', 'p2p', 'direct'])

function chatTypeOf(value: unknown): 'group' | 'direct' | null {
  const type = String(value || '').toLowerCase()
  if (!type) return null
  if (GROUP_CHAT_TYPES.has(type)) return 'group'
  if (DIRECT_CHAT_TYPES.has(type)) return 'direct'
  return null
}

function parseTelegram(data: any): ChatParseResult {
  const messages: ChatMessage[] = []
  for (const item of data.messages || []) {
    if (item?.type && item.type !== 'message') continue
    const speaker = clean(item?.from)
    const text = clean(telegramText(item?.text))
    if (!speaker || !text) continue
    messages.push({ speaker, text, at: tsOf(item.date_unixtime) ?? tsOf(item.date) })
  }
  return {
    messages,
    format: 'telegram',
    chatType: chatTypeOf(data.type),
    warnings: messages.length > 0 ? [] : ['Telegram export has no usable message items'],
  }
}

function parseFeishu(data: any): ChatParseResult {
  const list = Array.isArray(data) ? data : data.messages || data.data || []
  const messages: ChatMessage[] = []
  for (const item of list) {
    const speaker = clean(item?.sender?.name || item?.sender_name || item?.from || item?.name)
    let text = clean(item?.text || item?.content)
    if (!text && typeof item?.body?.content === 'string') {
      try {
        const parsed = JSON.parse(item.body.content) as { text?: string; content?: string }
        text = clean(parsed.text || parsed.content || '')
      } catch {
        text = clean(item.body.content)
      }
    }
    if (!speaker || !text) continue
    messages.push({ speaker, text, at: tsOf(item?.create_time || item?.createTime || item?.time || item?.date) })
  }
  return {
    messages,
    format: 'feishu',
    chatType: chatTypeOf(data?.chat_type) || chatTypeOf(list[0]?.chat_type) || chatTypeOf(list[0]?.chatType),
    warnings: messages.length > 0 ? [] : ['Feishu export has no usable messages'],
  }
}

function parseWechat(text: string): ChatParseResult {
  const lines = String(text).replace(/\r/g, '').split('\n')
  const out: ChatMessage[] = []
  const warnings: string[] = []
  let pendingSpeaker = ''
  let pendingAt: number | null = null
  const header1 = /^(\d{4}[-/]\d{1,2}[-/]\d{1,2})[ T](\d{1,2}:\d{2}(?::\d{2})?)\s+(.{1,24})$/
  const header2 = /^(.{1,24}?)\s+(\d{4}[-/]\d{1,2}[-/]\d{1,2})[ T](\d{1,2}:\d{2}(?::\d{2})?)$/
  const inline = /^\[?(\d{4}[-/]\d{1,2}[-/]\d{1,2})?[ T]?(\d{1,2}:\d{2}(?::\d{2})?)?\]?\s*([^:：]{1,24})[:：]\s*(.+)$/
  for (const line of lines) {
    const value = line.trim()
    if (!value) continue
    if (/^-{2,}$/.test(value) || /^={2,}$/.test(value)) continue
    if (/^(以下为新消息|消息记录|聊天记录)/.test(value)) continue
    let match = value.match(header1)
    if (match) {
      pendingAt = tsOf(`${(match[1] as string).replace(/\//g, '-')}T${match[2]}`)
      pendingSpeaker = clean(match[3])
      continue
    }
    match = value.match(header2)
    if (match) {
      pendingSpeaker = clean(match[1])
      pendingAt = tsOf(`${(match[2] as string).replace(/\//g, '-')}T${match[3]}`)
      continue
    }
    match = value.match(inline)
    if (match && !/^\d+$/.test(clean(match[3]))) {
      const at = match[1] ? tsOf(`${(match[1] as string).replace(/\//g, '-')}T${match[2] || '00:00'}`) : pendingAt
      out.push({ speaker: clean(match[3]), text: clean(match[4]), at })
      continue
    }
    if (pendingSpeaker) {
      out.push({ speaker: pendingSpeaker, text: value, at: pendingAt })
      pendingSpeaker = ''
      continue
    }
    out.push({ speaker: 'unknown', text: value, at: pendingAt })
  }
  if (out.length === 0) warnings.push('WeChat text has no recognizable "speaker + content" lines')
  return { messages: out, format: 'wechat', warnings }
}

function parseCsv(text: string): ChatParseResult {
  const rows = String(text).replace(/\r/g, '').split('\n').filter((line) => line.trim())
  if (rows.length === 0) return { messages: [], format: 'csv', warnings: ['CSV is empty'] }
  const delimiter = rows[0]?.includes('\t') ? '\t' : ','
  const split = (line: string): string[] => {
    const out: string[] = []
    let current = ''
    let quoted = false
    for (const ch of line) {
      if (ch === '"') { quoted = !quoted; continue }
      if (ch === delimiter && !quoted) { out.push(current); current = ''; continue }
      current += ch
    }
    out.push(current)
    return out.map((value) => value.trim())
  }
  const head = split(rows[0] as string).map((value) => value.toLowerCase())
  const indexOf = (names: string[]) => head.findIndex((value) => names.some((name) => value.includes(name)))
  const timeIndex = indexOf(['时间', 'time', 'date'])
  const whoIndex = indexOf(['发送者', 'sender', 'from', '昵称', 'name'])
  const textIndex = indexOf(['内容', 'text', 'content', '消息', 'message'])
  if (textIndex < 0 || whoIndex < 0) {
    const messages = rows.map((line) => {
      const cells = split(line)
      return { speaker: clean(cells[1]), text: clean(cells.slice(2).join(delimiter)), at: tsOf(cells[0]) }
    }).filter((message) => message.speaker && message.text)
    return { messages, format: 'csv', warnings: messages.length > 0 ? ['No header recognized; assumed time/speaker/text'] : ['CSV has no usable rows'] }
  }
  const messages: ChatMessage[] = []
  for (const line of rows.slice(1)) {
    const cells = split(line)
    const speaker = clean(cells[whoIndex])
    const body = clean(cells[textIndex])
    if (!speaker || !body) continue
    messages.push({ speaker, text: body, at: timeIndex >= 0 ? tsOf(cells[timeIndex]) : null })
  }
  return { messages, format: 'csv', warnings: messages.length > 0 ? [] : ['CSV has no usable rows'] }
}

/** Generic fallback: JSON list or "speaker: text" lines. */
export function parseChatFallback(text: string): ChatParseResult {
  const raw = String(text || '').replace(/\r/g, '')
  const out: ChatMessage[] = []
  if (/^\s*[[{]/.test(raw)) {
    try {
      const data = JSON.parse(raw) as any
      const list = Array.isArray(data) ? data : data.messages || data.data || []
      for (const item of list) {
        const speaker = String(item.from || item.sender || item.author || item.name || '').trim()
        const body = String(item.text || item.content || item.message || '').trim()
        const at = item.date ? new Date(item.date).getTime() : null
        if (speaker && body) out.push({ speaker, text: body, at })
      }
      if (out.length > 0) return { messages: out, format: 'json', warnings: [] }
    } catch { /* fall through */ }
  }
  let pendingSpeaker = ''
  let pendingAt: number | null = null
  for (const line of raw.split('\n')) {
    const value = line.trim()
    if (!value) continue
    const head = value.match(/^(\d{4}[-/]\d{1,2}[-/]\d{1,2})[ T](\d{1,2}:\d{2}(?::\d{2})?)\s+(.{1,24})$/)
    if (head) {
      pendingAt = new Date(`${(head[1] as string).replace(/\//g, '-')}T${head[2]}`).getTime() || null
      pendingSpeaker = (head[3] as string).trim()
      continue
    }
    const inline = value.match(/^([^:：]{1,24})[:：]\s*(.+)$/)
    if (inline) { out.push({ speaker: (inline[1] as string).trim(), text: (inline[2] as string).trim(), at: pendingAt }); continue }
    if (pendingSpeaker) { out.push({ speaker: pendingSpeaker, text: value, at: pendingAt }); pendingSpeaker = ''; continue }
    out.push({ speaker: 'unknown', text: value, at: pendingAt })
  }
  return { messages: out, format: 'text', warnings: out.length > 0 ? [] : ['No messages recognized'] }
}

export function parseChatAuto(input: string, options: { format?: string } = {}): ChatParseResult {
  const raw = String(input || '')
  const detected = options.format && options.format !== 'auto' ? options.format : detectFormat(raw)
  try {
    if (detected === 'telegram') return parseTelegram(JSON.parse(raw))
    if (detected === 'feishu') return parseFeishu(JSON.parse(raw))
    if (detected === 'csv') return parseCsv(raw)
    if (detected === 'wechat') return parseWechat(raw)
  } catch (error) {
    return { messages: [], format: detected, warnings: [`${detected} parse failed: ${String((error as Error).message || error)}`] }
  }
  return parseChatFallback(raw)
}

export function summarize(messages: readonly ChatMessage[]): {
  messages: number
  people: number
  top: Array<{ name: string; n: number }>
  from: number | null
  to: number | null
  unknown: number
} {
  const speakers = new Map<string, number>()
  let oldest: number | null = null
  let newest: number | null = null
  for (const message of messages) {
    speakers.set(message.speaker, (speakers.get(message.speaker) || 0) + 1)
    if (message.at) {
      if (!oldest || message.at < oldest) oldest = message.at
      if (!newest || message.at > newest) newest = message.at
    }
  }
  return {
    messages: messages.length,
    people: speakers.size,
    top: [...speakers.entries()].sort((a, b) => b[1] - a[1]).slice(0, 5).map(([name, n]) => ({ name, n })),
    from: oldest,
    to: newest,
    unknown: messages.filter((message) => SYSTEM_SPEAKERS.has(message.speaker.toLowerCase()) || message.speaker === 'unknown').length,
  }
}
