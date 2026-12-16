import test from "node:test";
import assert from "node:assert/strict";
import { runningStrategyIds } from "./running-strategy-ids.ts";

test("runningStrategyIds：只返回最近五个账本交易日实际出现的策略", () => {
  const days = Array.from({ length: 6 }, (_, i) => ({
    date: `2026-12-${String(i + 1).padStart(2, "0")}`,
    trades: [{ style: i === 0 ? "rebound" : "value", variant: i === 5 ? "value-stop10" : null }],
  }));
  assert.deepEqual([...runningStrategyIds(days)].sort(), ["value", "value-stop10"]);
});

test("runningStrategyIds：假状态随账本开仓自动进出，不受 challengers 配置影响", () => {
  const prior = [{ date: "2026-12-10", trades: [{ style: "trend" }] }];
  const flipped = [...prior, { date: "2026-12-11", trades: [{ style: "value" }] }];
  assert.deepEqual([...runningStrategyIds(prior)], ["trend"]);
  assert.deepEqual([...runningStrategyIds(flipped)].sort(), ["trend", "value"]);
  assert.deepEqual([...runningStrategyIds([{ date: "2026-12-11", trades: [{ style: "value" }] }])], ["value"]);
});
