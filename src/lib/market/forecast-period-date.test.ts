import assert from "node:assert/strict";
import test from "node:test";
import { isPeriodForExecution, previousTradingDay } from "./forecast-period-date.ts";

test("previous trading day skips weekends and known holidays, including year boundaries", () => {
  assert.equal(previousTradingDay("2026-12-21"), "2026-12-18");
  assert.equal(previousTradingDay("2026-02-24"), "2026-02-13");
  assert.equal(previousTradingDay("2027-01-04"), "2026-12-31");
});

test("invalid or non-trading execution dates have no valid period", () => {
  assert.equal(previousTradingDay("2026-02-30"), null);
  assert.equal(previousTradingDay("nonsense"), null);
  assert.equal(isPeriodForExecution({ date: "2026-12-18" }, "nonsense"), false);
  assert.equal(isPeriodForExecution({ date: "2026-12-18" }, "2026-12-19"), false);
});

test("period must be the prior exchange session and agree with any settled nextDate", () => {
  assert.equal(isPeriodForExecution({ date: "2026-12-18", nextDate: "2026-12-21" }, "2026-12-21"), true);
  assert.equal(isPeriodForExecution({ date: "2026-12-17" }, "2026-12-21"), false);
  assert.equal(isPeriodForExecution({ date: "2026-12-18", nextDate: "2026-12-22" }, "2026-12-21"), false);
});
