# 主买入区静默失效修复 + 推送口径统一 · 任务书 006（2026-12-15）

## 1. 根因（一句话 + 复现 + a00a685 关联）

**根因：`scripts/record-journal.ts` 在 d46e587（12-14 绝望底仓策略化）引入了三处
`watchList(await enrich(universe.quotes), ...)`，而 `enrich` 从未定义** → 每次跑到
主买入区就抛 `ReferenceError: enrich is not defined`（serve.log:16291 实锤），
短命进程直接退出，用户侧表现是「触价不成交 + signals 零行 + 无推送」。
前瞻腿补买在独立路径（不受影响），所以它正常成交 2 笔。

**复现路径**：`node --experimental-strip-types --import ./scripts/alias.mjs scripts/record-journal.ts`
→ `ReferenceError: enrich is not defined`。

**与 a00a685 的关系**：a00a685（任务书 002，12-14 22:47）只改了推送段（pushNewOpens/
pushNewExits 收编），**没有动主买入区**；真正的破坏来自更早的 d46e587（12-14 绝望底仓策略化
加入 `enrich(...)` 调用）。a00a685 的嫌疑排除。

**附带发现的第二 bug（同一根因族）**：`strategies.ts:styleOf` 漏了 `"despair"` →
`runBook` 开头 `filter(trade => styleOf(trade) != null)` 把今天的 despair 交易全删掉，
主买入区又重买一遍 → 账本每分钟被重写（serve.log 每分钟 `bought dev-user 2026-12-15 4`，
但重启前账本一直是 10 笔）。已修：`styleOf` 补上 despair。

`loadUniverse` 内部已调 `enrichQuotesWithDespair`（quotes.functions.ts:191），
所以三处多余的 `enrich(...)` 直接删掉，改用 `universe.quotes`。

## 2. 修复 diff 概览

| 文件 | 改动 |
|---|---|
| `scripts/record-journal.ts` | 删三处未定义的 `enrich(...)` 调用（主买入区 803 / 挑战者 915 / 深扫 936） |
| `src/lib/market/strategies.ts` | `styleOf` 补 `"despair"`（否则 despair 交易被 filter 掉重买） |
| `src/lib/market/plan-format.ts`（新） | 推送「策略计划单」文案函数：挂=buyPrice，竞价审核价单独标注 |
| `scripts/push-buys.ts` | `fmt` 改用 `formatPlanLine`；口径说明「策略计划价 vs 竞价审核价」 |

### 防复发测试清单
- `src/lib/market/main-buy-guard.test.ts`（7 条）：
  - record-journal 不得出现未定义的 `enrich(` 调用
  - 主买入区三环节齐全（watchList/takeBuys/appendSignals）
  - 触价链路：hit=true → takeBuys 产生 additions；hit=false 不买；已持仓不重复买
  - 静默留痕：hard 闸写 gate-blocks；主买入区不许空 catch
  - **styleOf 必须认出所有 STYLE_IDS（含 despair）**
- `src/lib/market/plan-format.test.ts`（3 条）：计划价 vs 竞价价不混叫、缺失不顶替

## 3. 今天 5 只触价票的处理结果

修复前（13:20–13:50）：signals 零行、主买入区零成交、serve.log 报 enrich ReferenceError。

修复后（13:50 起），今日账本实际成交 10 笔，其中 despair 4 笔：

| 票 | 计划价 | 账本 entry | 结果 |
|---|---|---|---|
| 志特新材 | 9.43 | 9.38 | 已成交（现价触及计划价，按计划价记） |
| 国光电气 | 39.55 | 39.55 | 已成交 |
| 上海港湾 | 19.37 | 19.37 | 已成交 |
| 钧达股份 | 29.89 | 29.89 | 已成交 |
| 陕西华达 | 28.34 | — | 未成交（现价未回到计划价） |
| 明阳智能 | 7.28 | — | 未成交（现价 7.29 > 计划价 7.28，已离开计划价，不 hit） |

另：signals 留痕从 0 行恢复到 20 行（despair 10 只全记，含未触价的），选择偏差的分母补回来了。
修复后跑 record-journal 输出 `no change`——不再重复 bought 4（styleOf 修复生效）。

## 4. 推送口径统一（任务书 006 追加）

- 挂单/止损/目标/持有期一律用**策略计划价**（`buyPrice`/`stop`/`target`/`holdDays`，
  出自 `quoteOrder` 单一出处）；文案叫「策略计划单 挂 X · 止损 Y · 目标 Z · 持 N 天」
- 竞价审核价单列「竞价审核价 X(±%)」，不叫「挂」
- 尾部口径说明：「挂单/止损/目标/持有期均为策略计划价（quoteOrder 单一出处）；竞价审核价仅作审核参考，不是执行价」
- 与任务书 003 衔接：「挂单价是限价等触价，触到才成交；成交瞬间会推『赤轨开仓』」

### 改后文案样例

绝望底仓一只：
```
🟢 志特新材 300986 | 策略计划单 挂 9.43 · 止损 8.49 · 目标 11.79 · 持 120 天 · 竞价审核价 9.28(-1.59%)
```

低估值一只：
```
🟢 贵阳银行 601997 | 策略计划单 挂 5.88 · 止损 5.53 · 目标 6.59 · 持 8 天 · 竞价审核价 5.88(0.00%)
```

## 5. 测试数字

- typecheck 通过；`npm test` **251 + 1633 全过，0 失败**（新增 10 条）；eslint 0 error；/today 200
- 实盘：修复后 record-journal 输出 `no change`，今日账本 10 笔无重复

## 6. commit

见最终汇报。
