# 架构

> 层：架构 · 状态：可用 · 覆盖：包边界、运行时、工具、数据与不变量

## 1. 运行时

```text
dsh profile
  ├─ @deepseek-ai/dsh-base          宿主基础层
  ├─ spin-cockpit-docs               bundle patch → cockpit-docs 插件
  ├─ spin-cockpit-wiki               bundle patch → cockpit-wiki 插件
  ├─ spin-cockpit-knowledge          bundle patch → cockpit-knowledge 插件
  ├─ spin-cockpit-memory             bundle patch → cockpit-memory 插件
  ├─ spin-cockpit-persona            bundle patch → cockpit-persona 插件
  ├─ spin-cockpit-ui                 dsh.client → tool.call.toolview 卡片
  └─ spin-cockpit-vision             bundle patch → cockpit-vision 插件
                     │
                     ▼
              ctx.tools.register(defineTool(...))
                     │
                     ▼
              模型按 schema 调用工具
```

每个 bundle 只有一个插件入口；`cordis.patch.yml` 用包名插入一行，dsh 负责模块解析。

## 2. 包边界

| 包 | 能依赖 | 不能依赖 |
|---|---|---|
| `spin-cockpit-shared` | Node、解析库 | dsh / Cordis / Electron / React |
| `spin-cockpit-docs` | shared、`@deepseek-ai/dsh-tools`、`@deepseek-ai/schemastery`、Cordis | wiki / knowledge / vision |
| `spin-cockpit-vision` | `@deepseek-ai/dsh-tools`、Cordis、fetch | docs / wiki / knowledge |
| `spin-cockpit-wiki` | shared、`@deepseek-ai/dsh-tools`、Cordis | docs / knowledge / vision 的实现细节 |
| `spin-cockpit-knowledge` | shared、`node:sqlite`、`@deepseek-ai/dsh-tools`、`@deepseek-ai/schemastery`、Cordis | wiki / memory / vision 的实现细节 |
| `spin-cockpit-memory` | shared、`node:sqlite`、`@deepseek-ai/dsh-tools`、Cordis | wiki / knowledge / vision 的实现细节 |
| `spin-cockpit-persona` | shared、`node:sqlite`、`@deepseek-ai/dsh-tools`、Cordis | wiki / memory / knowledge 的实现细节 |
| `spin-cockpit-ui` | React、`slots` | host 工具实现细节；不 import host 包 |

后续 knowledge / memory / persona 各自一个 bundle；共享的 SQLite / 分词 / 原子写下沉到 `shared`，但 shared 仍然保持宿主无关。

## 3. 工具清单

### docs

| 工具 | 输入 | 输出 |
|---|---|---|
| `cockpit_doc_read` | `path`、`maxChars?` | `{ path, parser, pages[], chars, needsVlm, truncated }` |
| `cockpit_office_render` | `path`、`format?`（`auto` / `html` / `pdf`） | `{ path, kind, format, html?, pdfPath?, truncated, chars }` |

### knowledge

| 工具 | 作用 |
|---|---|
| `cockpit_kb_status` | 文档 / 分块 / 引用计数与 db 路径 |
| `cockpit_kb_ingest` | 文件或文本 → 解析 → 切块 → FTS 索引 →（可选）embedding 写入 `chunk_vec` |
| `cockpit_kb_search` | bigram FTS 检索；配置 embedding 后叠加向量 + RRF 融合；返回 doc/page/chunk、片段与 `mode` / `degraded` |
| `cockpit_kb_read` | 按文档 / 页 / chunk 读取正文 |
| `cockpit_kb_list` | 文档列表，可按 kb / status 过滤 |
| `cockpit_kb_remove` | 软删除索引，不动源文件 |
| `cockpit_kb_reparse` | 重新解析并重建一份文件索引 |
| `cockpit_kb_page_image` | PDF 页 / 图片源 → 缓存页图路径，供 `cockpit_vision_parse` |
| `cockpit_kb_ask` | 检索 + `[n]` 引用回答；有模型路由时用模型，否则抽取式回答 |

### memory

| 工具 | 作用 |
|---|---|
| `cockpit_memory_overview` | 分层计数、待确认观察、待审建议、db 路径 |
| `cockpit_memory_context` | 生成注入块（L4 条目 + 预留 note 区），可按 run 落台账 |
| `cockpit_memory_note_add` / `list` / `set` / `rewrite` / `decay` / `remove` | 未验证观察的写入、查询、确认、改写、衰减、删除 |
| `cockpit_memory_entry_upsert` / `entry_list` | L2–L4 条目写入与查询（含 as_of 回看、bigram 搜索） |
| `cockpit_memory_entry_forget` | invalidate / evict / restore / demote |
| `cockpit_memory_promote` | 观察晋升为 L4，可显式 supersedes 旧条目 |
| `cockpit_memory_maintain` | Dream 确定性扫描：merge / promote / correct / prune，只产建议 |
| `cockpit_memory_suggestions` / `suggestion_resolve` | 建议列表与人工接受 / 拒绝 |
| `cockpit_memory_mark_cited` | 回填注入归因，更新 hit_count |
| `cockpit_memory_export` | Markdown 导出 |

### persona

| 工具 | 作用 |
|---|---|
| `cockpit_persona_people` / `card` / `stats` / `export` | 人员列表、人物卡、计数、Markdown |
| `cockpit_persona_pending` / `resolve` | 待确认观察与人工确认 / 拒绝 |
| `cockpit_persona_observe` / `add_manual` | 记录候选事实 / 用户明确提供的事实 |
| `cockpit_persona_import` | 导入 Telegram / 飞书 / 微信 / CSV 聊天记录 |
| `cockpit_persona_review` / `review_resolve` | TTL 到期复核；续期或收口 |
| `cockpit_persona_merge_suggestions` / `merge_apply` / `merge_people` | 近似值建议、单条合并、人物合并 |
| `cockpit_persona_conflicts` | 同时成立的单值冲突 |
| `cockpit_persona_as_of` / `timeline` / `drift` | 事件 / 认知回看、字段历史、漂移 |
| `cockpit_persona_inject` / `ask` | 按人或点名注入画像 / 基于事实回答 |
| `cockpit_persona_one_liner` / `remove` | 一句话概括 / 删除人物 |

### ui（Host + 浏览器端）

| 内容 | 作用 |
|---|---|
| `tool.call.toolview` | 为 77 个 `cockpit_*` 工具注册折叠行：工具名、状态点、参数 / 结果摘要 |
| `sidebar.panellist` + `main` | 侧边栏 `Cockpit` 入口与主面板（keyed `main` 的 `cockpit`），不需要打开会话 |
| `conversation.view` | 会话头部 `Cockpit` 视图，渲染同一个页面组件 |
| `/cockpit-api`（Host） | `GET` 只读：overview / wiki（pages·page·sources·suggestions·revisions·revision·trash·graph）/ kb（documents·search·read）/ memory（entries·notes·revisions·suggestions）/ persona（people·card·pending·review·merge·conflicts·timeline·drift·as-of） |
| `/cockpit-api`（Host，`POST`） | 人工复核动作：wiki review / page save·create·delete·check / suggestion resolve / source add / trash restore·purge；kb reparse·remove；memory note add·status·rewrite·decay·remove·promote、entry forget（invalidate·archive·restore·demote）、suggestion resolve、maintain；persona resolve / keep / drop / merge apply / manual / one-liner |
| `/cockpit-api/events` | SSE：写入后推 `{kind, action, at}`，页面据此刷新；只有事件元数据，不含记录内容 |
| 控件来源 | `@deepseek-ai/dsh-client-ui-primitives`：宿主 `PLATFORM_MODULES` 已 seed 的平台模块，client bundle 只在运行时 `require`，不打包副本 —— 面板的按钮 / 菜单 / 标签 / 分段页签 / 输入框 / 图标与侧边栏、设置页完全同源，主题 token 自动跟随（深色 / 浅色） |
| 版式来源 | 借 Cockpit Harness 的信息架构：`PageHeader`（kicker / 标题 / 统计 / 动作 / 页签）、列表列 + 详情列、行级 `⋯` 菜单、逐行 diff 审阅、`Undo` 提示；不搬它的 CSS 与设计系统 |
| `lib/client.js` | `window.__ModuleLoader__.load({ id, factory })` 包装的 CJS 工厂，只 require `react` / `react/jsx-runtime` / `@deepseek-ai/dsh-client-ui-primitives` |
| `lib/index.js` | Host 行：`inject: ['webServer']`，注册 `/cockpit-api`；浏览器端不能直接调工具，所以用这条 HTTP 通道 |

边界：`GET` 只读；`POST` 是**人**的复核动作，Agent 没有对应路由（它走工具）。因此状态机不变量仍由各 store 持有：agent 写入不能把页面变成 `reviewed`，draft 写入丢 claim 必须失败，无来源观察不能确认，evict ≠ invalidate。

配置：`Config.dataDir`（默认 `~/.dsh/cockpit-plugin`）与可选的 `wikiDir` / `knowledgeDir` / `memoryDir` / `personaDir`，加 `maxBodyBytes`、`heartbeatMs`；必须与四个工具 bundle 的 `dataDir` 指向同一份数据。

### scene（Host + 浏览器端，独立包）

Cockpit Harness 的「场景」页（`SceneGallery` / `SceneWorkspace` / `OfficeLive` / `office/templates`）在这里是一个**独立 client 包**，不进 `spin-cockpit-ui`：它要 three.js，和知识工作台的按需加载互不牵连。

| 内容 | 作用 |
|---|---|
| `cockpit.scene`（子 slot） | 场景是 **Cockpit 的一个页签**，不是第二个入口：`spin-cockpit-ui` 在注册 `main` 时声明 `children: { 'cockpit.scene': { kind: 'single', scope: 'root' } }`，本包只往这个 slot 注册内容，两包互不 import；未装本包时该页签显示空状态 |
| 画廊 / 现场 / 执行 | 场景页签内的三个子视图：场景卡片（建/改名/复制/导出/删）、舞台（顶部常驻灯光/动作/连线控制）、阵容与协作开关 |
| 场景实现来源（client，`harness/`，同步于 2026-11-20） | **直接 vendor Cockpit Harness 的场景实现**（MIT，`spin-cockpit-harness/src/office/`）：`OfficeStage.tsx`（2D 等距工作台：窗景随时段、挂钟、软木板、书架、白板任务板、6 工位 + 经理室、茶歇区、会议室、机器人表情与气泡、区域走动）+ `RobotArt.tsx` + `motion.ts`，以及 `warroom-scene.ts` / `carrier-scene.ts`（three.js 作战室与航母甲板）+ 两个 React 外壳；样式由 `styles.ts` 注入（原 `workbench.css` + token，选择器前缀 `.cps`，keyframes 改名） |
| 同步方式（`harness/`） | 直接拷 harness 源文件后由脚本统一加工：去掉 CSS import、相对导入补 `.js`、`outputEncoding/encoding` → `outputColorSpace/colorSpace`（three r187）、`@ts-nocheck`、MIT 来源横幅。上游改动只需重跑同一套加工并 diff，语义变更会显式出现在 diff 里（本次：航母弹射改用独立 `tFlight` 时钟、尾焰/蒸汽贴图缓存、编队环可见性随离舰高度） |
| 适配层（client，`harness/toModel.ts`） | 把实时会话投影成 harness 的 `OfficeModel`：`working`→工位/`run`、`waiting`→待命/`wait`、`blocked`→审批台/`fail`、`idle`→茶歇、`away`→会议室；任务标题进白板与工位屏；run/thread/terminal/approval 保持 `null`，让场景走自己的空态而不编造事件 |
| 旧实现（已删除，client，`stage.ts`） | **carrier = 写实**：程序化生成的钢甲板贴图（板缝/铆钉/防滑颗粒/油渍）+ 粗糙度贴图、墙面盐蚀与模板喷字、危险条纹、系留环、弹射轨、拦阻索、偏流板、舰桥塔台、机库桁架与泛光灯（PBR + 软阴影）；**office = 卡通**：`MeshToonMaterial` 四段梯度 + 反壳描边、高饱和粉彩、圆润厚实家具（书桌/转椅/沙发/书架/白板/咖啡机/绿植/窗户与云）、无阴影贴图只用接触阴影；**warroom = 科幻**：近黑高光地板 + 自发光网格、全息圆桌（三层自转光环 + 光锥 + 顶环）、墙面 HUD 屏、霓虹边条、加性辉光、悬浮微动 |
| 3D 舞台（client，`stage.ts`） | three.js 渲染管线参照 Cockpit Harness `src/office/*`：PMREM 环境贴图（程序化生成，无外部素材）、PCF 软阴影、ACES 色调映射、按灯光的整套调色板（bg/fog/wall/floor/metal/trim/glow/spill）、房间（地板接缝、后墙+侧墙、天花灯带、踢脚 LED、墙面板、绿植）；工位=金属腿木面桌+显示器（屏上贴任务仪表盘）+座椅；圆桌/甲板各有自己的家具；机器人式 Agent（深色外壳 + 角色色肩甲/胸条 + 活动色面罩 + 天线 + 接触阴影 + 名称/气泡精灵）；指针轨道带阻尼与空闲缓慢漂移、滚轮缩放、射线拾取、空闲走向茶水角、有任务走回座位、截图导出 PNG；确定性（无物理、无随机） |
| 活动态（client，`roster.ts`） | `agentTeam` 任务优先（in_progress → working、pending 但有依赖 → blocked、pending 就绪 → waiting），其次 `subagentTiming.active`、`running`；`title` 投影与元数据都可能提供名字，二者都缺才退化成 id 尾缀 |
| `/cockpit-scene`（Host） | `GET scenes / scene / schema / events`（SSE 只推 `{action, id, at}`）；`POST scenes/create·update·delete·duplicate·export·cast·prefs·reset` |
| `Config` | `dataDir`（默认 `~/.dsh/cockpit-plugin/scene`，只写这里）、`maxBodyBytes` |

资源纪律：材质按 key 缓存并标记 `userData.shared`，重建房间时只释放对象自有资源；画布贴图按内容缓存（上限 220，LRU），所以反复切灯光/模板不会累积 GPU 贴图，任务文案变化也不会每帧新建纹理；切模板/灯光前先 `clearAvatars()` 走同一套释放路径，不会留下幽灵模型。

主题隔离：插件**不写** `documentElement.dataset.mode`（宿主自己的主题也读这个属性，写了会把整个 dsh 切成浅色）。主题只通过 `.cps[data-mode]`（办公室 2D 令牌）和 `theme` prop（三维调色）传递。

灯光映射：`auto` 跟随宿主明暗；`dawn/day` → 亮主题，`dusk/night` → 暗主题（三维场景只提供这两套调色，办公室 2D 另有四段窗景与灯光）；`prefers-reduced-motion` 传递给场景的 `reduced` 标记。

面板布局：现场页（舞台 + 右栏）与执行页（阵容 + 配置）各有一条可拖拽分隔条，宽度持久化在 `localStorage`（`cockpit.scene.side` / `cockpit.scene.exec`），并带 `role="separator"` 的键盘与读屏支持。

不变量：**场景是视图不是副本** —— `scenes.json` 只存 `agentId` + 角色 + 座位；阵容每次渲染都从宿主 `useSessions`（`SessionListState` + `subagentCatalog` 投影）重新推导，所以不会对“谁在跑”过期，也不会把对话内容落盘。座位唯一且在模板容量内（换模板会重新校验），因此“缩小房间”不会留下悬空的人。

### vision

| 工具 | 输入 | 输出 |
|---|---|---|
| `cockpit_vision_parse` | `image`（data URL 或路径）、`scene?` | `{ backend, scene, size, blocks[], relations[], checks[], warnings[], elapsedMs }` |
| `cockpit_vision_probe` | — | `{ ok, backend, status, detail }` |

### wiki

| 工具 | 作用 |
|---|---|
| `cockpit_wiki_status` | 计数与数据文件位置 |
| `cockpit_wiki_search` | 标题 / 摘要 / 正文搜索，返回片段 |
| `cockpit_wiki_page_get` | 页面 + citation + backlink + 状态 |
| `cockpit_wiki_page_write` | 创建 / 更新 draft；命中 reviewed / stale 时转 suggestion |
| `cockpit_wiki_source_add` | 从文本或本地文件导入 source（自动解析） |
| `cockpit_wiki_source_list` | 资料列表（不含正文） |
| `cockpit_wiki_generate` | 每份无页面资料生成一个 draft + citation |
| `cockpit_wiki_curate` | 统一大纲、同源互链、报告受保护页面与 claim 风险 |
| `cockpit_wiki_claim_check` | 写入前检查人工结论是否仍在 |
| `cockpit_wiki_context` | 生成 prompt-ready 的记忆 / 检索上下文 |
| `cockpit_wiki_graph` | 页面 / 资料节点与 citation / link 边 |
| `cockpit_wiki_ask` | 检索 + 引用回答；有模型路由时用模型，否则抽取式回答 |
| `cockpit_wiki_curate_llm` | 模型或确定性生成摘要 / 要点建议；claim 核对后进审核队列 |
| `cockpit_wiki_vault_open` / `vault_index` / `vault_read` / `vault_write` / `vault_import` | 本地 Markdown 目录：索引、读写、导入为 source |
| `cockpit_wiki_export` | 页面 + 引用导出到 `dataDir/export` |
| `cockpit_wiki_trash` | 回收站列表 / 恢复 / 清空 |
| `cockpit_wiki_revisions` | revision 列表 / 读取 / 与当前正文 diff |
| `cockpit_wiki_maintenance` | 缺引用 / 重复页面建议；接受合并不覆盖原页面 |
| `cockpit_wiki_suggestions` | 建议列表 |
| `cockpit_wiki_review` | 人工审核决定（agent 必须被明确要求） |
| `cockpit_wiki_suggestion_resolve` | 接受 / 拒绝建议（同上） |

## 4. Wiki 数据模型

```text
Source       原始资料：text / file / url，content + hash 去重
Page         页面：title / slug / summary / content / status / confidence / sourceIds
Citation     Page → Source，带 quote + locator
Revision     每次创建 / 写入 / 整理 / 审核
Review       人工审核记录
Claim        人改过并确认的句子；丢失则拒绝 Agent 写入
Suggestion   对 reviewed / stale 页面的待审改动
Log          最近 500 条操作
Trash        删除的页面与 citation
```

状态机：

```text
draft  --人审 accept-->  reviewed
draft  --人审 reject-->  draft
draft  --来源变化------>  stale
reviewed / stale --Agent 写入--> suggestion(pending) --人决定--> accepted / rejected / needs_rebase
```

硬边界：

1. Agent 只写 `draft`；
2. 整理（curate）只改 `draft`；`reviewed` / `stale` 原样返回为 protected；
3. 任何写入若会丢失 active claim → 抛错，不写；
4. suggestion 的 `baseHash` 与当前正文不一致 → `needs_rebase`，不自动合并。

## 5. 存储

```text
~/.dsh/cockpit-plugin/wiki/wiki.json          # 可配置 dataDir
~/.dsh/cockpit-plugin/wiki/export/            # cockpit_wiki_export 输出
~/.dsh/cockpit-plugin/knowledge/kb.db         # 可配置 dataDir，可重建
~/.dsh/cockpit-plugin/memory/mem.db           # 可配置 dataDir，可重建
~/.dsh/cockpit-plugin/persona/persona.db     # 可配置 dataDir，可重建
```

- Wiki 是单文件 JSON，通过「临时文件 + rename」原子写；`version: 2` 为当前结构；删除只会丢失 wiki 元数据。
- Knowledge 是 SQLite（`node:sqlite` + FTS5），表：`documents` / `chunks` / `chunk_fts` / `chunk_vec` / `citations`；`chunk_vec` 为空即纯关键词模式，删除 `kb.db` 后可从源文件重建。
- Memory 是 SQLite（`node:sqlite`），表：`notes` / `entries` / `suggestions` / `rejects` / `inject_log` / `note_revisions`；只放观察、结论、指针，不存 transcript 原文。
- Persona 是 SQLite（`node:sqlite`），表：`people` / `observations` / `relations` / `imports` / `rejects`；不存聊天原文，只存带 sourceRef / quote 的事实。

## 6. 安全与隐私

- **docs**：只读用户指定路径；不落盘、不联网；
- **vision**：图片只在一次请求内进内存；不写项目目录；
- **wiki**：只写 `dataDir`；`cockpit_wiki_review` / `suggestion_resolve` 是人工动作，工具描述明确要求先征得用户同意；
- 没有凭据存储：vision 的 API Key 走 dsh 插件 `Config`（部署方负责 profile 权限）。

## 7. Memory 不变量

```text
观察 new --人确认--> verified --晋升--> L4 条目
  │                     │
  │                    decay（到期不注入，行保留）
  │
  └─ stale / rejected（不晋升、不注入）

条目 active --invalidate--> invalid_at（保留，可 as_of 回看）
       active --evict--> archived（可 restore）
       L4 --demote--> L3 --demote--> L2 --demote--> L1
```

硬规则：

1. 观察必须带 `sourceRef`；没有来源不写。
2. `verified` 才会长期保留；未验证观察有 TTL，到期不注入。
3. L1 原文永不进注入。
4. merge / correct / prune 只产建议；人接受后才改状态。
5. `mark_cited` 只做粗粒度归因（标题复述 / 特征词），不是模型自评。

## 8. Persona 不变量

```text
抽取 / 模型 / 手工 ──> pending ──人确认──> confirmed
                                  │
                                  ├─ 单值字段：新值写 valid_from，旧值写 valid_to
                                  └─ TTL 到期 / 归档：进 review，可续期或收口

sensitive ──> 不进人物卡、不进注入，只报数量
```

硬规则：

1. 默认 pending；没有 `sourceRef` / `quote` 不能确认。
2. 拒绝留痕；同一事实第二次独立观察才复审，不永久静音。
3. 单值字段用 `valid_to` 表达“什么时候不再成立”，不删除历史。
4. 近似值只给合并建议；只有归一化后完全相同的值才自动合并。
5. 群聊上下文单独标记，不把群内互动当亲密关系。
6. 敏感事实不进入卡片 / 注入。

## 9. 已知限制

- Wiki 有独立页面（侧边栏 `Cockpit` 主面板）：浏览 / 审核 / 编辑 / 版本 / 回收站 / 图谱；写入只落 draft 或经人审，agent 仍走 `cockpit_wiki_*`；
- Vault 只支持 Markdown 读写；PDF 导出、tags / pin / recents、未链接页面还没端口；
- Memory 的注入 / as_of / Dream 触发仍走工具；UI 负责条目、观察、建议与四种遗忘；
- Memory 不建 L1 transcript 索引：交给宿主 session 查询，避免重复造一份原文；
- Memory 的语义 Dream pass（模型改写 / 合并）未端口；当前只有确定性扫描；
- Persona 的可观测特征（measures）、LLM 抽取、数据集导入未端口；当前只有规则抽取 + 人工确认；
- 前端有工具卡片 + `Cockpit` 主面板 / 会话视图；知识库导入与页图、Wiki 导出 / vault 编辑还没有 UI；
- 场景的 3D 表现是「房间 + 在场」：没有办公室家具动画、没有行走路径、没有语音/表情，也没有把子 Agent 的产出投影成场景内物件；
- Persona 的 `ask` 是规则检索，不是模型生成；没有依据时明确返回 unknown；
- `mark_cited` 需要调用方在 run 结束后手动回填；
- Wiki 的 suggestion 支持 content / citation / merge；merge 接受后只新建草稿，不改原页面；
- `generate` 是确定性骨架生成，不做模型润色；
- Knowledge 默认只有本地关键词索引：向量 + RRF 需要显式配置 `embeddingUrl` / `embeddingModel` + key（缺 key 报 `no-key`，请求失败报 `embed-failed`，都退回关键词）；解析引擎路由未端口；
- Knowledge 的 `citations` 表已建但还没有工具写入；引用目前由 wiki 的 citations 负责；
- `cockpit_wiki_ask` / `curate_llm` 在宿主没有可用模型路由时退化为抽取式 / 确定性生成，不报错；
- docs 的扫描件只会报告 `needsVlm`，不会自动调用 vision；
- vision 使用全局 `fetch`，没有接入 dsh 的网络策略；
- 所有工具输出都按字符截断，超长文档需要分页读取（当前 `cockpit_doc_read` 返回整篇，靠 `maxChars` 限制）。
