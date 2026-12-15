# 变体是独立策略：转正不再接管母策略（2026-12-15）

## 背景（用户口径）

> 变体虽然是从母体变化过来的，但它已经是独立个体了，母体和它是没有关系的，
> 母体不行不代表变体不行。

2026-12-11 已去掉建仓/清理/提名/状态的「母子连坐」（df40746）。但还有两处死结：

1. **promoted 变体不再建仓**：`runningChallengers` 只筛 `status === "running"`，
   转正后 status=promoted → 从建仓循环消失。
2. **转正写母策略 champions**：`champions[chal.style] = chal.id` + `championParams.set`
   → 变体参数被挂到母 strategy 名下，由 ACTIVE_STYLES 循环套用到母策略的新仓上
   （= 母子挂钩，违反「独立个体」）。

结果：value-stop10 转正后，低估值新仓（如 12-15 苏农银行）被按它的 stopPct=10 记账，
而 value-stop10 自己因为这个 status 反而退出建仓循环。

## 修复

| 位置 | 改动 |
|---|---|
| `src/lib/market/challenger.ts` | 新增 `isTradingChallenger(c)`：running 或 promoted 都算「仍在独立建仓」 |
| `scripts/record-journal.ts:471,683` | `runningChallengers` 改用 `isTradingChallenger`（promoted 变体继续以自己参数独立建仓） |
| `scripts/record-journal.ts:633-637` | promote 不再写 `champions[chal.style]` / `championParams`（取消母子挂钩）；只留 champion-log 审计 |
| `scripts/record-journal.ts:645` | 通知文案「成为 X 的新冠军」→「转正通过：X（独立策略·X系）」 |
| `scripts/record-journal.ts:592` | 判决循环仍只判 `status === "running"`（promoted 不重复判决） |
| `src/lib/market/strategy-lifecycle.ts` | promoted 变体状态=运行中/空转（按账本实测），不是历史 |
| `src/routes/strategies/positions.tsx` | runningChals / runningCount 纳入 promoted |
| `src/components/screener/factor-loop-panels.tsx` | runningCount / 池满判定纳入 promoted |
| `data/champions.json` | 清掉 `value: value-stop10`；champion-log 追加回滚说明 |
| 测试 | `isTradingChallenger`（challenger.test.ts）+ promoted 独立运行（strategy-lifecycle.test.ts） |

## 数据影响

- `data/champions.json` → `{}`（原 `{"value":"value-stop10"}`）；champion-log 追加一条回滚记录
- `value-stop10` 变体仍存在（status=promoted），继续用 stopPct=10 独立建仓
- 低估值主循环不再套用 value-stop10 参数（回退到代码默认 stop/目标/持有）
- 其他挑战者（rebound-hold12 / trend-stop8 / value-stop8）仍 running，不受影响

## 验证

- `npm test`: 257 + 1639 全过
- `tsc --noEmit`: 通过
- `record-journal` 跑一轮：无异常，输出 `no change`
