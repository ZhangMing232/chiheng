# 盘中无新仓说明推送 · 任务书 003（2026-12-15）

## 1. 实现

| 文件 | 改动 |
|---|---|
| `src/lib/market/open-status.ts`（新） | 纯函数：分类计数（挂单/已持仓挡/被闸/成交回填）+ 两种结论文案 |
| `src/lib/market/open-status.test.ts`（新） | 7 个测试钉住口径 |
| `scripts/push-no-open.ts`（新） | 10:30~11:30 窗口推送；owner 闸；stamp 真发出才写、失败下轮重试 |
| `src/lib/market/session.ts` | 新增 `shanghaiMinutes()`（分钟级上海时间，避免主机时区漂移） |
| `scripts/home-server.mjs` | 新增 `runPushNoOpen` 每分钟拉起（10~11 点 + 交易日闸） |
| `scripts/push-buys.ts` | change/weekly/first 三种挂单推送末尾加固定预期句（同一 lines 数组，一处覆盖三种） |

## 2. 文案样例（实跑）

正常等待：
```
赤轨盘中 · 10:30 无新仓说明
【盘中开仓状态 · 2026-12-15】
今日挂单 3 只（9:26 竞价审核 verdict=ok，已剔除已持仓）
触价成交 0 只 · 未触价 3 只（挂单价是限价，等回调）
已持仓挡 0 只（账本未结持仓，不重复开仓）
被闸 0 只（gate-blocks.jsonl 当日记录）

到 10:30 无新仓，属正常等待触价，不是系统故障。
```

被闸拦截：
```
赤轨盘中 · 10:30 无新仓说明
【盘中开仓状态 · 2026-12-15】
今日挂单 1 只（9:26 竞价审核 verdict=ok，已剔除已持仓）
触价成交 0 只 · 未触价 1 只（挂单价是限价，等回调）
已持仓挡 0 只（账本未结持仓，不重复开仓）
被闸 1 只（gate-blocks.jsonl 当日记录）
  · hard / value：回测 t=-2.3 无 alpha（691笔/212天）

到 10:30 无新仓，主要被风控闸拦下（1 只），不是系统故障。
```

## 3. 去重与重试口径（一句话）

`data/no-open-push-${userId}.json` 以 tradingDate 为键，只有 `sendPushPlus` 真返回成功才写 `sent:true`（当天不再推），失败留 `sent:false` 下一分钟自动重试——与 pushNewOpens/pushNewExits/日终同一口径。

## 4. 测试数字

- `tsc --noEmit`：通过
- `npm test`：251 + **1609** 全过，0 失败（任务书前 1602，新增 7 条）
- eslint error：0；node --check 通过；/today 200
- 实跑 `--force`：挂单 10 / 等待 10 / 持仓挡 11 / 被闸 0，微信真发出、stamp 落盘
