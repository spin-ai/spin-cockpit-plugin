# 文档地图

| 文件 | 回答 | 什么时候读 |
|---|---|---|
| [`../README.md`](../README.md) | 这是什么、有哪些包、怎么装 | 第一次进仓库 |
| [`PORTING.md`](PORTING.md) | 端口原则与能力映射 | 决定“要不要做这个功能” |
| [`GAP.md`](GAP.md) | **完整未端口清单**：P0 / P1 / 不搬，含原位置与建议形态 | 排下一批工作 |
| [`ARCH.md`](ARCH.md) | 包边界、工具清单、Wiki 数据模型与不变量 | 改代码前、review 时 |
| [`USAGE.md`](USAGE.md) | 安装、profile、验证、常见问题 | 实际使用 / 调试 |

## 一句话

**Cockpit 提供领域模型和验证过的行为；dsh 提供宿主、模型和工具调用；本仓库只做两者之间的端口。**

## 阅读顺序

1. 想装来用：`README.md` → `USAGE.md`；
2. 想加一个端口：`GAP.md` 找优先级 → `PORTING.md` 的检查清单 → `ARCH.md` 的包边界；
3. 想改 Wiki 行为：`ARCH.md` §4 状态机 → `packages/wiki/src/store.ts`；
4. 想改视觉解析：`docs/PORTING.md` §2.3 → `packages/vision/src/parse.ts`。
