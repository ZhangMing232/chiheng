/**
 * 无新仓说明推送的守门测试（2026-12-16 修的 2 个 bug）：
 *   1) stamp 必须按 tradingDate 去重（旧 sent:true 不许挡住第二天）
 *   2) 今天已有新仓 → 不推「无新仓」说明
 */
import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";

const src = readFileSync("scripts/push-no-open.ts", "utf8");

test("stamp 按 tradingDate 去重，不按裸 sent 挡跨天", () => {
  assert.match(src, /stamp\.sent && stamp\.tradingDate === day/, "只有同一天 sent 才跳过");
});

test("stamp 写入带 tradingDate", () => {
  assert.match(src, /sent: true, tradingDate: day/, "成功 stamp 带日期");
  assert.match(src, /sent: false, tradingDate: day/, "失败 stamp 也带日期");
});

test("今天已有新仓 → 不推无新仓说明", () => {
  assert.match(src, /todayOpened > 0/, "要有新仓闸");
  assert.match(src, /已有 \$\{todayOpened\} 笔新仓，不推无新仓说明/, "调用方靠闸跳过推送");
});


test("预算满时无新仓说明单列预算闸（任务书 009）", () => {
  const src = readFileSync("scripts/push-no-open.ts", "utf8");
  assert.match(src, /formatBudgetNotice/, "push-no-open 必须接预算提示");
  assert.match(src, /budgetLine/, "预算提示要传进 formatNoOpenNotice");
  assert.match(src, /countOpenSince/, "预算仓位数必须沿用跟单口径，排除 startedAt 之前的历史样本工厂仓");
  assert.doesNotMatch(src, /budgetStatusOf\(b, held\.size\)/, "不能用全量 held.size 造成预算口径漂移");
});

test("今日新仓挡和成交数使用统一跟单口径，跳过纸面仓与前瞻观察", () => {
  assert.match(src, /countFollowTrades\(book\.days \?\? \[\], day, "any"\)/, "无新仓挡按当天跟单账户全部交易计数");
  assert.match(src, /countFollowTrades\(book\.days \?\? \[\], day, "closed"\)/, "成交数按当天已结跟单账户交易计数");
});

test("账本读失败时不把未知误报成零成交/无新仓", () => {
  assert.match(src, /账本读不到，跳过本次推送并留给调度器重试/);
  assert.match(src, /process\.exitCode = 1;\s*return;/);
  assert.doesNotMatch(src, /let filled = 0|let todayOpened = 0/);
});
