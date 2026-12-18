import assert from "node:assert/strict";
import { test } from "node:test";
import { strategyIdOf, strategyNameOf, buildStrategyBoard } from "./hub.ts";

test("纸面策略用自己的 id、名称、统计行和通道，不落到母策略名下", () => {
  const trade = {
    strategyId: "genome_quality_v2",
    strategyName: "质量因子 v2",
    style: "value",
    variant: null,
  };
  assert.equal(strategyIdOf(trade), "genome_quality_v2");
  assert.equal(strategyNameOf(trade), "质量因子 v2");
  const rows = buildStrategyBoard(
    [{ date: "2026-12-17", trades: [{ ...trade, entry: 10, exit: 11 }] }],
    [],
    (entry, exit) => (exit == null ? null : (exit - entry) / entry),
  );
  assert.equal(rows.length, 1);
  assert.equal(rows[0]!.id, "genome_quality_v2");
  assert.equal(rows[0]!.name, "质量因子 v2");
  assert.equal(rows[0]!.channel, "纸面实验");
  assert.equal(rows[0]!.origin, "策略版本");
});
