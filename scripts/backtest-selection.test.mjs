import assert from "node:assert/strict";
import { test } from "node:test";
import {
  collectCompleteBacktestUniverse,
  excludeActiveBacktestSecurities,
  parseBacktestUniverse,
  selectBacktestPicks,
  selectBacktestStrategies,
  selectBacktestUniverseSample,
} from "./backtest-selection.mjs";

const strategies = {
  trend: { label: "趋势回踩" },
  deepValley: { label: "深谷" },
  rebound: { label: "中期反转" },
};

test("BT_ONLY returns exactly the requested registered strategies in request order", () => {
  assert.deepEqual(selectBacktestStrategies(strategies, "deepValley, trend"), {
    deepValley: strategies.deepValley,
    trend: strategies.trend,
  });
});

test("BT_ONLY empty keeps the default strategy registry", () => {
  assert.equal(selectBacktestStrategies(strategies, ""), strategies);
});

test("BT_ONLY unknown or disabled strategy fails before a misleading run", () => {
  assert.throws(() => selectBacktestStrategies(strategies, "deepValley,mlTop"), /mlTop/);
});

test("capacity is reserved by rank before next-session fills; no backfill after a miss", () => {
  const ranked = [
    { id: "first", sig: { score: 2 }, nextSessionTriggered: false },
    { id: "second", sig: { score: 1 }, nextSessionTriggered: true },
  ];
  const selected = selectBacktestPicks(ranked, 1);
  assert.deepEqual(selected.map((pick) => pick.id), ["first"]);
  assert.deepEqual(selected.filter((pick) => pick.nextSessionTriggered), []);
});

test("equal-score picks use a stable security-code order", () => {
  const picks = [
    { id: "sz000002", sig: { score: 0 } },
    { id: "sh600000", sig: { score: 0 } },
    { id: "sz000001", sig: { score: 0 } },
  ];
  assert.deepEqual(selectBacktestPicks(picks, 2).map((pick) => pick.id), ["sh600000", "sz000001"]);
});

test("frozen universe validation preserves provenance and rejects duplicates or unsupported ids", () => {
  assert.deepEqual(parseBacktestUniverse({ ids: ["sh600000", "sz000001"], source: "snapshot", asOfDate: "2026-12-18" }), {
    ids: ["sh600000", "sz000001"], source: "snapshot", asOfDate: "2026-12-18",
  });
  assert.throws(() => parseBacktestUniverse({ ids: ["sh600000", "sh600000"] }), /duplicate/);
  assert.throws(() => parseBacktestUniverse({ ids: ["bj430017"] }), /unsupported/);
});

test("universe pagination stops on a short final page and filters unsupported markets", async () => {
  const calls = [];
  const result = await collectCompleteBacktestUniverse(async (page) => {
    calls.push(page);
    return page === 1
      ? [...Array.from({ length: 99 }, (_, i) => ({ symbol: `sh${String(i).padStart(6, "0")}` })), { symbol: "bj430017" }]
      : [{ symbol: "sz000001" }];
  }, { pageSize: 100, maxPages: 3 });
  assert.deepEqual(calls, [1, 2]);
  assert.equal(result.ids.length, 100);
  assert.deepEqual(result.pageSummary, [{ page: 1, rows: 100 }, { page: 2, rows: 1 }]);
});

test("a full page boundary requires an empty or short follow-up page to prove completion", async () => {
  const result = await collectCompleteBacktestUniverse(async (page) =>
    page === 1 ? [{ symbol: "sh600000" }, { symbol: "sz000001" }] : [],
  { pageSize: 2, maxPages: 2 });
  assert.deepEqual(result.ids, ["sh600000", "sz000001"]);
  assert.deepEqual(result.pageSummary, [{ page: 1, rows: 2 }, { page: 2, rows: 0 }]);
});

test("pagination fails closed when every page at the safety limit is full", async () => {
  await assert.rejects(
    collectCompleteBacktestUniverse(async () => [{ symbol: "sh600000" }], { pageSize: 1, maxPages: 2 }),
    /safety limit.*potentially truncated/,
  );
});

test("pagination rejects duplicate ids instead of silently accepting a broken page sequence", async () => {
  await assert.rejects(
    collectCompleteBacktestUniverse(async (page) => page === 1
      ? [{ symbol: "sh600000" }, { symbol: "sh600000" }]
      : [], { pageSize: 2, maxPages: 2 }),
    /duplicate/,
  );
});

test("large samples are evenly spread across the full universe instead of taking its first half", () => {
  const ids = Array.from({ length: 5222 }, (_, index) => `id-${index}`);
  const sample = selectBacktestUniverseSample(ids, 2646);
  assert.equal(sample.length, 2646);
  assert.equal(new Set(sample).size, sample.length);
  assert.equal(sample[0], ids[0]);
  assert.ok(sample.at(-1).startsWith("id-52"), `last sample should reach the end of the universe, got ${sample.at(-1)}`);
});

test("offset batches remain disjoint, and oversized sample batches reject misleading offsets", () => {
  const ids = Array.from({ length: 12 }, (_, index) => `id-${index}`);
  const first = selectBacktestUniverseSample(ids, 4, 0);
  const second = selectBacktestUniverseSample(ids, 4, 1);
  assert.equal(first.length, 4);
  assert.equal(second.length, 4);
  assert.equal(first.some((id) => second.includes(id)), false);
  assert.throws(() => selectBacktestUniverseSample(ids, 7, 1), /non-overlapping batch/);
});

test("an open paper position excludes a second overlapping lot in the same security", () => {
  const picks = [{ id: "sh600000", sig: { score: 2 } }, { id: "sz000001", sig: { score: 1 } }];
  assert.deepEqual(excludeActiveBacktestSecurities(picks, new Set(["sh600000"])).map((pick) => pick.id), ["sz000001"]);
});
