# 【ZCode 顶层设计端 · 任务书 005】P1 数据一致性：同一事实只有一个口径

背景（CODE-AUDIT-2026-12-14.md 的 P1 六项，用户 2026-12-15 拍板「派」）：
账本/判决/文档各说各的，绩效归因和状态判定会算错。原则：**同一事实只有一个权威出处**；
补数据必须可审计，不许编。

## 修复项（六项）

1. **账本字段缺失回填**（exitKind 缺 94 / exitReason 缺 58 / variant 缺 363 / deepScan 缺 489）：
   - 只补元数据，**绝不改交易数字**（entry/exit/日期一律不动）。
   - 可推断的按规则回填：exit 价贴近 stop → stop、贴近 target → target、持满 hold 天 → time；
     推断不出的**留空**。回填的笔标 `backfilled: true`（或等价可审计标记），回填脚本要幂等。
   - variant 归因按 challengers.json 时间线；早于 since 日期的 10 笔（rebound-hold12/trend-stop8）
     只标 `provenance: "before-since"` 疑点，不硬改归属。
2. **strategy-gates 与 verdicts 数字统一**（t 值对不上、判负却没 disable）：
   以 verdicts 的 004 新口径数字为准，gates 的 reason 同步；两边读取收敛到同一函数+同一数据源，
   补测试钉住「gate 与 verdict 永远同数」。
3. **前复权残留清理**（etf-longterm-backtest / capture-etf-full / evidence / kline-store）：
   统一到项目既定 ADJUSTMENT_RULE；凡引用旧 qfq 口径的结论标「口径过时·待复核」，不冒充有效。
4. **deepScan 分类统一**（hub 归变体战绩 vs ledger 单列通道）：定 channelOf 为唯一权威，
   hub 的战绩归类改走 channelOf；同笔交易两处展示必须一致，补测试。
5. **dca-plan 数值漂移**：strategy-router 删硬编码（中证1000 14.86%），一律从 dca-plan.json
   单一出处读；文档同步当前值。
6. **rules-completion-snapshot 过期**：重算 5 个 artifact hash 或把 status 降为 stale——
   「hash 全不一致但 COMPLETE」不许存在。

## 边界

- 不动现役策略参数/阈值/推送/提案层；不改 004 的判决结论（只统一数据口径）。
- 账本回填先出**统计预览**（多少笔能回填/多少留空/判定规则分布）再落盘；分逻辑提交。

## 要求

- 六项各补测试；账本回填脚本幂等+可审计；npm test 全绿才提交。

## 验收（汇报里给齐）

1. 六项修复位置清单（file:line）。
2. 账本回填统计：回填 N 笔（按规则分布）/ 留空 M 笔 / 疑点标注 K 笔。
3. 口径统一表：事实 → 权威出处（一个事实一行）。
4. 测试数字 + commit hash。
