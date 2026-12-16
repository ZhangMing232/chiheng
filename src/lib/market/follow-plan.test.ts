/**
 * 这个文件是干什么的：
 * 守住「今日跟单方案」的账户级口径：股数取整、单笔/总资金/名额三重约束、
 * 最大亏损计算、样本工厂降级、以及审核名单→跟单信号的过滤规则。
 */

import assert from "node:assert/strict";
import { test } from "node:test";
import {
  buildFollowPlan,
  countOpenSince,
  formatFollowOrderLine,
  sizeFollowOrder,
  toFollowSignals,
  type FollowPlanSignal,
} from "@/lib/market/follow-plan";
import type { CapitalBudget } from "@/lib/market/capital-budget";

const B: CapitalBudget = { totalCapital: 100000, perTrade: 20000, maxOpenPositions: 3 };

function sig(over: Partial<FollowPlanSignal> = {}): FollowPlanSignal {
  return { code: "600000", name: "浦发银行", strategy: "低估值", leg: "long", entry: 10, stop: 9, target: 12, holdDays: 8, ...over };
}

test("countOpenSince：未结持仓按跟单起始日截断", () => {
  const days = [
    { date: "2026-12-01", trades: [{ exit: null }, { exit: 9.5 }] },
    { date: "2026-12-10", trades: [{ exit: null }, { exit: null }] },
  ];
  assert.equal(countOpenSince(days), 3, "不传起始日 = 全部未结持仓");
  assert.equal(countOpenSince(days, "2026-12-05"), 2, "只数起始日及之后建仓的未结持仓");
  assert.equal(countOpenSince(days, "2026-12-11"), 0);
});

test("sizeFollowOrder：样本工厂模式（无预算）按 1 手示意，不拦截", () => {
  const s = sizeFollowOrder({ budget: null, entry: 10, stop: 9, target: 12, slotsLeft: null, remainingCapital: null });
  assert.deepEqual(s, { shares: 100, amount: 1000, maxLoss: 100, targetProfit: 200, allowed: true, blockReason: null });
});

test("sizeFollowOrder：预算模式按单笔上限与剩余资金孰低取整手，算清最大亏损", () => {
  const s = sizeFollowOrder({ budget: B, entry: 33.33, stop: 30, target: 40, slotsLeft: 3, remainingCapital: 80000 });
  assert.equal(s.shares, 600, "20000 / 33.33 ≈ 600.06 → 向下取整 600 股");
  assert.equal(s.amount, 19998);
  assert.equal(s.maxLoss, 1998, "600 × (33.33 − 30)");
  assert.equal(s.allowed, true);
});

test("sizeFollowOrder：仓位满 / 资金用完 / 买不起一手都要拦截并写清原因", () => {
  const full = sizeFollowOrder({ budget: B, entry: 10, stop: 9, target: 12, slotsLeft: 0, remainingCapital: 50000 });
  assert.equal(full.allowed, false);
  assert.equal(full.shares, 0);
  assert.match(full.blockReason!, /仓位已满/);

  const noCash = sizeFollowOrder({ budget: B, entry: 10, stop: 9, target: 12, slotsLeft: 3, remainingCapital: 0 });
  assert.equal(noCash.allowed, false);
  assert.match(noCash.blockReason!, /总资金已用完/);

  const tooPoor = sizeFollowOrder({
    budget: { totalCapital: 50000, perTrade: 1000, maxOpenPositions: 5 },
    entry: 20,
    stop: 18,
    target: 25,
    slotsLeft: 5,
    remainingCapital: 50000,
  });
  assert.equal(tooPoor.allowed, false);
  assert.match(tooPoor.blockReason!, /买不起 1 手/);
});

test("buildFollowPlan：预算模式下逐笔滚动扣减名额与资金，被拦的不计入合计", () => {
  const plan = buildFollowPlan({
    date: "2026-12-16",
    budget: { totalCapital: 30000, perTrade: 20000, maxOpenPositions: 5 },
    openPositions: 0,
    signals: [sig({ code: "A" }), sig({ code: "B" }), sig({ code: "C" })],
  });
  assert.equal(plan.mode, "budget");
  assert.equal(plan.orders[0]!.shares, 2000);
  assert.equal(plan.orders[0]!.amount, 20000);
  assert.equal(plan.orders[1]!.shares, 1000, "剩余资金 10000 → 1000 股");
  assert.equal(plan.orders[1]!.amount, 10000);
  assert.equal(plan.orders[2]!.allowed, false, "资金用完，第三只被拦");
  assert.match(plan.orders[2]!.blockReason!, /总资金已用完/);
  assert.equal(plan.executableCount, 2);
  assert.equal(plan.blockedCount, 1);
  assert.equal(plan.totalAmount, 30000);
  assert.equal(plan.totalMaxLoss, 3000, "2000×1 + 1000×1");
  assert.equal(plan.remainingCapital, 0);
  assert.ok(plan.rules.some((r) => r.includes("单笔上限")));
  assert.ok(plan.notes.some((n) => n.includes("被拦下")));
});

test("buildFollowPlan：名额约束——持仓已满时全部拦截", () => {
  const plan = buildFollowPlan({
    date: "2026-12-16",
    budget: { totalCapital: 100000, perTrade: 20000, maxOpenPositions: 2 },
    openPositions: 2,
    signals: [sig(), sig({ code: "600001" })],
  });
  assert.equal(plan.slotsLeft, 0);
  assert.equal(plan.executableCount, 0);
  assert.equal(plan.totalAmount, 0);
  assert.ok(plan.orders.every((o) => !o.allowed && /仓位已满/.test(o.blockReason ?? "")));
});

test("buildFollowPlan：未配置预算 = 样本工厂模式，明确说明不代表真实仓位", () => {
  const plan = buildFollowPlan({ date: "2026-12-16", budget: null, openPositions: 78, signals: [sig()] });
  assert.equal(plan.mode, "sample-factory");
  assert.equal(plan.slotsLeft, null);
  assert.equal(plan.remainingCapital, null);
  assert.equal(plan.orders[0]!.shares, 100, "按 1 手示意");
  assert.equal(plan.orders[0]!.weightOfTotalPct, null);
  assert.equal(plan.executableCount, 1);
  assert.ok(plan.notes.some((n) => n.includes("样本工厂模式")));
  assert.ok(plan.rules.some((r) => r.includes("1 手")));
});

test("buildFollowPlan：止损缺失时最大亏损为 null，不编 0", () => {
  const plan = buildFollowPlan({
    date: "2026-12-16",
    budget: B,
    openPositions: 0,
    signals: [sig({ stop: null, target: null })],
  });
  assert.equal(plan.orders[0]!.maxLoss, null);
  assert.equal(plan.orders[0]!.targetProfit, null);
  assert.equal(plan.orders[0]!.allowed, true);
});

test("formatFollowOrderLine：推送一行里带股数/金额/最大亏损/占比", () => {
  const line = formatFollowOrderLine({ shares: 600, amount: 19998, maxLoss: 1998, weightOfTotalPct: 20 });
  assert.match(line, /600 股/);
  assert.match(line, /¥19998/);
  assert.match(line, /最大亏损 ¥1998/);
  assert.match(line, /占资金 20\.0%/);
});

test("toFollowSignals：只留审核通过的中长线腿，按分数降序，竞价价优先、挂单价兜底，带跟单标记", () => {
  const raw = [
    { code: "002432", name: "九安医疗", strategy: "低估值", leg: "long" as const, holdDays: 8, buyPrice: 56.28, auctionPrice: 55.59, stop: 52.9, target: 63.03, score: 36, verdict: "ok", verdictReason: "窗口正常" },
    { code: "300750", name: "宁德时代", strategy: "热点·题材补涨", leg: "short" as const, auctionPrice: 204.2, stop: 191.21, target: 228.62, score: 99, verdict: "ok" },
    { code: "600000", name: "浦发银行", strategy: "低估值", leg: "long" as const, buyPrice: 10, auctionPrice: 10, stop: 9, target: 12, score: 10, verdict: "warn" },
    { code: "600001", name: "无竞价", strategy: "低估值", leg: "long" as const, buyPrice: 10, stop: 9, target: 11, score: 5, verdict: "ok" },
  ];
  const stats = { value: { n: 12, wins: 8, avgPct: 1.5 } };
  const signals = toFollowSignals(raw, stats);
  assert.equal(signals.length, 2, "短线腿与 warn 信号不进跟单方案");
  assert.equal(signals[0]!.code, "002432", "按 score 降序");
  assert.equal(signals[0]!.entry, 55.59, "竞价价优先");
  assert.equal(signals[0]!.orderPrice, 56.28);
  assert.match(signals[0]!.tag ?? "", /^重点跟/);
  assert.equal(signals[1]!.code, "600001");
  assert.equal(signals[1]!.entry, 10, "无竞价价退回挂单价");
});
