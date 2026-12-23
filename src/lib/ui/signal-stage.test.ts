/** 钉住跨页状态文案：读不到不等于没有，审核通过不等于账户执行资格。 */
import assert from "node:assert/strict";
import { test } from "node:test";
import {
  executionConditionLabel,
  ledgerCountLabel,
  reviewedSignalCounts,
  todayExecutionFallbackReason,
  todayActionPriorityText,
  todaySignalEmptyState,
  signalLoadStateOf,
} from "@/lib/ui/signal-stage";

test("执行阶段文案按账户模式区分，未知模式不装作通过", () => {
  assert.equal(executionConditionLabel("budget"), "执行条件通过");
  assert.equal(executionConditionLabel("sample-factory"), "条件通过 · 仓位示意");
  assert.equal(executionConditionLabel(undefined), "执行条件不可确认");
  assert.equal(executionConditionLabel("unknown"), "执行条件不可确认");
});

test("账本读不到时不把 0 笔写成真实成交数", () => {
  assert.equal(ledgerCountLabel(null, 3), "账本成交 3 笔");
  assert.equal(ledgerCountLabel(null, undefined), "账本成交 — 笔");
  assert.equal(ledgerCountLabel("服务端账本没返回", 0), "账本读不到 · 成交数不可确认");
});

test("信号加载状态把读取失败、确实为空、有数据分开", () => {
  assert.equal(signalLoadStateOf({ loadError: "请求失败", summary: null }), "error");
  assert.equal(signalLoadStateOf({ loadError: null, summary: null }), "empty");
  assert.equal(signalLoadStateOf({ loadError: null, summary: { limitUp: 0 } }), "ready");
});

test("today 空态区分名单不可用、真实空名单、只有观察票和逐票被拦", () => {
  assert.equal(todaySignalEmptyState({ date: "", issue: "审核名单读取失败", candidateCount: 0, actionableCount: 0, observingCount: 0 }).tone, "warn");
  assert.match(todaySignalEmptyState({ date: "2026-12-22", candidateCount: 0, actionableCount: 0, observingCount: 0 }).title, /名单为空/);
  assert.match(todaySignalEmptyState({ date: "2026-12-22", candidateCount: 4, actionableCount: 0, observingCount: 4 }).detail, /4 只.*观察名单/);
  assert.match(todaySignalEmptyState({ date: "2026-12-22", candidateCount: 3, actionableCount: 0, observingCount: 0 }).detail, /逐票审核与执行原因/);
});

test("审核通过数独立于是否有竞价价，名单不可用时显示未知而不是 0", () => {
  assert.deepEqual(reviewedSignalCounts("2026-12-22", [
    { verdict: "ok", auctionPrice: null },
    { verdict: "ok", auctionPrice: 10 },
    { verdict: "warn", auctionPrice: 9 },
  ]), { candidateCount: 3, approvedCount: 2, pricedApprovedCount: 1 });
  assert.deepEqual(reviewedSignalCounts("", []), { candidateCount: null, approvedCount: null, pricedApprovedCount: null });
});

test("逐票未成单原因优先展示已知事实，不把策略参考价说成执行触发价", () => {
  const base = { path: "中长线", approval: "审核通过", planAvailable: true, ledgerAvailable: true, alreadyHeld: false };
  assert.equal(todayExecutionFallbackReason({ ...base, executionReason: "缺有效竞价成交价 · 当前显示的是策略参考价" }), "缺有效竞价成交价 · 当前显示的是策略参考价");
  assert.equal(todayExecutionFallbackReason({ ...base, alreadyHeld: true, executionReason: "缺有效竞价成交价" }), "已有未平仓持仓 · 不重复开仓");
  assert.equal(todayExecutionFallbackReason({ ...base, ledgerAvailable: false, alreadyHeld: true }), "账本不可用 · 实际持仓状态未知");
  assert.equal(todayExecutionFallbackReason({ ...base, planAvailable: false, executionReason: undefined }), "不可确认 · 执行方案不可用");
});

test("today 首屏明确全局打法优先于单票执行检查", () => {
  assert.match(todayActionPriorityText({ modeKey: "wait_empty", modeTitle: "空仓等待", executableCount: 3 }), /全局结论：空仓等待.*逐票执行条件检查通过 3 只.*是否行动仍按全局打法判断/);
  assert.match(todayActionPriorityText({ modeKey: "attack_signal", modeTitle: "按信号执行", executableCount: 2 }), /已通过判决.*2 只/);
  assert.match(todayActionPriorityText({ modeKey: "wait_empty", modeTitle: "空仓等待", executableCount: null }), /逐票通过数量暂不可确认/);
});
