import assert from 'node:assert/strict'
import test from 'node:test'
import { TOOL_NAMES, prettyArgs, readArgsRaw, readResultText, stateOf, summarize, toolLabel } from '../src/client/format.js'

test('every registered tool has a label', () => {
  for (const tool of TOOL_NAMES) {
    assert.notEqual(toolLabel(tool), tool.replace(/^cockpit_/, ''))
  }
  assert.equal(TOOL_NAMES.length, 77)
})

test('args and result slices are read without throwing on partial JSON', () => {
  assert.equal(readArgsRaw('preparing', { argsRaw: '{"query":"检索"' }), '{"query":"检索"')
  assert.equal(readArgsRaw('result', { call: { argsRaw: '{"id":"p1"}' } }), '{"id":"p1"}')
  assert.equal(readResultText({ content: [{ type: 'text', text: 'ok' }] }), 'ok')
  assert.equal(readResultText({ error: { name: 'X', code: 'E' }, content: [] }), 'X: E')
})

test('state reflects the tool phase and error flag', () => {
  assert.equal(stateOf('start', {}), 'running')
  assert.equal(stateOf('result', { isError: false }), 'ok')
  assert.equal(stateOf('result', { isError: true }), 'error')
})

test('summaries cover JSON and rendered-text results', () => {
  assert.match(summarize('cockpit_wiki_ask', '{"question":"x"}', JSON.stringify({ found: true, answer: '答案是 A' })), /答案是 A/)
  assert.match(summarize('cockpit_kb_search', '{"query":"年假"}', JSON.stringify({ hits: [{}, {}] })), /2 条命中/)
  assert.match(summarize('cockpit_kb_page_image', '{"docId":"d1"}', 'Page image: /tmp/p.png'), /p\.png/)
  assert.match(summarize('cockpit_wiki_status', '{}', 'pages: 3\nsources: 2'), /3 个页面/)
  assert.match(summarize('cockpit_doc_read', '{"path":"/tmp/a.pdf"}', 'Document: /tmp/a.pdf'), /a\.pdf/)
  assert.match(
    summarize('cockpit_office_render', '{"path":"/tmp/a.xlsx"}', JSON.stringify({ path: '/tmp/a.xlsx', kind: 'excel', format: 'html', truncated: true, chars: 10 })),
    /excel · html · 已截断/,
  )
})

test('prettyArgs tolerates malformed input', () => {
  assert.equal(prettyArgs('{"a":1}'), '{\n  "a": 1\n}')
  assert.equal(prettyArgs('not json'), 'not json')
  assert.equal(prettyArgs(''), '(无参数)')
})
