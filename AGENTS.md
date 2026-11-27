# AGENTS.md

`spin-cockpit-plugin` 的 agent 入口。目标：把 Cockpit Harness 的既有能力端口成 **DeepSeek Harness（dsh）** 可安装插件，而不是复制一个 Electron 应用。

## 先读

1. [`docs/GAP.md`](docs/GAP.md) —— 完整未端口清单与优先级；[`docs/PORTING.md`](docs/PORTING.md) —— 端口原则与边界；
2. [`docs/ARCH.md`](docs/ARCH.md) —— 包边界、工具清单、数据模型与不变量；
3. [`docs/USAGE.md`](docs/USAGE.md) —— 安装、profile、验证命令。

## 硬规则

1. **dsh 是宿主，不是库**：插件只通过 `ctx.tools`（必要时 `ctx.skills`）注册能力；不要 import dsh 内部包，不要假设 Electron。
2. **每个 bundle 一个职责**：`docs` 只解析文档，`vision` 只做视觉解析，`knowledge` 只做有状态索引与检索，`memory` 只做记忆与注入，`wiki` 只管理可审核页面；跨包复用放在 `spin-cockpit-shared`。
3. **UI 走 client 插件，不混入 host**：`packages/ui` 是 dsh `dsh.client` 插件，用 `tool.call.toolview` 注册工具卡片；不要从 host 工具里 import React，也不要把 Cockpit 设计系统整块搬进来。
4. **写权限**：Agent 写 `draft`；`reviewed` / `stale` 只能由人审或接受 suggestion。不要加“force”后门。
5. **claim 不可丢**：`## 要点` 里人工确认过的句子写入后成为 claim；任何 Agent 写入 / 整理若会丢 claim，必须失败并报告缺失项。
6. **不落盘隐私**：docs 只读文件；vision 图片只在一次请求内存里；wiki / knowledge / memory 只写配置的 `dataDir`；`kb.db` / `mem.db` 必须可删可重建，事实源不在这里。
7. **画像是观察，不是判决**：抽取默认 pending；没有 quote / sourceRef 不能确认；敏感事实不进卡片、不进注入；单值字段用 valid_to 保留历史。
8. **四种“忘”不能混**：invalidate（失效，保留可回看）/ decay（到期不注入）/ evict（归档可恢复）/ merge（先建议，人接受后才合并）。
9. **peerDependencies 两条都写**：与 dsh 共享实例的包同时出现在 `peerDependencies` 与 `devDependencies`；第三方运行时依赖放 `dependencies`。
10. **不新造可调参数**：部署可能不同的值走 `Config` schema，不写死。

## 端口来源

来源仓库：`../spin-cockpit-harness`。

- 文档解析：`electron/knowledge/parse.mjs`
- 视觉解析：`plugins/zhulong/main.mjs`
- Wiki：`plugins/notes/`（`main.mjs` / `claims.mjs` / `curate-structure.mjs` / `maintenance.mjs`）
- 知识库：`electron/knowledge/`（已端口 FTS/bigram 索引核心；向量、引擎、ask 待做）
- 记忆：`electron/memory/`（已端口观察 / L2–L4 / 注入 / 遗忘 / Dream 确定性扫描；语义 Dream 与 L1 索引待做）
- 人物画像：`electron/persona/`（已端口观察 / 确认 / TTL / 漂移 / as-of / 合并 / 注入；可观测特征、LLM 抽取、数据集导入待做）

端口时**保留领域语义**（状态、claim、review、citation），可以重写宿主适配层；不要为了“能跑”把不变量删掉。

## 验证

```sh
pnpm typecheck
pnpm build
pnpm test
pnpm smoke
```

真实 dsh 冒烟（可选，使用独立 profile，不碰用户 profile）：

```sh
dsh plugin --profile cockpit-dev add /absolute/path/to/packages/docs
dsh --profile cockpit-dev --dump-config
dsh --profile cockpit-dev
```

不要直接改 `~/.dsh/profiles/*` 下的用户 profile；验证用新 profile 或 `--patch` overlay。

## 提交

- 一个 PR 只做一类事：新增端口 / 修不变量 / 文档；
- 新增 bundle 必须同时更新 `docs/PORTING.md` 的状态与 `README.md` 的包表；
- 行为变化补 `tests/`，别只改 README。
