# 提案层空转修复报告 · 任务书 001（2026-12-14）

## 1. 工作目录与 HEAD 确认

- 工作目录：`/Volumes/colorful/chiheng`
- 起点 HEAD：`d46e587`（确认已过）
- 诊断脚本：`scripts/genome-proposal-diagnose.ts`（固定 11 条语料，支持 `OLD_AI_MODULE` 跑 before）

## 2. 诊断 before/after（同语料同口径）

11 条固定提案：5 条有金融含义但被旧白名单挡的、2 条中文 style、4 条故意坏掉的（无参数/坏 id/无 pricing/未来函数）。
现有在跑：3 个（value/breakout/rebound 各 1，留空位）。

| 项 | before（旧源码） | after（新源码） |
|---|---|---|
| 接受 | 2 | **4** |
| 拒绝 | 9 | 7 |
| holdDays 越界拒 | 3 | 0 |
| stopPct 越界拒 | 1 | 0 |
| targetPct 越界拒 | 1 | 0 |
| 中文 style 拒 | 2 | 0 |
| 全缺参数拒 | 1 | 1 |
| pricing 缺失拒 | 0（**漏网**） | 1 |
| 未来函数拒 | 0（**漏网**） | 1 |

**关键修复**：旧的 2 个"接受"里，`p_future`（未来函数）和 `bad_id`（无 pricing，实际 id 合法）都是漏网提案——它们会带着污染样本进挑战者流水线。新口径两条都拒。
合法变体从 2 → 4（60日/250日/中文归一的两条都通过）。

## 3. 改动清单

| 文件 | 改动 |
|---|---|
| `src/lib/market/backtest-legality.ts` | `ROUND_TRIP_COST_PCT` 从硬编码 0.15% 改为 `roundTripFee(CAPITAL_PER_TRADE)*100` = **0.302%/往返**（fill-model 权威口径） |
| `src/lib/market/strategy-ai.ts` | KNOBS 放宽：holdDays[2,250]/stopPct[2,35]/targetPct[3,200]；加 `normalizeStyle` 中文归一；加 `PRICING_FILL_MODEL` 必填校验；未来函数一票否决；止损<止盈校验；prompt 同步新口径 |
| `src/lib/market/strategies.ts` | `STYLE_IDS` 补 `despair`（12-14 新上线的现役策略）；`StyleId` 去重 `despair` |
| `src/lib/market/strategy-ai.test.ts` | 现有 helper 补 pricing；新增 7 个测试钉住任务书口径 |
| `src/lib/market/backtest-legality.test.ts` | 新增费用口径测试（0.302% vs 旧 0.15%） |
| `scripts/genome-proposal-diagnose.ts` | 新建同口径诊断脚本 |
| `src/routes/settings.tsx` | （确认）PUSH//SCHEDULE 已无绝望底仓两个陈旧任务，无需改 |

## 4. 费用口径（权威）

`roundTripFee(100000) = 0.302%`：
- 佣金 万2.5 双边，单笔不足 ¥5 按 ¥5
- 过户费 万0.1 双边
- 印花税 万5 卖出单边
- 滑点 万10 双边

所有回测统一走 `backtest-legality.ROUND_TRIP_COST_PCT`（= fill-model 派生），旧 0.15% 废除。

## 5. 三个新变体样例（诊断语料中实际被接受的）

| id | style | 参数 | 费率 | 回测入口 | 预登记阈值 |
|---|---|---|---|---|---|
| `p_hold60` | value（低估值·长持60日） | hold=60 / stop=8% / target=30% | fill-model.roundTripFee 0.302% | `scripts/strategy-verdict.ts` → `clusterTOf`（全池日级聚类） | minTrades=12 / promoteT=+1.5 / rejectT=-1.5；六判据：BT_ONLY、日级聚类 \|t\|≥2、前后半同向、n≥30 |
| `p_hold250` | despair（绝望底仓·持满250日） | hold=250 / stop=5% / target=60% | 同上 | 同上 | 同上 |
| `p_cn1` | breakout（放量突破·短持，中文名归一） | hold=8 / stop=9% / target=20% | 同上 | 同上 | 同上 |
| `p_cn2` | rebound（中期反转·持20，中文名归一） | hold=20 / stop=8% / target=25% | 同上 | 同上 | 同上 |

阈值来源：`data/challenger-rule.json` + `src/lib/market/challenger.ts`；六切片判决入口 `scripts/strategy-verdict.ts`，口径未改。

## 6. 测试数字

- `tsc --noEmit`：通过
- `npm test`：251 + **1591** 全过，0 失败（任务书前为 1583，新增 8 条）
- 专项：`strategy-ai.test.ts` 23/23，`backtest-legality.test.ts` 全过

## 7. 提交

见本次会话 git log（commit hash 在最终汇报中给出）。
