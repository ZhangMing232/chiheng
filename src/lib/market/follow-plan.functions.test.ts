import assert from "node:assert/strict";
import { test } from "node:test";
import { readFileSync } from "node:fs";

const source = readFileSync("src/lib/market/follow-plan.functions.ts", "utf8");

test("getFollowPlan reads the frozen owner snapshot before building a live preview", () => {
  assert.match(source, /readFollowPlanSnapshot\(executionDate, \{ root: dataRoot \}\)/);
  assert.match(source, /if \(frozen\.kind !== "missing"\)[\s\S]*?return \{ plan: null/);
  assert.match(source, /buildCanonicalFollowPlanSnapshot\(/);
  assert.doesNotMatch(source, /toFollowSignals\(/, "the API must use the same selection and risk filters as the push path");
});
