# 使用

## 1. 安装到 profile

```sh
pnpm install
pnpm build
pnpm verify
```

七个 bundle 可以单独装（`ui` 是浏览器端工具卡片）：

```sh
dsh plugin --profile cockpit add /absolute/path/to/spin-cockpit-plugin/packages/docs
dsh plugin --profile cockpit add /absolute/path/to/spin-cockpit-plugin/packages/wiki
dsh plugin --profile cockpit add /absolute/path/to/spin-cockpit-plugin/packages/knowledge
dsh plugin --profile cockpit add /absolute/path/to/spin-cockpit-plugin/packages/memory
dsh plugin --profile cockpit add /absolute/path/to/spin-cockpit-plugin/packages/persona
dsh plugin --profile cockpit add /absolute/path/to/spin-cockpit-plugin/packages/vision
dsh plugin --profile cockpit add /absolute/path/to/spin-cockpit-plugin/packages/ui
```

也可以打 tarball 再装：

```sh
cd packages/wiki && pnpm pack
dsh plugin --profile cockpit add ./spin-cockpit-wiki-0.1.0.tgz
```

安装后检查层：

```sh
dsh --profile cockpit --dump-config | grep -A3 '== spin-cockpit'
dsh --profile cockpit
```

> `dsh plugin add` 会把包写进该 profile 的 `package.json`，不会动用户已有的 profile。
> 验证请用新 profile（例如 `cockpit-dev`），不要直接改日常用的 profile。
>
> 跑 Web UI 时请用**完整 dsh 安装**（如 `npm install @deepseek-ai/dsh@next`）。
> Cockpit Harness 内置的单文件 dsh（`0.2.1-rc.2`）缺少 `dsh-host-directory-picker` 等 web 包，
> 会导致 `uiWorkspace` / `workspaces` 等 client 插件 pending；这不是本仓库插件的问题。

## 2. 本地 overlay（不安装）

```sh
pnpm build
dsh web --patch ./examples/cockpit.patch.yml
```

`examples/cockpit.patch.yml` 里的相对路径相对于 patch 文件本身解析；Wiki 数据写到仓库内 `.runtime/wiki`，不碰 `~/.dsh`。

## 3. 配置

### Wiki

```yaml
- insert:
    - id: cockpit-wiki
      name: spin-cockpit-wiki
      config:
        dataDir: '/absolute/path/to/wiki-data'
```

默认 `~/.dsh/cockpit-plugin/wiki`。

### Docs（Office 渲染）

```yaml
- insert:
    - id: cockpit-docs
      name: spin-cockpit-docs
      config:
        dataDir: '/absolute/path/to/docs-render-cache'
        sofficePath: '/Applications/LibreOffice.app/Contents/MacOS/soffice'
        enableLibreOffice: true
        maxFileBytes: 31457280
        maxHtmlBytes: 4194304
```

默认缓存目录 `~/.dsh/cockpit-plugin/docs`，只存 PDF 转换结果（按 path + mtime + size 命名，可随时删）。
`cockpit_doc_read` 不需要任何配置；只有 `cockpit_office_render` 的 PDF 路径会用到 `soffice`。
`enableLibreOffice: false` 时 `.pptx` / `.ppt` / `.odt` 等仍返回 HTML（文本抽取），`.docx` / 表格不受影响。
`sofficePath` 为空时依次探测 `COCKPIT_SOFFICE` / `DSH_SOFFICE` / 常见安装路径 / PATH。

### Knowledge

```yaml
- insert:
    - id: cockpit-knowledge
      name: spin-cockpit-knowledge
      config:
        dataDir: '/absolute/path/to/knowledge'
        defaultKb: 'default'
        maxFileBytes: 104857600
```

默认 `~/.dsh/cockpit-plugin/knowledge`；`kb.db` 是可重建索引，删掉不会丢源文件。

向量检索默认**关闭**：不配 `embeddingUrl` 时 `cockpit_kb_search` 只查本地 FTS，一个字节不出网。
要开混合检索（向量 + RRF），显式给出 endpoint 与 model，key 走环境变量：

```yaml
- insert:
    - id: cockpit-knowledge
      name: spin-cockpit-knowledge
      config:
        dataDir: '/absolute/path/to/knowledge'
        embeddingUrl: 'https://api.example.com/v1/embeddings'
        embeddingModel: 'embedding-model-id'
        embeddingApiKeyEnv: COCKPIT_EMBEDDING_KEY   # 默认值，key 本身不写进配置
        embeddingBatch: 16
        embeddingTimeoutMs: 60000
        vectorSearch: true                          # false = 只入库向量，查询仍走关键词
        rrfK: 60
```

- 缺 key：`degraded: no-key`；endpoint 报错：`degraded: embed-failed`；未配置：`degraded: no-vector` —— 三种都会退回关键词检索，不报错。
- 入库时 embedding 失败不会丢文档：文档保持 `ready`，`index_mode` 退回 `local-fts-only`，结果里带 `embeddingError`，之后可 `cockpit_kb_reparse` 补向量。
- 换模型 / 换维度后旧向量不会参与打分（维度不匹配直接跳过），需要 reparse 重建。
- 隐私：开启后分块正文与查询串会发往你配置的 endpoint；这是显式选择，不是默认行为。

### Memory

```yaml
- insert:
    - id: cockpit-memory
      name: spin-cockpit-memory
      config:
        dataDir: '/absolute/path/to/memory'
```

默认 `~/.dsh/cockpit-plugin/memory`；`mem.db` 只放观察 / 结论 / 指针，事实源仍在 session / wiki。

### Persona

```yaml
- insert:
    - id: cockpit-persona
      name: spin-cockpit-persona
      config:
        dataDir: '/absolute/path/to/persona'
```

默认 `~/.dsh/cockpit-plugin/persona`；`persona.db` 只放人物 / 观察 / 关系，不存聊天原文。

### Vision

```yaml
- insert:
    - id: cockpit-vision
      name: spin-cockpit-vision
      config:
        backend: openai          # zhulong | openai | custom
        endpoint: 'https://ark.cn-beijing.volces.com/api/v3'
        apiKey: '...'
        model: 'doubao-seed-2.1-turbo'
        timeoutMs: 60000
```

| backend | 请求 |
|---|---|
| `zhulong` | `POST {endpoint}/api/parse`（multipart）；`probe` 走 `/api/health` |
| `openai` | `POST {endpoint}/v1/chat/completions`；`probe` 走 `/v1/models` |
| `custom` | `POST {endpoint}`，JSON `{ scene, mime, model, image }` |

### UI（`spin-cockpit-ui`）

浏览器端不是工具，装进 profile 后会出现在两处：

| 入口 | 位置 | 需要打开会话 |
|---|---|---|
| `Cockpit` 主面板 | 左侧边栏底部的面板图标行（`sidebar.panellist`），点开后占据主区域 | 否 |
| `Cockpit` 会话视图 | 会话头部 `对话 / 轨迹 / Cockpit` | 是 |
| 工具卡片 | 对话里每个 `cockpit_*` 调用 | 是 |

面板内含 Wiki（页面 / 待审 / 回收站 / 图谱、编辑与 claim 检查、版本）、知识库、记忆（条目 / 观察 / 建议）、人物（卡片 / 待确认 / 复核 / 合并 / 冲突）。右上角 `● 实时` 表示 SSE 已连上：任何一侧写入（UI 或 Agent 工具）都会刷新。

写入口只有人工复核：审核页面、接受建议、确认 / 驳回观察、四种遗忘、重解析与移除文档。Agent 没有这些路由。

```yaml
- insert:
    - id: cockpit-ui
      name: spin-cockpit-ui
      config:
        dataDir: ''            # 默认 ~/.dsh/cockpit-plugin
        # wikiDir / knowledgeDir / memoryDir / personaDir 可单独覆盖
        maxBodyBytes: 1000000  # POST 体积上限
        heartbeatMs: 25000     # SSE 空闲心跳
```

`dataDir` 必须与四个工具 bundle 的 `dataDir` 指向同一份数据，否则面板读到的和工具写的不是同一个库。

### 场景（`spin-cockpit-scene`）

侧边栏只有一个 `Cockpit` 入口；进去后 `Wiki / 知识库 / 记忆 / 人物 / 场景` 五个页签，最后一个是 3D 协作现场。场景是独立包 `spin-cockpit-scene`（three.js 只在打开该页签时才执行），由 `spin-cockpit-ui` 声明的 `cockpit.scene` 子 slot 承载；没装场景包时该页签显示空状态。

| 页签 | 内容 |
|---|---|
| 画廊 | 三套模板（办公室 9 座 / 作战室 8 座 / 航母 12 位）的卡片；新建、重命名、复制、导出、删除 |
| 现场 | 3D 舞台：拖拽转视角、滚轮缩放、点 Agent 选中；头顶气泡与工位显示器显示当前任务，环色/动作区分 执行中 / 等待 / 阻塞 / 空闲；右上「截图」导出 PNG |
| 灯光 | 在「现场」页顶部：跟随主题 / 黎明 / 白天 / 黄昏 / 夜晚 + 动作档位 + 连线开关，改完立即生效 |
| 执行 | 从当前会话加入 Agent、自动填充、角色与座位、review gate / escalate / inject |

阵容不落盘：场景只记 `agentId` + 角色 + 座位，谁在跑每次都从宿主的会话列表（含 `subagentCatalog`）重新推导。所以关闭的会话会显示「已离开」，正在跑的会亮绿并脉动。

```yaml
- insert:
    - id: cockpit-scene
      name: spin-cockpit-scene
      config:
        dataDir: ''          # 默认 ~/.dsh/cockpit-plugin/scene（只写这里）
        maxBodyBytes: 200000
```

## 4. 典型用法

### 读一份 PDF 并入库

```text
1. cockpit_doc_read { path: "/Users/me/report.pdf" }
2. cockpit_wiki_source_add { path: "/Users/me/report.pdf", title: "季度报告" }
3. cockpit_wiki_generate {}
4. cockpit_wiki_page_get { id: "<page id>" }
5. 用 cockpit_wiki_page_write 精修草稿（仍然是 draft）
6. 人看完后，明确要求：cockpit_wiki_review { id, decision: "accept" }
```

### 建知识库并检索

```text
1. cockpit_kb_ingest { path: "/Users/me/handbook.pdf", title: "员工手册" }
2. cockpit_kb_search { query: "年假怎么算" }
3. cockpit_kb_read { docId: "<doc id>", page: 12 }
4. cockpit_kb_ask { question: "年假怎么算" }
5. cockpit_kb_page_image { docId: "<doc id>", pageNo: 12 }
6. cockpit_vision_parse { image: "<page image path>", scene: "pdf" }
```

返回的每条 hit 都带 `docId` / `pageNo` / `chunkId`，可以直接作为引用定位。
`kb_ask` 有模型路由时用模型并检查 `[n]` 引用，否则给抽取式回答；页图只返回缓存路径，不把 base64 塞进上下文。

### 记住一件事

```text
1. cockpit_memory_note_add {
     body: "部署只从 main 走",
     kind: "rule",
     sourceRef: "msg:123"
   }
2. cockpit_memory_context { maxChars: 8000 }
3. 人确认后：cockpit_memory_note_set { id, status: "verified" }
4. cockpit_memory_promote { id }        // 观察 → L4 条目
5. cockpit_memory_context { maxChars: 8000, runId: "run-42" }
6. 运行结束：cockpit_memory_mark_cited { logId, text: "..." }
```

维护：

```text
cockpit_memory_maintain { dryRun: true }   // 先看候选
cockpit_memory_maintain {}                 // 写 pending 建议
cockpit_memory_suggestions {}
cockpit_memory_suggestion_resolve { id, accept: true }
```

### 导入聊天并确认一条画像事实

```text
1. cockpit_persona_import {
     text: "<导出的聊天记录>",
     selfName: "我",
     title: "项目群 2026-11"
   }
2. cockpit_persona_pending {}
3. 人确认：cockpit_persona_resolve { id, accept: true }
4. cockpit_persona_card { personId }
5. 任务里点名：cockpit_persona_inject { text: "找张三确认发布" }
6. 提问：cockpit_persona_ask { question: "张三怎么沟通" }
```

敏感事实：`cockpit_persona_resolve { id, accept: true, sensitive: true }`，不会进卡片或注入。

### 问 Wiki / 整理 / 维护

```text
cockpit_wiki_ask { question: "检索方案怎么定的" }
cockpit_wiki_curate_llm { limit: 5, dryRun: true }
cockpit_wiki_curate_llm { limit: 5 }
cockpit_wiki_maintenance { dryRun: true }
cockpit_wiki_maintenance {}
cockpit_wiki_suggestions { status: "pending" }
cockpit_wiki_suggestion_resolve { id, decision: "accept" }
```

有模型路由时 `ask` 用模型并检查 `[[页面]]` 引用；没有路由时退化为抽取式回答。
`curate_llm` 同样会退化，结果永远进 suggestion，不直接改页面。

### 本地 Markdown 目录 / 导出 / 回收站 / revision

```text
cockpit_wiki_vault_open { path: "/Users/me/notes" }
cockpit_wiki_vault_index {}
cockpit_wiki_vault_read { path: "project/plan.md" }
cockpit_wiki_vault_write { path: "project/plan.md", content: "# Plan\n...", mtime: 1790000000000 }
cockpit_wiki_vault_import { limit: 100 }

cockpit_wiki_export {}
cockpit_wiki_trash { action: "list" }
cockpit_wiki_trash { action: "restore", id: "<trash id>" }
cockpit_wiki_trash { action: "purge", id: "<trash id>" }

cockpit_wiki_revisions { action: "list", pageId: "<page id>" }
cockpit_wiki_revisions { action: "diff", id: "<revision id>" }
```

Vault 只处理 `.md`；`mtime` 用来拒绝覆盖外部已修改的文件。

### 写 reviewed 页面

Agent 调 `cockpit_wiki_page_write` 会得到：

```json
{ "action": "suggested", "suggestionId": "sug..." }
```

人决定后：

```text
cockpit_wiki_suggestion_resolve { id: "sug...", decision: "accept" }
```

### 解析架构图

```text
cockpit_vision_parse { image: "/tmp/arch.png", scene: "arch" }
```

返回 blocks / relations / checks；先看 `checks` 里的 `fail` / `warn`，再决定是否相信结果。

## 5. 验证

```sh
pnpm typecheck
pnpm build
pnpm test
pnpm smoke
```

`pnpm smoke` 用假 `ctx` 加载七个 bundle，检查工具注册与 UI client bundle 形状；不需要启动 dsh。

真实 dsh 冒烟：

```sh
dsh plugin --profile cockpit-dev add ./packages/docs
dsh --profile cockpit-dev --dump-config
dsh --profile cockpit-dev
```

## 6. 常见问题

| 现象 | 原因 / 处理 |
|---|---|
| `dsh plugin add` 说不是 bundle | 目录里没有 `dsh.bundle.patch`，或 `main` 指向的文件不存在；先 `pnpm build` |
| 工具没出现 | 看 `--dump-config` 是否有层；看启动日志里的包名解析错误 |
| Wiki 写入被拒绝，提示 human claim | 正文丢了 `## 要点` 里人工确认的句子；先 `cockpit_wiki_claim_check` |
| reviewed 页面写不进去 | 这是设计行为；用返回的 `suggestionId` 走人工审核 |
| vision probe 失败 | 检查 endpoint / API key；`zhulong` 用 `/api/health`，`openai` 用 `/v1/models` |
| 扫描 PDF 只得到空文本 | `cockpit_doc_read` 返回 `needsVlm: true`；改用 `cockpit_vision_parse` 处理页面图片 |
