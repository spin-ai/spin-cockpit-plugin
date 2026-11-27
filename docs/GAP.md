# 未端口清单（GAP）

> 层：指南 · 状态：活文档 · 更新：2026-11-17
>
> 对照来源：`../spin-cockpit-harness` 的 `electron/`、`src/components/`、`plugins/`、`docs/arch/`。
> 判断标准：**dsh 是否已有等价能力**。已有 → 不重复做；没有且是 Agent 可调用能力 → P0/P1；强绑定 Electron/桌面壳 → P2 或不搬。

## 0. 结论

已端口的是六个“能力核心”：

- 文档解析（`electron/knowledge/parse.mjs`）→ `spin-cockpit-docs`
- 视觉解析（`plugins/zhulong/`）→ `spin-cockpit-vision`
- Wiki 的 Source / Page / Citation / Review / claim（`plugins/notes/` 的数据层）→ `spin-cockpit-wiki`
- 知识库的本地索引（`electron/knowledge/` 的 FTS / bigram / ingest / search）→ `spin-cockpit-knowledge`
- 记忆核心（`electron/memory/` 的观察 / L2–L4 / 注入 / 遗忘 / 确定性 Dream）→ `spin-cockpit-memory`
- 人物画像核心（`electron/persona/` 的观察 / 确认 / TTL / 漂移 / as-of / 合并 / 注入）→ `spin-cockpit-persona`

**没端口的主要是四类：**

1. **知识库后半段**（向量/RRF、`kb_ask`、解析引擎路由、页图）；
2. **记忆后半段**（语义 Dream、wiki-aware 建议、UI）；
3. **人物画像后半段**（可观测特征、LLM 抽取、数据集导入、UI）；
4. **Wiki 的“后半段”**（本地目录适配、导出、回收站、revision、UI）。

另外有一批是 **dsh 原生已覆盖**，不应端口（任务 / Mission / 审批 / 终端 / 文件树 / SSH / 浏览器 / 插件管理）。

---

## 1. 已端口，但只是核心

### 1.1 Wiki

已端口：

- Source 导入（文本 / 本地文件，自动解析）
- Page 创建 / 读取 / 草稿写入
- Citation、Revision、Review、Trash 数据
- Claim 保护（`## 要点` 人工结论不能丢）
- 搜索、确定性整理（大纲 / 同源互链）
- `wiki.ask`：有模型路由时走模型 + `[[页面]]` 引用，否则抽取式回答
- LLM / 确定性整理建议：摘要 + 要点，claim 核对后进审核队列
- 维护建议：缺引用 / 重复页面；接受 merge 只新建草稿
- 待审 suggestion（content / citation / merge）与建议列表
- 本地 Markdown 目录（vault）：索引 / 读写 / 导入为 source
- 导出 Markdown、回收站列表 / 恢复 / 清空、revision 列表 / 读取 / diff
- 记忆上下文（`cockpit_wiki_context`）
- 图谱数据

**未端口：**

| 能力 | 原位置 | 说明 | 优先级 |
|---|---|---|---|
| 导出 PDF | `plugins/notes/main.mjs` | `wiki:exportPdf` 依赖 Electron 打印，未做 | P2 |
| tags / pin / recents / 未链接页面 | `plugins/notes/main.mjs` | 查询能力，不是核心不变量 | P2 |
| Wiki UI（浏览 / 审核队列 / 图谱 / 编辑器） | `src/components/Notes*.tsx` | 需要 dsh client UI 插件，单独设计 | P1 |
| 分屏 / 多 tab / 布局持久化 | `src/components/Notes*.tsx` | 宿主 UI 行为，低价值 | P2 |

### 1.2 文档解析

已端口：`parseFile()` ↔ `cockpit_doc_read`；`renderOffice()` ↔ `cockpit_office_render`。

`cockpit_office_render` 保留原实现的三条路径与全部上限：`.docx` → mammoth HTML；表格 → 自建截断表格（`400` 行 / `60` 列 / `12` sheet，转义单元格）；其余格式 → LibreOffice PDF（按 path+mtime+size 缓存），没装则回落 `officeparser` 文本。差别只有两个：LibreOffice 可通过 `enableLibreOffice` 关掉（部署可能没有），缓存目录走 `Config.dataDir`。

未端口：

| 能力 | 原位置 | 说明 | 优先级 |
|---|---|---|---|
| PDF 页面渲染成图 | `electron/knowledge/pageimage.mjs` | 扫描件页图，交给 vision | P1 |
| 低密度自动转 VLM | `electron/knowledge/ingest.mjs` | `needsVlm` 已返回，但没自动串到 vision | P1 |

### 1.3 视觉解析

已端口：三种后端、归一化、checks、probe。

未端口：

- 结果可视化（Cockpit 的 `Zhulong.tsx` / overlay）；属于 client UI，P2。
- 页面图链路已由 `cockpit_kb_page_image` 补上：PDF 页 → 缓存图片 → `cockpit_vision_parse`。

---

## 2. P0：dsh 没有等价物，且是 Agent 能力

### 2.1 knowledge：知识索引与检索

原位置：`electron/knowledge/`（约 1.5k 行 + 引擎子目录）。

**已端口（`spin-cockpit-knowledge`）：**

- `node:sqlite` 库：`documents` / `chunks` / `chunk_fts` / `chunk_vec` / `citations`；
- 切块（`chunk.mjs`）与中文 bigram 分词；
- 文件 / 文本 ingest，hash 去重；
- 本地 FTS 检索（`bm25` + OR 查询）、相邻块合并、每文档最多 3 条；
- 向量检索（暴力 cosine，按维度过滤）+ RRF 融合；entry 为 OpenAI 兼容 `/embeddings`，分批、可超时、可中止；
- 三种降级码分开：`no-vector`（未配置）/ `no-key`（配了缺 key）/ `embed-failed`（这次失败）；全部退回关键词，不报错；
- 入库 embedding 失败不丢文档：索引已提交、状态 `ready`、`index_mode` 退回 `local-fts-only`，结果带 `embeddingError`；
- 按文档 / 页 / chunk 读取；
- `kb_ask`：检索 + `[n]` 引用；有模型路由时用模型，否则抽取式回答；
- `kb_page_image`：PDF 页 / 图片源 → 缓存页图路径，直接组合 vision；
- list / status / remove / reparse。

**仍未端口：**

| 能力 | 说明 | 优先级 |
|---|---|---|
| 解析引擎路由 | `mineru` / `mineru_cloud` / `paddleocr_vl` / `custom` 的注册 / probe / 配置 | P2（先只保留 builtin） |
| 引用写入 | `citations` 表已建，工具 `kb_cite` 未做；目前引用由 wiki 管理 | P2 |
| reparse 变更检测 | 源文件 hash 变化后自动标 stale；目前要手动 reparse | P2 |

关键决定：

1. **向量默认关**：`chunk_vec` 表在 schema 里（`SCHEMA_VERSION = 2`），但没有 `embeddingUrl` / `embeddingModel` + key 时一行不写，查询报 `no-vector`；
2. **不绑定厂商**：harness 用 Ark 专有客户端，这里只保留 OpenAI 兼容的 `/embeddings` 契约（分批 / 超时 / 中止 / `index` 排序），endpoint 由部署给；
3. **解析引擎路由放后面**：先保证 builtin（`parseFile`）可靠，再考虑 mineru / paddle；
4. **`kb_ask` 不重复 agent loop**：有模型路由才调模型，否则只做抽取式回答；
5. **页图先落路径，不把 base64 塞进上下文**：模型需要时再交给 vision。

剩余工作量：**S**（citation / stale 检测），引擎路由另算 **L**。

### 2.2 memory：L1–L4 记忆

原位置：`electron/memory/index.mjs`（约 1.2k 行）。

**已端口（`spin-cockpit-memory`）：**

- 观察（note）：kind / confidence / sourceRef / TTL / 去重 / verify / rewrite / decay / remove；
- L2–L4 条目：upsert / list / bigram search / as-of / invalidate / evict / restore / demote；
- 注入：分数排序、note 预留预算、字符预算、注入台账；
- 四种“忘”中的 invalidate / decay / evict + merge（建议）；
- Dream 确定性扫描：merge / promote / correct / prune，只产建议；
- 建议接受 / 拒绝与 rejects 去重；
- 注入归因（`mark_cited`）与统计；
- Markdown 导出。

**仍未端口：**

| 能力 | 说明 | 优先级 |
|---|---|---|
| L1 transcript 索引 | Cockpit 的 `transcript_fts`；dsh 已有 session 查询，先复用宿主 | P2 |
| 语义 Dream pass | 模型产出 merge / correct / rewrite 候选；默认关，有每日预算 | P1 |
| Wiki 感知的 Dream | Cockpit 的 `fix` / `build` / `fill` 需要页面 / source 数据，要等 wiki 与 memory 联动 | P2 |
| UI | 记忆页、台账、as-of 时间线 | P2 |

关键决定（保持 Cockpit 的结论）：

1. 没有来源的观察不写；
2. 只有确认过的条目才长期注入，未验证观察有 TTL；
3. L1 原文永不进注入；
4. merge / correct / prune 只产建议，人接受后才改状态；
5. `mem.db` 只放指针 / 结论 / 待确认，事实源在 session / wiki。

剩余工作量：**M**（语义 Dream + wiki-aware 建议 + UI）。

### 2.3 persona：人物画像

原位置：`electron/persona/`（约 2k 行）。

**已端口（`spin-cockpit-persona`）：**

- 字段体系与分组：basic / character / behavior / voice / facts（20 个字段）；
- 观察生命周期：pending / confirmed / rejected、evidence_count、last_seen、TTL、quote_verified；
- 单值字段 `valid_to` 收口（旧值保留，可回看）；
- 人物卡：一句话 + 分节 + 证据 + 关系 + 完整度 + 待复核；
- 注入：按人 / 按任务点名，预算 + 分节配额 + 相关性排序；
- 聊天记录导入：Telegram / 飞书 / 微信 / CSV + 规则抽取；
- 复核队列：续期 / 收口；合并建议 / 单条合并 / 人物合并；
- 冲突检测、drift、timeline、as-of（event / known）；
- 敏感事实排除；
- `ask`：基于当前事实的规则回答与引用。

**仍未端口：**

| 能力 | 说明 | 优先级 |
|---|---|---|
| 可观测特征（measures） | 话量、句长、回复时延、活跃时段、高频词、群聊比例 | P1 |
| LLM 抽取 / 一句话生成 | `personaModel`、Ark 调用、数据集导入 | P2 |
| UI | 人物列表、人设卡、复核、漂移、时间线 | P2 |
| 画像与 wiki / memory 联动 | 把人物页、记忆条目和画像事实互相引用 | P2 |

关键决定（保持 Cockpit 的结论）：

1. 抽取默认 pending，只有人确认才生效；
2. 没有 sourceRef / quote 不能确认；
3. 单值字段用 `valid_to` 保留历史，不删除；
4. 近似值只给建议，只有归一化后完全相同的值才自动合并；
5. 敏感事实不进人物卡、不进注入；
6. 群聊上下文单独标记，不把群内互动当亲密关系。

剩余工作量：**M**（measures + LLM 抽取 + UI）。

### 2.4 Wiki 的检索 / 整理后半段

**已端口：**

- `cockpit_wiki_ask`：模型 + `[[页面]]` 引用；无模型路由时抽取式回答；
- `cockpit_wiki_curate_llm`：模型或确定性生成摘要 / 要点建议，claim 核对后进审核队列；
- `cockpit_wiki_maintenance`：缺引用 / 重复页面建议；
- `cockpit_wiki_suggestions` + merge suggestion 接受（只新建草稿，不改原页面）；
- `cockpit_wiki_vault_*`：本地 Markdown 目录索引 / 读写 / 导入；
- `cockpit_wiki_export`：页面 + 引用导出 Markdown；
- `cockpit_wiki_trash`：回收站列表 / 恢复 / 清空；
- `cockpit_wiki_revisions`：revision 列表 / 读取 / diff。

**仍未端口：**

| 能力 | 说明 | 优先级 |
|---|---|---|
| 导出 PDF | 依赖 Electron 打印，未做 | P2 |
| tags / pin / recents / 未链接页面 | 查询能力 | P2 |
| Wiki UI | 浏览 / 审核队列 / 图谱 / 编辑器 | P1 |

剩余工作量：**M**（Wiki UI），其余是 **S** 级查询工具。

### 2.5 file-kinds

原位置：`electron/file-kinds.mjs`（约 60 行）。

**已端口到 `spin-cockpit-shared`：**

- `classifyFile({ ext, size, buf })` → `text | image | office | native | binary | too-large`；
- `decodeText(buf)`（BOM / UTF-8 / GB18030）；
- `looksBinary(buf, text)`；
- `isDocumentExt(ext)`。

用途：`cockpit_doc_read` / `cockpit_wiki_source_add` 在解析前拒绝二进制文件。
工作量：**S（已完成）**。

---

## 3. P1：有用，但 dsh 部分覆盖 / 需要 UI 设计

### 3.1 结构化 Git 工具

Cockpit：`electron/main.mjs` 的 `git:status` / `diff` / `stage` / `unstage` / `discard` / `commit` / `push` / `pull` / `branches` / `checkout` / `log` / `init`。

dsh 现状：有 `worktree`、`forge-github`、`webhook-github`、`tool-bash`，但没有面向模型的本地 Git 工具。

建议：先不急着做。若做，只做一个薄工具包（status / diff / stage / commit），不要搬 Git 面板。工作量 **M**。

### 3.2 Office 预览 / 页图

Cockpit：`doc-preview.mjs`（docx/xlsx/pptx → HTML、LibreOffice → PDF）、`pageimage.mjs`。

dsh 现状：`office-to-pdf`（Office → PDF）、`client-ui-sidebar-documentpreview`；**没有**“Office → HTML / 文本”的读取链路，也没有页图工具。

已端口：

- `cockpit_office_render`（`spin-cockpit-docs`）：Office → HTML / 缓存 PDF。LibreOffice 只是版式加速器：`enableLibreOffice: false` 或本机没装 `soffice` 时仍出 HTML（表格 / 文本抽取），不阻塞预览；
- `cockpit_kb_page_image`（`spin-cockpit-knowledge`）：PDF 页 → 缓存页图路径，直接可与 `cockpit_vision_parse` 组合。

剩余：

- 浏览器里的 Office 可视化仍交给 dsh 的 `office_to_pdf` / `client-ui-sidebar-documentpreview`，本仓库不自建预览面板（面板是宿主壳能力，见 §4）；
- 页图给路径而不是 data URL，避免把 base64 塞进上下文。

### 3.3 IM / 飞书

Cockpit：`electron/im/gateway.mjs`（飞书长连接、webhook 出站、allowlist、审批卡、会话映射）。

dsh 现状：`webhook` / `webhook-github`，没有通用 IM 网关。

建议：单独做 `spin-cockpit-im` bundle，**只做飞书**（Cockpit 已明确不做微信/Telegram）；长连接依赖 `@larksuiteoapi/node-sdk`，密码/凭据走 dsh 配置或环境变量。工作量 **L**（新增外部依赖 + 长连接生命周期）。

### 3.4 统计查询 / 导出

Cockpit：`src/components/Stats` 相关 + `electron/db.mjs` 的 run/usage 查询；成功率、中位耗时、排队 p50、token、失败分类、CSV。

dsh 现状：`session-stats`、`client-ui-stats`、`token-meter` 覆盖会话级统计；**没有** Cockpit 那种“跨项目 / 按 agent / 按主机 / 失败下钻 / CSV”。

建议：先确认 dsh stats 的字段缺口，再做一个只读查询工具或 client UI，不要重复存一份统计。工作量 **M**。

### 3.5 Wiki / 知识库 client UI

Cockpit：`Notes.tsx`、`NotesEditor.tsx`、`Knowledge.tsx`、`Memory.tsx`、`Persona.tsx`、`Zhulong.tsx`。

dsh 现状：有 `ui-primitives`、`ui-sidebar-*`、`ui-settings-*`，但没有 Wiki/知识库页面。

**已端口（`spin-cockpit-ui`）：**

| 面 | 内容 |
|---|---|
| 工具卡片 | 77 个 `cockpit_*` 的 `tool.call.toolview` 行：状态点、摘要、参数 / 结果 |
| 入口 | `sidebar.panellist` + `main`（侧边栏 `Cockpit` 主面板，不需要打开会话）+ `conversation.view`（会话里的同一页）；面板声明子 slot `cockpit.scene`，场景包往里注册页签 |
| 视觉 / 控件 | 宿主 `@deepseek-ai/dsh-client-ui-primitives`（平台模块，运行时 require）：Button / Menu / SegmentedTabs / Tag / StateDot / Input / Checkbox / DiffBlock / Toast / icons，主题跟随宿主；不自带 CSS 或设计系统 |
| 版式 | Cockpit Harness 的信息架构：PageHeader（kicker / 标题 / 统计 / 动作 / 页签）+ 列表列 / 详情列 + 行级 `⋯` 菜单 + 逐行 diff + 撤销提示 |
| Wiki | 页签：页面 / 来源 / 待审 / 回收站 / 图谱；页面：状态筛选、行菜单、审核 accept·reject·stale、编辑 + save（draft / reviewed）、claim 检查、版本 diff；来源：导入文本/链接；待审：依据 + 正文 diff；回收站：恢复 / 单条或全部清空 |
| 知识库 | 文档列表、FTS 检索、分块阅读、重解析、移除 |
| 记忆 | L2–L4 条目、观察、维护建议；验证 / 到期 / 提升；四种遗忘分开（invalidate / archive / restore / demote） |
| 人物 | 人物卡（完整度、分区、证据与来源）、待确认队列（无 quote / source 不可确认）、复核、合并建议、冲突；手动事实；时间线 |
| 通道 | Host `/cockpit-api`：GET 只读 + POST 人工复核 + `/events` SSE 实时刷新；写权限只走人工，Agent 仍走工具 |
| 配置 | `Config.dataDir` / 四个子目录 / `maxBodyBytes` / `heartbeatMs`，与工具 bundle 同源 |

**仍未端口：**

| 能力 | 说明 | 优先级 |
|---|---|---|
| 宿主 locale 接线 | 复制文案走本地 `zh`/`en` 字典（按 `<html lang>` 选），没有注册进 `ctx.locale`；接上需要可选 inject，避免无 locale 组合整体 pending | P2 |
| 知识库导入 / 页图预览 | 导入仍走 `cockpit_kb_ingest`（PDF / 页图渲染在 Host），UI 只读结果 | P2 |
| Wiki 导出 / vault 编辑 | 工具已具备，UI 未接 | P2 |
| 多 tab / 分屏 | 依赖宿主 layout，当前是单面板 | P3 |
| Office 结果可视化 | 属于渲染管线（`office_to_pdf` + documentpreview），不在本 bundle | P2 |

不要搬 Cockpit 的 CSS / 设计系统；用 dsh 的 slot 与 CSS token。

### 3.5b 多 Agent 场景（3D）

Cockpit：`Rail` 的「场景」页 —— `SceneGallery` / `SceneWorkspace` / `OfficeLive` / `office/templates` / `office/model` / `SceneConfigPanel`。

**已端口（`spin-cockpit-scene`，独立 client 包）：**

| 面 | 内容 |
|---|---|
| 画廊 | 三套模板卡片（等距 SVG 封面）、新建 / 重命名 / 复制 / 导出（markdown 摘要进剪贴板）/ 删除 |
| 现场 | three.js 舞台：工位 / 圆桌 / 甲板三种布置，胶囊 Agent + 名称精灵 + 状态环，指针拖拽轨道、滚轮缩放、射线拾取选中、协作连线；截图导出 PNG |
| 任务可见性 | 头顶气泡与工位显示器显示当前任务（`agentTeam` 投影）；活动态 working / waiting / blocked / idle / away 分别用环色、脉动频率、动作区分；侧边阵容显示任务行与计数 |
| 场景质感 | **vendor harness 原实现**：办公室＝它那张 2D 等距工作台（窗景/挂钟/书架/白板/工位/茶室/会议室/机器人表情/气泡/走动），作战室＝它的 three.js 指挥室（HUD 主屏 + 地球 + 控制台），航母＝它的 three.js 夜间甲板（海面反光、跑道标线、停机、探照灯）。样式与场景代码标注来源 MIT，选择器统一加 `.cps` 前缀避免污染宿主。数据换成 `OfficeModel` 适配层 |
| 对话与实时 | 阵容从宿主的 `useSessions` + `subagentCatalog` 推导：运行中 / 空闲 / 已离开，选中卡片可「在会话中打开」 |
| 灯光 | **在现场页顶部常驻**（不在单独页签里，改完立刻看到舞台变化）：跟随主题 / 黎明 / 白天 / 黄昏 / 夜晚 —— 办公室按预设切时段配色，作战室/航母按预设切亮/暗主题（三维场景只有 light/dark 两套调色）；动作档位 克制 / 完整 / 关闭；协作连线开关；系统 `prefers-reduced-motion` 会自动压掉闲置漂移 |
| 执行 | 阵容表（加/移、角色、座位，含“已占用”提示）、自动填充、review gate / escalate / inject 三个协作开关 |
| Host | `scenes.json`（原子写）+ `/cockpit-scene` CRUD + `/cockpit-scene/events` SSE（只推 `{action,id}`，双窗口/脚本改动即时反映）；座位唯一 + 模板容量校验 |

**仍未端口：**

| 能力 | 说明 | 优先级 |
|---|---|---|
| 家具与场景素材 | harness 的办公室模型细节（贴图、多层房间、装饰）没搬，当前是低多边形几何 | P2 |
| 表情 / 语音 / 投屏内容 | 气泡只显示任务标题，不显示产物；没有表情、语音、白板推流 | P2 |
| 任务板交互 | 场景里只**显示**任务，不能创建/认领/改状态（那是 `agentTeam` 工具的事） | P3 |

**导入**：画廊「导入」接受导出产物或裸场景 JSON（单个或数组），校验 `name` / `template` 后逐个创建并回写 cast/prefs，失败给出行级原因。

**场景 CRUD（全在 UI 里）**：增（画廊「新建场景」选模板）、删（卡片菜单，删除后可一步撤销、连阵容与灯光偏好一起恢复）、查（画廊搜索 + 按更新时间/名称排序 + 结果计数；场景切换下拉）、改（重命名、切换模板并自动把超出新容量的座位改为自动、阵容增删/角色/座位、灯光/动作/连线、三个协作开关）。

**布局（可拖动）**：现场页的右侧栏、执行页的左右两栏都能拖拽调宽（分隔条常显细线，悬停/拖动变强调色），宽度记进 localStorage；分隔条可聚焦，`←/→` 每次 ±16px、`Home/End` 到最小/最大、双击回到最小；拖动期间禁用文本选择。

**易用性（已做）**：场景切换下拉、上次打开的场景/页签记住（localStorage）、阵容搜索 + 仅运行中过滤、双击阵容行打开会话、舞台键盘操作（方向键旋转 / ± 缩放 / R 重置 / Esc 取消选中）、首次进入的操作提示（记住已读）、失败可重试、保存有提示、空阵型一键自动填充、屏幕阅读器可读的阵容文本。卡片内的 ⋯ 菜单不再冒泡触发「进入场景」。
| 执行配置 | harness 的 `ExecutionConfigTab`（把 run 的并发/预算写进场景）没搬 | P3 |
| 截图 / 分享 | 场景导出只有 markdown + JSON，没有舞台截图 | P3 |

### 3.6 快速捕获

Cockpit：全局快捷键 quick-capture。

dsh：有 shortcuts / commands 客户端机制。可作为 client UI 小插件，优先级低。**S**。

---

## 4. P2 / 不搬：dsh 原生已覆盖或强绑定 Electron

| Cockpit 能力 | 处理 | 原因 |
|---|---|---|
| Todo / Run / 队列 / 确认 / 重试 | 不搬 | dsh `tool-todo`、`jobs`、`goal`、`schedule`、`plan` 已覆盖 |
| Mission / Super Agent / delegation / worktree 并行 | 不搬 | dsh `subagent`、`agent-team`、`workflow`、`worktree` 是同一层能力；外挂插件重复实现会双调度 |
| 审批弹窗 / ACP `session/request_permission` | 不搬 | dsh `user-approval` + `client-ui-approval` |
| 终端（node-pty / xterm / 分屏 / 查找 / 重启） | 不搬 | dsh `terminal`、`tool-terminal`、`client-ui-sidebar-terminal` |
| 文件树 / 文件操作 / 预览标签 | 不搬 | dsh `fs`、`tool-fs`、`client-ui-sidebar-files` |
| 主机 / SSH / CLI 探测 | 不搬 | dsh `ssh`、`fs-ssh`、`subagent-acp/claude-code/codex` |
| 浏览器 / CDP / 元素拾取 / 截图 | 不搬（只保留可复用的 ui-context 格式） | dsh `browser-use` 系列；Cockpit 的拾取强绑 Electron webview |
| 预览隧道（SSH 端口转发） | 不搬 | 与 Cockpit 的 preview 进程模型绑定 |
| 插件宿主（manifest / utilityProcess / settings / views / zip 安装） | 不搬 | dsh 有 `plugin-manager` / `plugin-market` / Cordis；Cockpit Host API 是另一套 |
| DSH supervisor patch / MCP bridge / ACP / SQLite | 不搬 | 这些是 Cockpit 作为客户端时的胶水；dsh 原生有对应层 |
| 设置页 / 主题 / 设计系统 | 不搬 | dsh 有 `settings`、`ui-theme`；两套设计语言不混 |
| 办公室 / 作战室 / 3D 场景 | 不搬（可选 client UI） | 强依赖 Cockpit state 投影与 three.js；如果要做，作为独立 client 插件重写 |
| 应用内 Guide / 仓库 Wiki 阅读器 | 不搬 | dsh 有文档站与 `ui-reference`；不需要插件 |
| 数据导出 / 备份 / 重置 | 暂不搬 | dsh settings/storage 有自己的数据边界，先确认需求 |
| 每日模板 / `planToday` | 暂不搬 | dsh schedule/goal/todo 可组合，先看真实需求 |

---

## 5. 建议顺序

```text
第 1 步（把“知识”闭环做完）—— 已完成
  ✅ file-kinds（S）
  ✅ kb_ingest / kb_search / kb_read（L）
  ✅ kb_ask、向量/RRF、页图（P1）
  → 剩余：引擎路由（P2）

第 2 步（把“记住”闭环做完）—— 已完成核心
  ✅ memory_context / note / entry / forget（L）
  ✅ Dream 确定性扫描（M）
  ✅ UI（记忆页 / 建议 / 四种遗忘）
  → 剩余：语义 Dream、wiki-aware 建议（M）

第 3 步（人物）—— 已完成核心
  ✅ persona_import_chat / profile / observe / review（L）
  → 剩余：measures、LLM 抽取、UI（M）

第 4 步（体验）
  Wiki client UI（M）→ office render / pdf page image（M）→ stats（M）

第 5 步（可选）
  structured git（M）→ Feishu IM（L）→ quick capture（S）
```

判断“要不要做”的一句话：

> **如果 dsh 已经有一个原生包在负责这件事，就不要用插件再实现一遍；插件的价值在于 dsh 没有的领域模型——知识、记忆、人物、可审核 Wiki。**

## 6. 相关文档

- [`PORTING.md`](PORTING.md) —— 端口原则与“明确不做”的原始版本
- [`ARCH.md`](ARCH.md) —— 已端口的包边界、工具、Wiki 不变量
- [`USAGE.md`](USAGE.md) —— 安装与验证
