import assert from "node:assert/strict";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, test } from "node:test";
import type { FollowPlan } from "./follow-plan.ts";
import {
  buildCanonicalFollowPlanSnapshot,
  createFollowPlanSnapshot,
  followPlanSnapshotPath,
  freezeFollowPlanOnce,
  readFollowPlanSnapshot,
  shouldFreezeFollowPlan,
} from "./follow-plan-snapshot.ts";

const roots: string[] = [];
afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

async function tempRoot(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), "chiheng-follow-plan-snapshot-"));
  roots.push(root);
  return root;
}

function plan(overrides: Partial<FollowPlan> = {}): FollowPlan {
  return {
    date: "2026-12-17",
    mode: "budget",
    budget: { totalCapital: 100_000, perTrade: 10_000, maxOpenPositions: 10 },
    openPositions: 0,
    slotsLeft: 10,
    usedCapital: 0,
    remainingCapital: 100_000,
    orders: [],
    executableCount: 0,
    blockedCount: 0,
    totalAmount: 0,
    totalMaxLoss: 0,
    rules: [],
    notes: [],
    ...overrides,
  };
}

function makeSnapshot(overrides: Partial<Parameters<typeof createFollowPlanSnapshot>[0]> = {}) {
  return createFollowPlanSnapshot({
    executionDate: "2026-12-17",
    selectionDate: "2026-12-16",
    frozenAt: "2026-12-17T01:30:00.000Z",
    frozenBy: "test",
    plan: plan(),
    why: null,
    source: { reviewedDate: "2026-12-17", reviewedSignalCount: 0, budgetConfigured: true },
    ...overrides,
  });
}

test("snapshot uses execution day as the key and keeps review/selection dates distinct", () => {
  const value = makeSnapshot();
  assert.equal(followPlanSnapshotPath("2026-12-17", "/tmp/data"), "/tmp/data/plans/follow-plan-2026-12-17.json");
  assert.equal(value.executionDate, "2026-12-17");
  assert.equal(value.signalDate, "2026-12-17");
  assert.equal(value.selectionDate, "2026-12-16");
  assert.equal(value.lateFreeze, false); // exactly 09:30 Shanghai is not late
  assert.throws(() => followPlanSnapshotPath("2026-02-31"));
});

test("snapshot marks late freezes and sample-factory plans as non-executable", () => {
  const value = makeSnapshot({
    frozenAt: "2026-12-17T01:30:01.000Z",
    plan: plan({ mode: "sample-factory", budget: null }),
    source: { reviewedDate: "2026-12-17", reviewedSignalCount: 0, budgetConfigured: false },
  });
  assert.equal(value.lateFreeze, true);
  assert.equal(value.executable, false);
});

test("an unavailable snapshot is only frozen when explicitly allowed", () => {
  const unavailable = makeSnapshot({ plan: null, why: "reviewed missing", source: { reviewedDate: null, reviewedSignalCount: null, budgetConfigured: false } });
  const frozen = makeSnapshot();
  assert.equal(shouldFreezeFollowPlan(unavailable, false), false);
  assert.equal(shouldFreezeFollowPlan(unavailable, true), true);
  assert.equal(shouldFreezeFollowPlan(frozen, false), true);
});

test("unavailable snapshot needs a reason and preserves missing dates", () => {
  const value = makeSnapshot({
    selectionDate: null,
    plan: null,
    why: "reviewed missing",
    source: { reviewedDate: null, reviewedSignalCount: null, budgetConfigured: false },
  });
  assert.equal(value.status, "unavailable");
  assert.equal(value.plan, null);
  assert.equal(value.signalDate, null);
  assert.equal(value.selectionDate, null);
  assert.equal(value.executable, false);
  assert.throws(() => makeSnapshot({ plan: null, why: null }));
});

test("canonical builder filters rejected, short, held, and invalid-price signals", () => {
  const value = buildCanonicalFollowPlanSnapshot({
    executionDate: "2026-12-17",
    frozenAt: "2026-12-17T01:26:00.000Z",
    frozenBy: "test",
    budget: { totalCapital: 50_000, perTrade: 2_000, maxOpenPositions: 5 },
    bookDays: [{ date: "2026-12-17", trades: [{ code: "600001", exit: null }] }],
    heldCodes: new Set(["600002"]),
    reviewed: {
      date: "2026-12-17",
      selectionDate: "2026-12-16",
      signals: [
        { id: "sh600000", code: "600000", name: "浦发银行", strategy: "低估值", leg: "long", verdict: "ok", buyPrice: 10, auctionPrice: 10.1, stop: 9, target: 11, holdDays: 8, score: 9 },
        { id: "sh600002", code: "600002", name: "万科A", strategy: "低估值", leg: "long", verdict: "ok", buyPrice: 10, auctionPrice: 10, stop: 9, target: 11, holdDays: 8, score: 8 },
        { id: "sh600003", code: "600003", name: "短线观察", strategy: "热点·题材补涨", verdict: "ok", buyPrice: 10, auctionPrice: 10, stop: 9, target: 11, holdDays: 5, score: 7 },
        { id: "sh600004", code: "600004", name: "未通过", strategy: "低估值", leg: "long", verdict: "warn", buyPrice: 10, auctionPrice: 10, stop: 9, target: 11, holdDays: 8, score: 6 },
        { id: "sh600005", code: "600005", name: "涨停外", strategy: "低估值", leg: "long", verdict: "ok", buyPrice: 10, auctionPrice: 12, stop: 9, target: 13, holdDays: 8, score: 5 },
      ],
    },
  });
  assert.equal(value.status, "frozen");
  assert.equal(value.executionDate, "2026-12-17");
  assert.equal(value.signalDate, "2026-12-17");
  assert.equal(value.selectionDate, "2026-12-16");
  assert.equal(value.source.reviewedSignalCount, 5);
  assert.equal(value.plan?.openPositions, 1);
  assert.equal(value.plan?.orders.length, 1);
  assert.equal(value.plan?.orders[0]?.code, "600000");
  assert.equal(value.plan?.orders[0]?.entry, 10.1);
  assert.equal(value.plan?.orders[0]?.orderPrice, 10);
  assert.equal(value.plan?.orders[0]?.allowed, true);
  assert.equal(value.executable, true);
});

test("stale, missing, and malformed reviewed inputs create unavailable snapshots", () => {
  const common = {
    executionDate: "2026-12-17",
    frozenAt: "2026-12-17T01:26:00.000Z",
    frozenBy: "test",
    budget: null,
    bookDays: [],
  } as const;
  const stale = buildCanonicalFollowPlanSnapshot({ ...common, reviewed: { date: "2026-12-16", signals: [] } });
  assert.equal(stale.status, "unavailable");
  assert.match(stale.why ?? "", /过期/);
  const missing = buildCanonicalFollowPlanSnapshot({ ...common, reviewed: null });
  assert.equal(missing.status, "unavailable");
  assert.equal(missing.source.reviewedDate, null);
  const malformed = buildCanonicalFollowPlanSnapshot({ ...common, reviewed: { date: "2026-12-17", signals: [null] } });
  assert.equal(malformed.status, "unavailable");
  assert.match(malformed.why ?? "", /格式无效/);
});

test("snapshot reads distinguish missing from corrupt and reject a mismatched key", async () => {
  const root = await tempRoot();
  assert.deepEqual(await readFollowPlanSnapshot("2026-12-17", { root }), { ok: false, kind: "missing" });
  const path = followPlanSnapshotPath("2026-12-17", root);
  await mkdir(join(root, "plans"), { recursive: true });
  await writeFile(path, "not json", "utf8");
  const corrupt = await readFollowPlanSnapshot("2026-12-17", { root });
  assert.equal(corrupt.ok, false);
  if (!corrupt.ok) assert.equal(corrupt.kind, "corrupt");
  await writeFile(path, JSON.stringify(makeSnapshot({
    executionDate: "2026-12-16",
    frozenAt: "2026-12-16T01:30:00.000Z",
    plan: plan({ date: "2026-12-16" }),
    source: { reviewedDate: "2026-12-16", reviewedSignalCount: 0, budgetConfigured: true },
  })), "utf8");
  const wrongDate = await readFollowPlanSnapshot("2026-12-17", { root });
  assert.equal(wrongDate.ok, false);
  if (!wrongDate.ok) assert.equal(wrongDate.kind, "corrupt");
});

test("freeze is atomic and first writer wins a concurrent duplicate", async () => {
  const root = await tempRoot();
  const first = makeSnapshot({ frozenBy: "record-journal" });
  const second = makeSnapshot({ frozenBy: "push-buys", plan: plan({ mode: "sample-factory", budget: null }) });
  const [a, b] = await Promise.all([
    freezeFollowPlanOnce(first, { root }),
    freezeFollowPlanOnce(second, { root }),
  ]);
  assert.equal(Number(a.created) + Number(b.created), 1);
  const stored = await readFollowPlanSnapshot("2026-12-17", { root });
  assert.equal(stored.ok, true);
  if (!stored.ok) return;
  const winner = a.created ? first : second;
  assert.equal(stored.snapshot.frozenBy, winner.frozenBy);
});

test("corrupt existing snapshot is not overwritten", async () => {
  const root = await tempRoot();
  const path = followPlanSnapshotPath("2026-12-17", root);
  await mkdir(join(root, "plans"), { recursive: true });
  await writeFile(path, "keep this corrupt file", "utf8");
  const result = await freezeFollowPlanOnce(makeSnapshot(), { root });
  assert.equal(result.created, false);
  if (!result.created) {
    assert.equal(result.existing.ok, false);
    if (!result.existing.ok) assert.equal(result.existing.kind, "corrupt");
  }
  assert.equal(await readFile(path, "utf8"), "keep this corrupt file");
});
