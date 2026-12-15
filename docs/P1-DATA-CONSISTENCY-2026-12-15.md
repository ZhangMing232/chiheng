# P1 数据一致性修复 · 任务书 005（2026-12-15）

## 1. 六项修复位置（file:line）

| # | 修复 | 位置 |
|---|---|---|
| ① | 账本字段回填 | `src/lib/market/book-backfill.ts`（纯逻辑：planBackfill/applyBackfill）；`scripts/backfill-book-meta.ts`（预览/落盘，原子写，幂等） |
| ② | gates/verdicts 同数 | `src/lib/market/verdict-gate-sync.ts`（gateReasonOf/gateVerdictDrift/syncGateReasons）；`scripts/record-journal.ts:561` 写 gate 改走 gateReasonOf；`data/strategy-gates.json` breakout reason 同步为 t=-2.26/619笔/200天 |
| ③ | 前复权残留 | `src/lib/market/evidence.ts:17,26`、`registry.ts:156`、`kline-store.ts:6-8` 口径统一为 ADJUSTMENT_RULE(fqt=0)；`scripts/etf-longterm-backtest.ts:13,101` 标"口径过时·待复核" |
| ④ | deepScan 分类统一 | `src/lib/market/trade-channel.ts`（channelOf 唯一权威）；`ledger.ts` re-export；`hub.ts` StrategyStat 加 channel 字段；策略榜展示 `origin · channel` |
| ⑤ | dca-plan 数值漂移 | `src/lib/market/strategy-router.ts:124` 删硬编码年化数字改指向 dca-plan.json；`docs/FAST-MONEY-RESEARCH.md:84` 加快照说明（当前值以 json 为唯一出处） |
| ⑥ | snapshot 过期 | 重跑 `scripts/rules-completion-snapshot.ts`，7 个 artifact hash 重算，status=COMPLETE 且 at=2026-12-15T05:30Z |

## 2. 账本回填统计（先预览再落盘）

| 项 | 数 | 规则 |
|---|---|---|
| 总笔数 | 545 | — |
| **exitKind 回填** | **36** | 有 exitReason 但缺 exitKind → 标 `legacy`（不冒充 intraday/daily，不污染分桶统计） |
| **疑点标注** | **10** | rebound-hold12 6 笔、trend-stop8 4 笔早于 since=2026-11-17 → 标 `provenance:"before-since"`，**不硬改归属** |
| variant 留空 | 327 | = 冠军原版，不是数据丢失，不编 |
| deepScan 留空 | 447 | 同上 |
| 交易数字改动 | **0** | entry/exit/日期逐笔比对完全一致 |
| 幂等 | 通过 | 第二次运行 changes=0 |

所有回填笔打 `backfilled:true` + `_backfillRules`（规则来源），可审计。

## 3. 口径统一表（事实 → 权威出处，一个事实一行）

| 事实 | 唯一权威出处 |
|---|---|
| 一笔交易的通道（现役/挑战者/深扫/前瞻） | `trade-channel.channelOf` |
| 一笔交易的策略归属与战绩 | `hub.buildStrategyBoard`（变体独立） |
| 闸门停用原因的数字 | `strategy-verdicts.json` → `gateReasonOf`（gates 只派生） |
| 结算/收益回测的复权口径 | `a-share-rules.ADJUSTMENT_RULE` = fqt=0 |
| 定投年化/回撤/3年最差 | `data/dca-plan.json`（router 文案只指向，不硬编码） |
| 规则完成状态与 artifact hash | `scripts/rules-completion-snapshot.ts` 重算的 snapshot |
| 账本元数据是否补过 | `backfilled` + `_backfillRules` 标记 |

## 4. 测试数字

- typecheck 通过；`npm test` **251 + 1623 全过，0 失败**（本任务新增 7 条）
- eslint error 0；/today 200
- 新增测试钉住：回填幂等/不改数字/疑点只标不改、gate 与 verdict 永远同数、channelOf 唯一分类

## 5. commit hash

见最终汇报。
