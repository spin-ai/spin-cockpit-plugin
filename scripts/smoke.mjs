/**
 * Load every built bundle with a fake Cordis context and assert that its tools
 * register. This does not start dsh; it catches broken manifests and imports.
 */
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

const root = new URL('../', import.meta.url).pathname

const visionConfig = {
  backend: 'zhulong',
  endpoint: 'http://127.0.0.1:8000',
  apiKey: '',
  model: '',
  weights: '',
  imgsz: 800,
  conf: 0.35,
  relations: true,
  ocr: true,
  timeoutMs: 60_000,
}

const cases = [
  { dir: 'docs', tools: ['cockpit_doc_read', 'cockpit_office_render'] },
  { dir: 'vision', tools: ['cockpit_vision_parse', 'cockpit_vision_probe'], config: visionConfig },
  {
    dir: 'ui',
    tools: [],
  },
  {
    dir: 'scene',
    tools: [],
  },
  {
    dir: 'persona',
    tools: [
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
    ],
  },
  {
    dir: 'memory',
    tools: [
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
    ],
  },
  {
    dir: 'knowledge',
    tools: [
      'cockpit_kb_status',
      'cockpit_kb_ingest',
      'cockpit_kb_search',
      'cockpit_kb_read',
      'cockpit_kb_list',
      'cockpit_kb_remove',
      'cockpit_kb_reparse',
      'cockpit_kb_page_image',
      'cockpit_kb_ask',
    ],
  },
  {
    dir: 'wiki',
    tools: [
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
    ],
  },
]

const dataDir = await mkdtemp(join(tmpdir(), 'cockpit-smoke-'))
try {
  for (const item of cases) {
    const packageFile = join(root, 'packages', item.dir, 'package.json')
    const manifest = JSON.parse(await readFile(packageFile, 'utf8'))
    assert.equal(manifest.dsh?.bundle?.patch, './cordis.patch.yml', `${item.dir}: dsh.bundle.patch`)
    const patch = await readFile(join(root, 'packages', item.dir, 'cordis.patch.yml'), 'utf8')
    assert.match(patch, new RegExp(manifest.name), `${item.dir}: patch names the package`)

    if (item.dir === 'ui') {
      const client = await readFile(join(root, 'packages', 'ui', 'lib', 'client.js'), 'utf8')
      assert.match(client, /__ModuleLoader__/, 'ui: client bundle shape')
      assert.match(client, /spin-cockpit-ui/, 'ui: client bundle id')
      assert.equal(manifest.exports['./client'].default, './lib/client.js', 'ui: client export')
      assert.equal(manifest.dsh?.client?.platform, 'web', 'ui: client platform')
    }

    const module = await import(pathToFileURL(join(root, 'packages', item.dir, 'lib', 'index.js')).href)
    const registered = []
    const logger = { info() {}, warn() {}, error() {}, debug() {} }
    const ctx = {
      tools: { register(tool) { registered.push(tool.name) } },
      webServer: { register() { return () => {} } },
      effect(install) { install() },
      logger,
    }
    module.apply(ctx, item.config ?? (item.dir === 'wiki' || item.dir === 'knowledge' || item.dir === 'memory' || item.dir === 'persona' ? { dataDir: join(dataDir, item.dir), defaultKb: 'default', maxFileBytes: 1024 * 1024 } : undefined))
    assert.deepEqual(registered.sort(), [...item.tools].sort(), `${item.dir}: tool set`)
    console.log(`ok ${manifest.name}: ${registered.length} tools`)
  }
} finally {
  await rm(dataDir, { recursive: true, force: true })
}
