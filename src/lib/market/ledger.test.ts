import assert from "node:assert/strict";
import { test } from "node:test";
import { buildCombos, buildLedgerRows, comboIdOf } from "./ledger.ts";

test("纸面策略在全量台账按自己的版本 id 和名称归类", () => {
  const trade = {
    id: "sh600000",
    code: "600000",
    name: "浦发银行",
    entry: 10,
    exit: 11,
    exitDate: "2026-12-17",
    style: undefined,
    variant: null,
    deepScan: false,
    strategyId: "genome_quality_v2",
    strategyName: "质量因子 v2",
    hold: 8,
  };
  assert.equal(comboIdOf(trade), "genome_quality_v2");
  const rows = buildLedgerRows(
    [{ date: "2026-12-17", savedAt: 0, signalTime: "09:30", indexEntry: null, indexExit: null, trades: [trade] }],
    new Map(),
  );
  assert.equal(rows[0]!.channel, "纸面实验");
  assert.equal(rows[0]!.combo, "genome_quality_v2");
  assert.equal(rows[0]!.strategyId, "genome_quality_v2");
  assert.equal(buildCombos(rows)[0]!.label, "质量因子 v2");
});
