/** Pure formatting helpers for the Cockpit tool cards. */

export const TOOL_NAMES = [
  'cockpit_doc_read',
  'cockpit_office_render',
  'cockpit_vision_parse',
  'cockpit_vision_probe',
  'cockpit_kb_status',
  'cockpit_kb_ingest',
  'cockpit_kb_search',
  'cockpit_kb_read',
  'cockpit_kb_list',
  'cockpit_kb_remove',
  'cockpit_kb_reparse',
  'cockpit_kb_page_image',
  'cockpit_kb_ask',
  'cockpit_memory_overview',
  'cockpit_memory_context',
  'cockpit_memory_note_add',
  'cockpit_memory_note_list',
  'cockpit_memory_note_set',
  'cockpit_memory_note_rewrite',
  'cockpit_memory_note_decay',
  'cockpit_memory_note_remove',
  'cockpit_memory_entry_upsert',
  'cockpit_memory_entry_list',
  'cockpit_memory_entry_forget',
  'cockpit_memory_promote',
  'cockpit_memory_maintain',
  'cockpit_memory_suggestions',
  'cockpit_memory_suggestion_resolve',
  'cockpit_memory_mark_cited',
  'cockpit_memory_export',
  'cockpit_persona_people',
  'cockpit_persona_card',
  'cockpit_persona_pending',
  'cockpit_persona_resolve',
  'cockpit_persona_observe',
  'cockpit_persona_add_manual',
  'cockpit_persona_import',
  'cockpit_persona_review',
  'cockpit_persona_review_resolve',
  'cockpit_persona_merge_suggestions',
  'cockpit_persona_merge_apply',
  'cockpit_persona_conflicts',
  'cockpit_persona_as_of',
  'cockpit_persona_timeline',
  'cockpit_persona_drift',
  'cockpit_persona_inject',
  'cockpit_persona_ask',
  'cockpit_persona_stats',
  'cockpit_persona_merge_people',
  'cockpit_persona_remove',
  'cockpit_persona_one_liner',
  'cockpit_persona_export',
  'cockpit_wiki_status',
  'cockpit_wiki_search',
  'cockpit_wiki_page_get',
  'cockpit_wiki_page_write',
  'cockpit_wiki_source_add',
  'cockpit_wiki_source_list',
  'cockpit_wiki_generate',
  'cockpit_wiki_curate',
  'cockpit_wiki_claim_check',
  'cockpit_wiki_context',
  'cockpit_wiki_graph',
  'cockpit_wiki_ask',
  'cockpit_wiki_curate_llm',
  'cockpit_wiki_maintenance',
  'cockpit_wiki_suggestions',
  'cockpit_wiki_vault_open',
  'cockpit_wiki_vault_index',
  'cockpit_wiki_vault_read',
  'cockpit_wiki_vault_write',
  'cockpit_wiki_vault_import',
  'cockpit_wiki_export',
  'cockpit_wiki_trash',
  'cockpit_wiki_revisions',
  'cockpit_wiki_review',
  'cockpit_wiki_suggestion_resolve',
] as const

const LABELS: Record<string, string> = {
  cockpit_doc_read: '文档读取',
  cockpit_office_render: 'Office 渲染',
  cockpit_vision_parse: '视觉解析',
  cockpit_vision_probe: '视觉后端探测',
  cockpit_kb_status: '知识库状态',
  cockpit_kb_ingest: '知识库导入',
  cockpit_kb_search: '知识库搜索',
  cockpit_kb_read: '知识库读取',
  cockpit_kb_list: '知识库列表',
  cockpit_kb_remove: '知识库移除',
  cockpit_kb_reparse: '知识库重建',
  cockpit_kb_page_image: '知识库页图',
  cockpit_kb_ask: '知识库问答',
  cockpit_memory_overview: '记忆概览',
  cockpit_memory_context: '记忆注入',
  cockpit_memory_note_add: '记录观察',
  cockpit_memory_note_list: '观察列表',
  cockpit_memory_note_set: '观察确认',
  cockpit_memory_note_rewrite: '改写观察',
  cockpit_memory_note_decay: '观察衰减',
  cockpit_memory_note_remove: '删除观察',
  cockpit_memory_entry_upsert: '写入记忆',
  cockpit_memory_entry_list: '记忆列表',
  cockpit_memory_entry_forget: '记忆遗忘',
  cockpit_memory_promote: '观察晋升',
  cockpit_memory_maintain: '记忆维护',
  cockpit_memory_suggestions: '记忆建议',
  cockpit_memory_suggestion_resolve: '处理记忆建议',
  cockpit_memory_mark_cited: '记忆归因',
  cockpit_memory_export: '导出记忆',
  cockpit_persona_people: '人物列表',
  cockpit_persona_card: '人物卡',
  cockpit_persona_pending: '待确认观察',
  cockpit_persona_resolve: '确认人物观察',
  cockpit_persona_observe: '记录人物观察',
  cockpit_persona_add_manual: '手工添加事实',
  cockpit_persona_import: '导入聊天记录',
  cockpit_persona_review: '人物复核',
  cockpit_persona_review_resolve: '处理人物复核',
  cockpit_persona_merge_suggestions: '人物合并建议',
  cockpit_persona_merge_apply: '合并人物观察',
  cockpit_persona_conflicts: '人物冲突检测',
  cockpit_persona_as_of: '人物回看',
  cockpit_persona_timeline: '人物时间线',
  cockpit_persona_drift: '人物漂移',
  cockpit_persona_inject: '注入人物画像',
  cockpit_persona_ask: '人物问答',
  cockpit_persona_stats: '人物统计',
  cockpit_persona_merge_people: '合并人物',
  cockpit_persona_remove: '删除人物',
  cockpit_persona_one_liner: '人物一句话',
  cockpit_persona_export: '导出人物',
  cockpit_wiki_status: 'Wiki 状态',
  cockpit_wiki_search: 'Wiki 搜索',
  cockpit_wiki_page_get: 'Wiki 页面',
  cockpit_wiki_page_write: '写 Wiki 草稿',
  cockpit_wiki_source_add: 'Wiki 资料导入',
  cockpit_wiki_source_list: 'Wiki 资料列表',
  cockpit_wiki_generate: 'Wiki 生成草稿',
  cockpit_wiki_curate: 'Wiki 整理',
  cockpit_wiki_claim_check: 'Wiki 结论检查',
  cockpit_wiki_context: 'Wiki 上下文',
  cockpit_wiki_graph: 'Wiki 图谱',
  cockpit_wiki_ask: 'Wiki 问答',
  cockpit_wiki_curate_llm: 'Wiki 整理建议',
  cockpit_wiki_maintenance: 'Wiki 维护建议',
  cockpit_wiki_suggestions: 'Wiki 建议列表',
  cockpit_wiki_vault_open: '打开 Markdown 目录',
  cockpit_wiki_vault_index: 'Markdown 目录索引',
  cockpit_wiki_vault_read: '读取 Markdown',
  cockpit_wiki_vault_write: '写入 Markdown',
  cockpit_wiki_vault_import: '导入 Markdown',
  cockpit_wiki_export: '导出 Wiki',
  cockpit_wiki_trash: 'Wiki 回收站',
  cockpit_wiki_revisions: 'Wiki 版本',
  cockpit_wiki_review: 'Wiki 审核',
  cockpit_wiki_suggestion_resolve: '处理 Wiki 建议',
}

export function toolLabel(name: string): string {
  return LABELS[name] || name.replace(/^cockpit_/, '')
}

export function readArgsRaw(phase: string | undefined, block: any): string {
  if (!block) return ''
  if (phase === 'preparing') return String(block.argsRaw || '')
  return String(block.call?.argsRaw ?? block.argsRaw ?? '')
}

export function readResultText(block: any): string {
  if (!block) return ''
  if (!('content' in block)) return ''
  const parts: string[] = []
  for (const item of block.content || []) {
    if (item?.type === 'text') parts.push(String(item.text || ''))
    else parts.push(JSON.stringify(item))
  }
  if (parts.length === 0 && block.error) parts.push(`${block.error.name || 'error'}: ${block.error.code || ''}`)
  return parts.join('\n').trim()
}

export function stateOf(phase: string | undefined, block: any): 'running' | 'ok' | 'error' {
  if (phase !== 'result') return 'running'
  return block?.isError || block?.error ? 'error' : 'ok'
}

function parseArgs(raw: string): Record<string, any> {
  if (!raw) return {}
  try {
    const value = JSON.parse(raw)
    return value && typeof value === 'object' ? value as Record<string, any> : {}
  } catch {
    return {}
  }
}

function parseJson(text: string): any {
  const trimmed = text.trim()
  if (!trimmed.startsWith('{') && !trimmed.startsWith('[')) return null
  try { return JSON.parse(trimmed) } catch { return null }
}

function firstLine(text: string, size = 120): string {
  const line = text.split('\n').map((item) => item.trim()).find(Boolean) || ''
  return line.length > size ? `${line.slice(0, size - 1)}…` : line
}

function listSummary(value: unknown): string {
  return Array.isArray(value) ? `${value.length} 条` : ''
}

/** Short, tool-aware summary for the collapsed row. */
export function summarize(name: string, argsRaw: string, text: string): string {
  const args = parseArgs(argsRaw)
  const argsHint = args.query || args.question || args.title || args.path || args.person || args.docId || args.pageId || args.id
  const data = parseJson(text)

  if (data) {
    if (data.person?.name) return `${data.person.name} · 完整度 ${data.completeness ?? '?'}% · ${data.counts?.pending ?? 0} 条待确认`
    if (typeof data.kind === 'string' && typeof data.format === 'string') {
      const target = typeof data.pdfPath === 'string' ? data.pdfPath : data.path
      return `${data.kind} · ${data.format}${data.truncated ? ' · 已截断' : ''}${target ? ` · ${target}` : ''}`
    }
    if (typeof data.answer === 'string' && data.answer.trim()) return firstLine(data.answer)
    if (typeof data.path === 'string' && data.path.trim()) return data.path
    if (Array.isArray(data.hits)) return `${data.hits.length} 条命中${data.found === false ? '（无依据）' : ''}`
    if (data.byLayer) return Object.entries(data.byLayer).map(([layer, count]) => `${layer} ${count}`).join(' · ')
    const counts = ['documents', 'entries', 'notes', 'people', 'suggestions', 'pending', 'queued', 'imported', 'count']
      .filter((key) => data[key] !== undefined)
      .map((key) => `${key} ${data[key]}`)
    if (counts.length > 0) return counts.join(' · ')
    if (typeof data.answer === 'string') return firstLine(data.answer)
  }

  if (name === 'cockpit_wiki_search') {
    const hits = text.split('\n').filter((line) => line.startsWith('- [')).length
    if (hits > 0) return `${hits} 条命中`
  }
  if (name === 'cockpit_wiki_status' || name === 'cockpit_kb_status') {
    const pages = text.match(/pages:\s*(\d+)/)?.[1]
    if (pages) return `${pages} 个页面`
  }
  const line = firstLine(text)
  if (line) return argsHint ? `${String(argsHint)} · ${line}` : line
  return argsHint ? String(argsHint) : '等待结果'
}

export function prettyArgs(raw: string): string {
  if (!raw) return '(无参数)'
  const value = parseArgs(raw)
  return Object.keys(value).length > 0 ? JSON.stringify(value, null, 2) : raw
}
