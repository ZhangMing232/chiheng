# 全量代码审查报告 · 2026-12-14

范围：`/Volumes/colorful/chiheng` 全部源码（673 个 TS/TSX 文件 / 11.4 万行）。
方式：typecheck + 全量测试 + eslint + 4 个并行专项审查代理（策略数据链 / 调度脚本 / UI路由 / 规则合规）。

## 基础检查

| 项 | 结果 |
|---|---|
| `tsc --noEmit` | 通过 |
| `npm test` | 251 + 1583 全过，0 失败 |
| eslint error | 7 → 0（本次已修） |
| eslint warning | 191（未用变量为主，非阻断） |
| 服务 | /today、/strategies/positions、/strategies/screener 全 200 |

## 本次已修

### 调度（audit-scheduler）
1. **可转债 T+0 僵尸任务**：`home-server.mjs` 仍每天 15:20 抓可转债（stamp 延续到 12-14）。已注释掉调用与定时器，函数保留备查。
2. **周末空跑**：6 个收盘任务（dailySignalGate / convertible / idxCloses / dcaPlan / dailyCandidates / resumeProgress）缺市场闸，周末照样产出伪新鲜 stamp。已统一加 `isMarketOpen(_day)`。
3. **变体建仓连坐**：`record-journal.ts` 用母策略 style 查 gateDisabled。已改为按变体 id 判。
4. **despair 状态漏判**：`strategy-lifecycle.ts` 的 `CODE_ACTIVE` 没同步 `despair`（12-14 已上线），会把现役策略误判"已停"。已补。

### 策略数据链（audit-strategy-data）
5. **账本读错用户**：`getStrategyPerf` 硬编码 `OWNER_ID=dev-user`，与页面对账读当前登录用户不一致。已改 `requireUserId()`。
6. **战绩未扣费**：`daily-candidates.ts` 手工算毛收益。已改走 `netReturn`。
7. **闸门未传入**：`getStrategyPerf` 给 `buildLifecycle` 传 `{}`，闸门停用的策略不显示。已读 `strategy-gates.json` 传入。
8. **ledger note 语义错**：`note` 被赋成 status。已改为读 challengers 的 note，并补类型字段。

### UI 路由（audit-ui-routes）
9. **StyleId 重复**：`"despair"` 写了两次。已去重。
10. **navHit 归组不全**：/strategies/manage/signals/tracking 打开后顶栏空白、侧栏不激活。已加兜底到"账本与持仓"。
11. **死链与未用导入**：删了已下线的 /inbox 命令项、10 个未用图标导入、"跟单与持仓"统一改名"账本与持仓"。
12. **注释漂移**：positions tab 注释"6合3"改为"6合4"。

### 基础质量
13. 7 个 eslint error 全修（1 个 let→const、3 个空 catch 加注释、3 个全角空格）。

## 待处理（按优先级，未改）

### P0 · 规则层（影响所有历史回测结论）

1. **回测成本口径不一致**：`backtest-legality.ts:104` 的 `ROUND_TRIP_COST_PCT=0.15%` vs `a-share-rules.ts:241` 的权威成本 0.302%（10万本金，双边佣金+印花+过户+滑点）。相差 0.152pp，**所有按 0.15% 扣费的回测系统性高估收益**。涉及 full-edge-scan / limitup-rhythm / mainline-dip-backtest / daban / mild-rise。
2. **checkLegality 只比日期字符串**：`backtest-legality.ts` 未校验 buy/sell 在 bars 中按交易日顺序，bars 乱序时仍可能用未来数据成交（look-ahead）。
3. **一字板涨停幅度硬编码 10%**：`limitUpSealed` 默认 `limitPct=10`，创业板/科创板 20%、北交所 30%、ST 5% 会被误判开板，制造买不进的假收益。
4. **checkOrder 未应用价格笼子**：`a-share-rules.ts` 定义了 PRICE_CAGE 但 checkOrder 从未调用；push-buys 传 `skipTimeCheck:true` 且不传 prevClose，规则闸门实际只剩整手+正价格两道。

### P1 · 数据一致性

5. **账本字段缺失**：`dev-user.json` 543 笔中 exitKind 缺 94、exitReason 缺 58、variant 缺 363、deepScan 缺 489；42 笔 variant 不在 challengers.json（其中 foresight 47 笔）；rebound-hold12/trend-stop8 有 10 笔早于 challengers 的 since 日期。
6. **strategy-gates 与 verdicts 分裂**：verdicts 中 trend=-2.099、breakout=-2.257 判负，但 gates 只有 breakout=disabled（且 reason 的 t=-2.35 与 verdicts 的 -2.257 不一致）。
7. **前复权残留**：`etf-longterm-backtest.ts`、`capture-etf-full.ts`、`evidence.ts`、`kline-store.ts` 仍有"回测用前复权/qfq"口径，与 ADJUSTMENT_RULE 冲突。
8. **deepScan 分类不一致**：hub 把深扫笔归变体策略战绩，ledger 把深扫单列通道，同笔交易两处口径不同。
9. **dca-plan 数值漂移**：strategy-router 硬编码中证1000 14.86%，当前 dca-plan.json 是 15.12%，文档也写旧数。
10. **rules-completion-snapshot 过期**：记录的 5 个 artifact hash 与当前文件全不一致，但 status=COMPLETE、auditProblems=[]。

### P2 · 工程 hygiene

11. **崩溃循环**：`home-server.mjs` 起不来时 exit(1)，launchd KeepAlive=true 每 60 秒重拉；`launchctl list` 显示 serve 上次退出码 127。
12. **shutdown 漏清 17 个定时器**：退出窗口内仍会拉起子进程。
13. **时区不一致**：日志用 Asia/Shanghai，业务任务用机器本地时区 + `sv-SE`，主机时区非上海时 9:26/15:00 窗口漂移。
14. **三层保活竞态**：cron + launchd + 登录项三路并存，探测端点 /today vs / 不一致（/ 是 307，curl -sf 会误判存活）。
15. **191 个 eslint warning**：159 个未用变量（today.tsx 仍拉 reasons/flow/daban 三个不用的接口，SSR 包增大）、29 个 react-refresh、3 个 hooks deps。

## 结论

项目功能层面健康（测试全过、服务正常、页面口径已按"一个账本多策略平级"打通）。

**真正的硬伤在规则层**：回测成本口径 0.15% vs 权威 0.302% 的差异会让所有历史"正期望"结论偏高 0.15pp——对于 t=1.29 这种勉强为正的策略，足以翻转结论。这是下一轮最该优先处理的。
