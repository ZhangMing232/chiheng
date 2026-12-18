import assert from "node:assert/strict";
import { test } from "node:test";
import type { FollowPlan, FollowPlanOrder } from "./follow-plan.ts";
import { reconcileFollowPlan, type ReconcileBookDay, type ReconcileBookTrade } from "./follow-plan-reconcile.ts";

const EXECUTION_DATE = "2026-12-17";

function order(code: string, overrides: Partial<FollowPlanOrder> = {}): FollowPlanOrder {
  return {
    code,
    name: `股票${code}`,
    strategy: "低估值",
    leg: "long",
    entry: 10,
    orderPrice: 9.9,
    stop: 9,
    target: 12,
    holdDays: 5,
    trigger: "审核通过",
    tag: "样本少·观察",
    shares: 100,
    amount: 1_000,
    maxLoss: 100,
    targetProfit: 200,
    allowed: true,
    blockReason: null,
    weightOfTotalPct: 1,
    ...overrides,
  };
}

function plan(orders: FollowPlanOrder[], mode: FollowPlan["mode"] = "budget"): FollowPlan {
  return {
    date: EXECUTION_DATE,
    mode,
    budget: null,
    openPositions: 0,
    slotsLeft: 10,
    usedCapital: 0,
    remainingCapital: 100_000,
    orders,
    executableCount: orders.filter((item) => item.allowed).length,
    blockedCount: orders.filter((item) => !item.allowed).length,
    totalAmount: orders.filter((item) => item.allowed).reduce((sum, item) => sum + item.amount, 0),
    totalMaxLoss: orders.filter((item) => item.allowed).reduce((sum, item) => sum + (item.maxLoss ?? 0), 0),
    rules: [],
    notes: [],
  };
}

function trade(overrides: Partial<ReconcileBookTrade> = {}): ReconcileBookTrade {
  return {
    id: "trade-1",
    code: "600000",
    name: "浦发银行",
    entry: 10,
    exit: null,
    exitDate: null,
    exitReason: null,
    exitKind: null,
    style: "value",
    variant: null,
    hold: 5,
    ...overrides,
  };
}

function input(overrides: Partial<Parameters<typeof reconcileFollowPlan>[0]> = {}) {
  return {
    executionDate: EXECUTION_DATE,
    reviewedDate: EXECUTION_DATE,
    selectionDate: "2026-12-16",
    reconciledAt: "2026-12-17T08:00:00.000Z",
    planFrozenAt: "2026-12-17T01:26:00.000Z",
    planStatus: "frozen" as const,
    plan: plan([order("600000")]),
    bookDays: [{ date: EXECUTION_DATE, trades: [trade()] }] as ReconcileBookDay[],
    ...overrides,
  };
}

test("same code and entry price are matched without inventing actual shares or amount", () => {
  const result = reconcileFollowPlan(input());
  assert.equal(result.rows.length, 1);
  assert.equal(result.executionDate, EXECUTION_DATE);
  assert.equal(result.reviewedDate, EXECUTION_DATE);
  assert.equal(result.selectionDate, "2026-12-16");
  assert.equal(result.rows[0].code, "600000");
  assert.equal(result.rows[0].status, "matched");
  assert.equal(result.rows[0].entryDiff, 0);
  assert.equal(result.rows[0].entryDiffPct, 0);
  assert.match(result.rows[0].exitVsPlan ?? "", /账本仍未结算/);
  assert.match(result.rows[0].exitVsPlan ?? "", /计划止损 9，计划目标 12，计划持有 5 个交易日/);
  assert.equal(result.rows[0].sharesDiff, null);
  assert.equal(result.rows[0].amountDiff, null);
  assert.equal(result.rows[0].maxLossDiff, null);
  assert.equal(result.summary.totalActualAmount, null);
  assert.equal(result.summary.matched, 1);
});

test("price deviation is flagged but still counted as a match", () => {
  const result = reconcileFollowPlan(input({ bookDays: [{ date: EXECUTION_DATE, trades: [trade({ entry: 10.2 })] }] }));
  assert.equal(result.rows[0].status, "matchedWithDeviation");
  assert.equal(result.rows[0].entryDiff, 0.2);
  assert.equal(result.rows[0].entryDiffPct, 2);
  assert.equal(result.summary.matched, 1);
  assert.equal(result.summary.entryDeviationCount, 1);
  assert.ok(result.rows[0].notes.includes("entryPriceDeviation"));
});

test("allowed, blocked, unplanned, and missing fills have separate states", () => {
  const blocked = order("000003", { allowed: false, blockReason: "仓位已满", shares: 0, amount: 0, maxLoss: null, targetProfit: null });
  const result = reconcileFollowPlan(input({
    plan: plan([order("600000"), order("000002"), blocked, order("000004", { allowed: false, blockReason: "缺止损", shares: 0, amount: 0, maxLoss: null, targetProfit: null })]),
    bookDays: [{
      date: EXECUTION_DATE,
      trades: [trade(), trade({ id: "trade-2", code: "000003" }), trade({ id: "trade-3", code: "000005" })],
    }],
  }));
  const byCode = new Map(result.rows.map((row) => [row.code, row.status]));
  assert.equal(byCode.get("600000"), "matched");
  assert.equal(byCode.get("000002"), "planOnly");
  assert.equal(byCode.get("000003"), "blockedButBought");
  assert.equal(byCode.get("000004"), "blocked");
  assert.equal(byCode.get("000005"), "bookOnly");
  assert.equal(result.summary.planOnly, 1);
  assert.equal(result.summary.bookOnly, 1);
  assert.equal(result.summary.blockedButBought, 1);
});

test("paper and foresight trades are excluded; duplicate real trades count once", () => {
  const first = trade({ id: "first", entry: 10.1 });
  const result = reconcileFollowPlan(input({
    bookDays: [{
      date: EXECUTION_DATE,
      trades: [
        trade({ id: "paper", strategyId: "genome-1" }),
        trade({ id: "forecast", variant: "foresight" }),
        first,
        trade({ id: "duplicate", entry: 10.3 }),
      ],
    }],
  }));
  assert.equal(result.summary.excludedPaperOrForesight, 2);
  assert.equal(result.summary.matched, 1);
  assert.equal(result.rows.length, 1);
  assert.equal(result.rows[0].actual?.tradeId, "first");
  assert.ok(result.rows[0].notes.includes("duplicateBookTrades:2"));
});

test("invalid entry is recorded as unknown and dates outside execution day are ignored", () => {
  const otherDay: ReconcileBookDay = { date: "2026-12-16", trades: [trade({ id: "old" })] };
  const result = reconcileFollowPlan(input({
    bookDays: [otherDay, { date: EXECUTION_DATE, trades: [trade({ entry: 0 })] }],
  }));
  assert.equal(result.rows[0].status, "matched");
  assert.equal(result.rows[0].entryDiff, null);
  assert.equal(result.rows[0].entryDiffPct, null);
  assert.ok(result.rows[0].notes.some((note) => note.startsWith("invalidTrade:")));
});

test("sample-factory orders are illustrative, not expected fills", () => {
  const noFill = reconcileFollowPlan(input({
    plan: plan([order("600000")], "sample-factory"),
    bookDays: [{ date: EXECUTION_DATE, trades: [] }],
  }));
  assert.equal(noFill.planExecutable, false);
  assert.equal(noFill.rows[0].status, "nonExecutablePlan");
  assert.equal(noFill.summary.planOnly, 0);
  assert.equal(noFill.summary.matched, 0);

  const withFill = reconcileFollowPlan(input({
    plan: plan([order("600000")], "sample-factory"),
    bookDays: [{ date: EXECUTION_DATE, trades: [trade()] }],
  }));
  assert.equal(withFill.rows[0].status, "nonExecutableButBought");
  assert.equal(withFill.summary.nonExecutableButBought, 1);
  assert.equal(withFill.summary.matched, 0);
});

test("settlement note records actual exit reason against plan terms without judging compliance", () => {
  const result = reconcileFollowPlan(input({
    bookDays: [{ date: EXECUTION_DATE, trades: [trade({ exit: 11.5, exitDate: EXECUTION_DATE, exitReason: "target" })] }],
  }));
  assert.match(result.rows[0].exitVsPlan ?? "", /实际退出 11\.5（账本原因 target）/);
  assert.match(result.rows[0].exitVsPlan ?? "", /计划目标 12/);
  assert.match(result.rows[0].exitVsPlan ?? "", /仅记录，不判定/);
});

test("multiple plan orders for one code are marked ambiguous, never matched by choosing one", () => {
  const result = reconcileFollowPlan(input({
    plan: plan([order("600000"), order("sh600000", { entry: 11, strategy: "其他策略" })]),
    bookDays: [{ date: EXECUTION_DATE, trades: [trade()] }],
  }));
  assert.equal(result.rows.length, 1);
  assert.equal(result.rows[0].status, "ambiguousPlan");
  assert.equal(result.rows[0].entryDiff, null);
  assert.equal(result.summary.ambiguousPlan, 1);
  assert.equal(result.summary.matched, 0);
});

test("missing plan or unreadable ledger stays unknown instead of returning false zero counts", () => {
  const noPlan = reconcileFollowPlan(input({
    planStatus: "missing",
    plan: null,
    missing: ["快照不存在"],
  }));
  assert.deepEqual(noPlan.rows, []);
  assert.equal(noPlan.summary.plannedTotal, null);
  assert.equal(noPlan.summary.matched, null);
  assert.ok(noPlan.missing.includes("快照不存在"));

  const noBook = reconcileFollowPlan(input({ bookDays: null, missing: ["账本读不到"] }));
  assert.deepEqual(noBook.rows, []);
  assert.equal(noBook.summary.plannedTotal, 1);
  assert.equal(noBook.summary.matched, null);
  assert.equal(noBook.summary.planOnly, null);
  assert.ok(noBook.missing.includes("账本读不到"));
});
