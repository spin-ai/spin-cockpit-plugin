# spin-cockpit-plugin

把 **Cockpit Harness**（`spin-cockpit-harness`）里已经验证过的能力，重新打包成 **DeepSeek Harness（dsh）** 可安装的插件组合包（bundle）。

```text
Cockpit Harness                      DeepSeek Harness
┌─────────────────────┐              ┌─────────────────────────────┐
│ Electron 桌面壳      │              │ dsh CLI / Web / Desktop     │
│ 五列 UI / 终端 / Git │              │                             │
│ Notes / Knowledge    │  ──端口──▶   │ Cordis 插件 + 工具 + skill   │
│ zhulong 视觉解析     │              │ 同一份本地数据模型            │
└─────────────────────┘              └─────────────────────────────┘
```

- 本仓库**不复制 Electron 壳**，只抽取可复用的领域能力和数据模型；
- 每个能力是一个独立的 npm 包 + `cordis.patch.yml`，可以单独安装；
- 写操作仍然遵守 Cockpit 的硬边界：Agent 只能改 `draft`，人工结论（claim）不能被悄悄丢掉。

## 包

| 包 | 作用 | 状态 |
|---|---|---|
| `spin-cockpit-shared` | 文档解析、JSON 原子写、搜索分词、Markdown 工具（非插件库） | 可用 |
| `spin-cockpit-docs` | `cockpit_doc_read`：PDF / Word / Excel / PPT / EPUB / 文本 → Markdown；`cockpit_office_render`：Office → HTML / 缓存 PDF（LibreOffice 可选） | 可用 |
| `spin-cockpit-vision` | `cockpit_vision_parse` / `cockpit_vision_probe`：截图 / 架构图 / PDF 页 / PPT 照片 → 区块 + 关系 | 可用 |
| `spin-cockpit-wiki` | Source → Page → Citation → Review、claim 保护、search / ask / curate / maintenance、vault / export / trash / revisions | 可用（含 UI） |
| `spin-cockpit-knowledge` | 本地 SQLite/FTS5 索引：ingest / search / read / ask / 页图 / list / remove / reparse；可选向量 + RRF（显式配置 embedding，默认不出网） | 可用（关键词 + 可选混合检索） |
| `spin-cockpit-memory` | 观察 / L2–L4 条目、注入预算与台账、四种遗忘、Dream 建议 | 可用（含 UI） |
| `spin-cockpit-persona` | 人物画像：带来源的观察、确认 / 复核、TTL、漂移、as-of、合并、注入 | 可用（含 UI） |
| `spin-cockpit-scene` | Cockpit 面板里的「场景」页签：**直接复用 Cockpit Harness 的舞台实现**（办公室＝2D 等距工作台，作战室/航母＝three.js），实时阵容（从会话列表推导）、任务气泡、灯光与动作档位、座位与角色、协作开关 | 可用 |
| `spin-cockpit-ui` | 浏览器端：77 个工具卡片 + 侧边栏 `Cockpit` 主面板 / 会话视图（Wiki 页面·来源·待审·回收站·图谱、知识库、记忆、人物），控件用宿主 primitives、版式学 Cockpit Harness，写入走人工复核，SSE 实时刷新 | 可用 |

后续与完整差距清单见 [`docs/GAP.md`](docs/GAP.md)：knowledge 的向量/解析引擎、memory 的语义 Dream、persona 的可观测特征/模型抽取、Wiki 的 vault/PDF 导出、office 渲染、IM webhook。

## 安装

先构建：

```sh
pnpm install
pnpm build
pnpm verify
```

把某个 bundle 装进一个 dsh profile：

```sh
dsh plugin --profile cockpit add /absolute/path/to/spin-cockpit-plugin/packages/docs
dsh plugin --profile cockpit add /absolute/path/to/spin-cockpit-plugin/packages/wiki
dsh plugin --profile cockpit add /absolute/path/to/spin-cockpit-plugin/packages/knowledge
dsh plugin --profile cockpit add /absolute/path/to/spin-cockpit-plugin/packages/memory
dsh plugin --profile cockpit add /absolute/path/to/spin-cockpit-plugin/packages/persona
dsh plugin --profile cockpit add /absolute/path/to/spin-cockpit-plugin/packages/vision
dsh plugin --profile cockpit add /absolute/path/to/spin-cockpit-plugin/packages/ui
```

`dsh plugin add` 接受本地目录、`file:`、tarball 或 npm 包名。

已在 dsh `0.2.1-rc.2` / `0.2.2-rc.1` 上实测：七个包分别 `dsh plugin add` 后，`--dump-config` 均出现
`# == spin-cockpit-docs` / `# == spin-cockpit-wiki` / `# == spin-cockpit-knowledge` / `# == spin-cockpit-memory` / `# == spin-cockpit-persona` / `# == spin-cockpit-vision` / `# == spin-cockpit-ui` 层。
UI 包是浏览器端 `dsh.client` 插件，服务启动后会被列进 `__DSH_BOOT__` 的 client roster。

安装后：

```sh
dsh --profile cockpit --dump-config   # 应出现 # == spin-cockpit-docs 等层
dsh --profile cockpit                 # 启动
```

不安装、只做本地开发时，用 patch overlay：

```sh
dsh web --patch ./examples/cockpit.patch.yml
```

（`examples/cockpit.patch.yml` 里的绝对路径需要先按本机仓库位置改。）

## 数据位置

| 插件 | 默认位置 | 说明 |
|---|---|---|
| wiki | `~/.dsh/cockpit-plugin/wiki/wiki.json` | 可用插件配置 `dataDir` 覆盖 |
| knowledge | `~/.dsh/cockpit-plugin/knowledge/kb.db` | 可重建的索引；原始文件不搬动 |
| memory | `~/.dsh/cockpit-plugin/memory/mem.db` | 只放观察 / 结论 / 指针；事实源在 session / wiki |
| persona | `~/.dsh/cockpit-plugin/persona/persona.db` | 只放人物 / 观察 / 关系；删除可重建 |
| docs / vision | 不落盘 | 只读文件或一次请求内处理图片 |

Wiki 的正文和元数据都在一个可读 JSON 里；删掉它可以重建，不会影响原始资料文件。

## 设计约束

1. **不把 dsh 当执行层之外的框架**：插件只通过 `ctx.tools` 暴露能力，不碰 dsh 内部；
2. **不把 Electron API 带进来**：没有 `ctx.fs.pickDirectory`、`ctx.ui`、`ctx.commands` 依赖；
3. **写权限分层**：Agent 写 `draft`；`reviewed` / `stale` 只能由人审或接受建议；
4. **人工结论优先**：`## 要点` 里由人改过的句子会被记为 claim，丢失就拒绝写入；
5. **隐私默认本地**：docs / vision 不落盘，wiki 只写 `dataDir`。

## 开发

```sh
pnpm typecheck
pnpm build
pnpm test
pnpm smoke      # 用假 ctx 加载每个 bundle，检查工具注册
```

目录：

```text
packages/
  shared/   文档解析 / 文本 / 原子写
  docs/     dsh bundle
  wiki/     dsh bundle
  knowledge/ dsh bundle
  memory/   dsh bundle
  persona/  dsh bundle
  ui/       dsh client UI bundle（工具卡片 + Cockpit 面板）
  scene/    dsh client UI bundle（3D 协作场景）
  vision/   dsh bundle
docs/       端口矩阵、架构、用法
examples/   本地 overlay patch
scripts/    打包冒烟
```

## License

MIT
