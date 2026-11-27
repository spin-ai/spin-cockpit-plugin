# 端口矩阵：Cockpit → dsh

> 层：指南 · 状态：活文档 · 更新：2026-11-17
>
> 判断标准只有一条：**这个能力在 dsh 里是不是“给 Agent 用的能力”**。是 → 端口成工具 / skill / client UI；不是 → 留在 Cockpit。
>
> **完整、按优先级排序的未端口清单见 [`GAP.md`](GAP.md)**；本文保留原则与第一版矩阵。

## 1. 已端口

| Cockpit 能力 | 原位置 | dsh 形态 | 状态 |
|---|---|---|---|
| 多格式文档解析 | `electron/knowledge/parse.mjs` | `spin-cockpit-docs`：`cockpit_doc_read` | 可用 |
| Office → HTML / PDF 渲染 | `electron/doc-preview.mjs` | `spin-cockpit-docs`：`cockpit_office_render`（LibreOffice 可关） | 可用 |
| zhulong 视觉解析 | `plugins/zhulong/main.mjs` | `spin-cockpit-vision`：`cockpit_vision_parse` / `cockpit_vision_probe` | 可用 |
| 原生 LLM Wiki | `plugins/notes/` | `spin-cockpit-wiki`：page / source / search / ask / curate / maintenance / vault / export / trash / revisions / review | 可用（含 UI） |
| 知识库本地索引 | `electron/knowledge/` | `spin-cockpit-knowledge`：ingest / search / read / list / remove / reparse + 可选向量/RRF | 可用 |
| 记忆 L2–L4 | `electron/memory/` | `spin-cockpit-memory`：note / entry / inject / forget / Dream 确定性扫描 | 可用（含 UI） |
| 人物画像 | `electron/persona/` | `spin-cockpit-persona`：import / observe / review / card / inject / drift / as-of | 可用（含 UI） |
| 文件类型与文本解码 | `electron/file-kinds.mjs` | `spin-cockpit-shared`：`classifyFile` / `decodeText` / `looksBinary` | 可用 |
| 文本与搜索工具 | 多处 | `spin-cockpit-shared`（非插件库） | 可用 |
| 工具结果展示 | `src/components/*` 里的结果视图 | `spin-cockpit-ui`：`tool.call.toolview` 卡片 + `main` 面板 + `conversation.view` | 可用 |

## 2. 下一批候选

按“价值 / 端口成本”排序。

### 2.1 knowledge：知识索引与检索

> **已端口**：FTS5 + bigram 的 ingest / search / read / ask / page-image / list / remove / reparse，以及可选的向量检索 + RRF（`spin-cockpit-knowledge`）。
> 还未端口：解析引擎路由、引用写入、源文件变更自动 stale；详见 [`GAP.md`](GAP.md) §2.1。

原位置：`electron/knowledge/`（`db.mjs` / `ingest.mjs` / `search.mjs` / `engines/`）。

dsh 形态：

- `cockpit_kb_ingest`：导入文件 / 文本，解析后切块入本地 SQLite；
- `cockpit_kb_search`：本地 FTS + bigram；配置 embedding 后叠加向量 + RRF 融合，`mode` / `degraded` 说明这次实际走了哪条路；
- `cockpit_kb_ask`：检索 + 引用回答（是否接模型要单独决定，避免和 dsh 的 LLM 调用重复）；
- `cockpit_kb_status` / `cockpit_kb_delete`。

关键决定：

- 用 `node:sqlite`（Node 22+），不引原生依赖；
- 云端 embedding 默认关闭，作为显式配置：只保留 OpenAI 兼容 `/embeddings` 契约，endpoint / model / key 全走 `Config`，不绑厂商；
- 事实源仍是原文件，`kb.db` 可删可重建；
- 解析引擎（mineru / paddle / custom）如果端口，必须保留“失败要可见”的检查项。

### 2.2 memory：L1–L4 记忆

> **已端口核心**：观察、L2–L4 条目、注入预算与台账、四种遗忘、Dream 确定性建议。
> 还未端口：L1 transcript 索引（复用 dsh session 查询）、语义 Dream pass、wiki-aware 建议；详见 [`GAP.md`](GAP.md) §2.2。

原位置：`electron/memory/index.mjs`。

dsh 形态：

- `cockpit_memory_inject`：按预算返回已确认条目 / 待确认观察；
- `cockpit_memory_note`：记录未验证观察；
- `cockpit_memory_confirm` / `invalidate` / `evict` / `merge`；
- `cockpit_memory_maintain`：确定性扫描 + 建议。

关键决定：

- “四种忘”语义不能合并：invalidate / decay / evict / merge；
- 只和人确认过的条目进注入；
- 事实源在 wiki / transcript，mem.db 只放指针和结论。

### 2.3 persona：人物画像

> **已端口核心**：字段体系、待确认观察、确认 / 拒绝、TTL、复核、漂移、as-of、合并、注入、规则抽取、聊天导入。
> 还未端口：可观测特征（measures）、LLM 抽取、数据集导入；详见 [`GAP.md`](GAP.md) §2.3。

原位置：`electron/persona/index.mjs`。

dsh 形态：

- `cockpit_persona_query`：按字段 / 热度取画像；
- `cockpit_persona_import`：导入聊天记录（格式识别、引文校验）；
- `cockpit_persona_observe`：从对话抽取候选观察（必须可追溯到引文）；
- 生命周期：TTL、半衰期、冲突处理。

风险：画像涉及隐私，默认只能本地；导入格式与引文校验是端口重点，不是 UI。

### 2.4 client UI 组件

Cockpit 的 `PageHeader` / `EmptyState` / `RowMenu` / 分屏 / 主题等属于 **dsh client UI 插件**，不是 host 工具。

端口前先回答：

1. dsh 已有可复用的 primitive 吗？（`@deepseek-ai/dsh-client-ui-primitives` 等）
2. 这个组件是“知识库页面”专用，还是通用设计系统？
3. 能不能用 dsh 的 slot / tool card 表达，而不是搬一整页？

已端口（`spin-cockpit-ui`）：

- `tool.call.toolview`：77 个工具行；
- `main` + `sidebar.panellist`：侧边栏 `Cockpit` 主面板（不需要打开会话）；
- `conversation.view`：同一页面的会话视图；
- 四个页面：Wiki（页面 / 待审 / 回收站 / 图谱、编辑 + claim 检查、版本）、知识库（文档 / 检索 / 重解析 / 移除）、记忆（条目 / 观察 / 建议、四种遗忘分开）、人物（卡片 / 待确认 / 复核 / 合并 / 冲突、手动事实）；
- Host `/cockpit-api`：GET 只读 + POST 人工复核 + SSE `/events`；
- 数据目录走 `Config`（`dataDir` 或四个子目录），与工具 bundle 同源。

控件用宿主 `@deepseek-ai/dsh-client-ui-primitives`（`PLATFORM_MODULES` 平台模块，运行时 `require`，不打包副本）；版式学 Cockpit Harness 的信息架构（PageHeader + 列表/详情 + 行菜单 + 逐行 diff + 撤销）。

仍不搬：Cockpit 的 CSS / token 体系（`--fg` / `--surface` / `--brand` 与 `notes-*` 样式表）、分屏与多标签编辑器（CodeMirror 依赖）。

### 2.4b 3D 场景（多 Agent 协作）

Cockpit 的「场景」页与知识工作台没有共享状态，且需要 three.js，所以端口成**独立包** `spin-cockpit-scene`，但在 UI 上它是 **Cockpit 面板里的一个页签**：`spin-cockpit-ui` 注册主面板时声明子 slot `cockpit.scene`，场景包只往这个 slot 注册内容 —— 不产生包依赖，也不需要第二个侧边栏入口。

（同一条规则：host 只存场景配置 `scenes.json`，浏览器端才是渲染层。）

- 模板、座位、角色、灯光、动作档位、协作开关 → 场景自身的数据；
- 阵容 → 宿主 `useSessions` + `subagentCatalog`，不落盘；
- 舞台 → 自建 three.js 低多边形渲染（约 1.2 MB client bundle，工厂体懒执行）。

不搬：harness 的家具/房间素材、行走与打字动作、`ExecutionConfigTab`、以及和 `agentTeam` 任务板的联动。

### 2.5 IM / webhook

原位置：`electron/im/`。

dsh 已有 webhook 相关包（`packages/webhook`、`docs/user/guide/github-review`）。端口前先确认缺口，再决定是否单独做 `cockpit_im` bundle。

## 3. 明确不做

| Cockpit 能力 | 原因 |
|---|---|
| Electron 主窗口 / 五列布局 / 可拖拽分屏 | dsh 已有自己的 Web / Desktop 壳；重做会变成第二个应用 |
| node-pty 终端面板、xterm | dsh 已有 terminal 相关包；优先级低，且 UI 依赖重 |
| Git 面板 / worktree 调度 | dsh 已有 session/worktree/agent 机制；先确认缺口 |
| Super Agent / Mission 编排 | 属于 dsh 的 agent / subagent / workflow 层，不应该由外挂插件重复实现 |
| 预览页元素拾取 / CDP | 与 Cockpit 的 Electron webview 强绑定；dsh 用 browser-use 更合适 |
| 完整设计系统搬迁 | 两套宿主的设计语言不同；只搬语义和组件行为，不搬 CSS 变量 |

## 4. 端口检查清单

新增一个 bundle 前：

- [ ] 它注册的是模型可调用的能力，还是一个 UI 页面？
- [ ] 数据写到哪里？默认路径是否在 `~/.dsh` 下、是否可配置？
- [ ] Agent 能不能越过人工审核？不能。
- [ ] 失败是否可见（解析失败 / 后端不可达 / claim 丢失）？
- [ ] 是否把 Electron / React / Cockpit Host API 带进来了？
- [ ] `package.json` 是否同时声明 `peerDependencies` 与 `devDependencies`？
- [ ] 是否更新了本文件、`README.md`、`tests/`？

## 5. 状态词

`可用`（代码在、能装、有测试）· `进行中`（有实现、缺关键能力）· `提案`（只有设计）· `不做`（明确留在 Cockpit）。
