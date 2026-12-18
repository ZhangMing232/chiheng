/** 跟单方案输出不能在账本不可读时假定空仓并展示可跟数量。 */
import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";

const src = readFileSync("scripts/push-buys.ts", "utf8");
const budgetBlock = src.slice(src.indexOf("// 2026-12-16：配了预算时再附"));

test("预算方案的账本读取失败会明确阻断，不降级为空仓", () => {
  assert.doesNotMatch(budgetBlock, /readUserBook[\s\S]{0,300}\.catch\(\(\) => \(\{ days: \[\] \}\)\)/);
  assert.match(budgetBlock, /账本未知，持仓与预算占用无法核实；本次不显示可跟数量/);
  assert.match(budgetBlock, /if \(book\) \{[\s\S]*?buildCanonicalFollowPlanSnapshot\(/);
});

test("预算方案优先读取 executionDate 冻结快照，缺失时才现算", () => {
  assert.match(budgetBlock, /readFollowPlanSnapshot\(day, \{ root: DATA_ROOT \}\)/);
  assert.match(budgetBlock, /frozen\.kind === "missing"/);
  assert.match(budgetBlock, /frozen\.snapshot\.status === "frozen"/);
});

test("审核未就绪时不冻结 unavailable，且所有文件 IO 走 DATA_ROOT", () => {
  assert.match(budgetBlock, /shouldFreezeFollowPlan\(preview, false\)/);
  assert.doesNotMatch(src, /readFileSync\("data\//);
  assert.doesNotMatch(src, /join\("data"/);
  assert.match(src, /const dataPath = \(\.\.\.parts: string\[\]\) => join\(DATA_ROOT, \.\.\.parts\)/);
});
