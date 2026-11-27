import assert from 'node:assert/strict'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { apply } from '../src/index.js'

function mount(tools: Map<string, any>, config?: Record<string, unknown>) {
  apply({
    tools: { register(tool: any) { tools.set(tool.name, tool) } },
    logger: { info() {} },
  } as any, config as any)
  return tools
}

test('cockpit_doc_read returns canonical pages for a text file', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'cockpit-docs-'))
  try {
    const file = join(dir, 'note.md')
    await writeFile(file, `# Title\n\n${'body '.repeat(40)}`, 'utf8')
    const tools = new Map<string, any>()
    mount(tools)
    const tool = tools.get('cockpit_doc_read')
    assert.ok(tool)
    const value = await tool.execute({ path: file }, { signal: new AbortController().signal })
    assert.equal(value.path, file)
    assert.equal(value.parser, 'text')
    assert.match(value.pages[0].markdown, /# Title/)
    assert.equal(value.needsVlm, false)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('cockpit_office_render registers and reports non-Office input as an error', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'cockpit-docs-'))
  try {
    const file = join(dir, 'note.md')
    await writeFile(file, '# Title', 'utf8')
    const tools = mount(new Map<string, any>(), {
      dataDir: join(dir, 'render-cache'),
      enableLibreOffice: false,
    })
    const tool = tools.get('cockpit_office_render')
    assert.ok(tool)
    await assert.rejects(
      () => tool.execute({ path: file, format: 'auto' }, { signal: new AbortController().signal }),
      /not an Office document/,
    )
    // `pdf` is refused up front rather than silently falling back to HTML.
    const deck = join(dir, 'deck.pptx')
    await writeFile(deck, 'not really a deck', 'utf8')
    await assert.rejects(
      () => tool.execute({ path: deck, format: 'pdf' }, { signal: new AbortController().signal }),
      /LibreOffice rendering is disabled/,
    )
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})
