import test from "node:test";
import assert from "node:assert/strict";
import { dailyCandidateStyleIds } from "./daily-candidate-selection.ts";
import { runningStrategyIds } from "./running-strategy-ids.ts";

test("候选只由近五个交易日实开仓的原版策略生成，停跑后自动退出", () => {
  const variants = [{ id: "value-stop10", style: "value", status: "running" }];
  const supported = ["value", "rebound", "trend"];
  const oldBook = [
    { date: "2026-12-01", trades: [{ style: "rebound" }] },
    { date: "2026-12-02", trades: [{ style: "value" }] },
  ];
  assert.deepEqual(dailyCandidateStyleIds(runningStrategyIds(oldBook), variants, supported), ["rebound", "value"]);

  const flippedBook = [
    ...oldBook,
    ...["2026-12-03", "2026-12-04", "2026-12-05", "2026-12-06", "2026-12-07"].map((date) => ({
      date,
      trades: [{ style: "value", variant: "value-stop10" }],
    })),
  ];
  assert.deepEqual(dailyCandidateStyleIds(runningStrategyIds(flippedBook), variants, supported), []);
});

test("候选状态随假账本翻转自动进出，挑战者 status 不会单独生成候选", () => {
  const variants = [{ id: "value-stop10", style: "value", status: "running" }];
  const supported = ["value", "rebound", "trend"];
  const before = [{ date: "2026-12-10", trades: [{ style: "rebound" }] }];
  const after = [{ date: "2026-12-11", trades: [{ style: "trend" }] }];
  assert.deepEqual(dailyCandidateStyleIds(runningStrategyIds(before), variants, supported), ["rebound"]);
  assert.deepEqual(dailyCandidateStyleIds(runningStrategyIds(after), variants, supported), ["trend"]);
});
