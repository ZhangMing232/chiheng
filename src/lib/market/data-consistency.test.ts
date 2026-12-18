/**
 * 任务书 005：P1 数据一致性六项的口径测试。
 * 同一事实只有一个权威出处；补数据可审计、幂等。
 */
import test from "node:test";
import assert from "node:assert/strict";
import { planBackfill, applyBackfill, type BackfillDay } from "./book-backfill.ts";
import { gateReasonOf, gateVerdictDrift, syncGateReasons } from "./verdict-gate-sync.ts";
import { channelOf, CHANNEL_ORDER } from "./trade-channel.ts";

// ① 账本回填
const days: BackfillDay[] = [{
  date: "2026-11-01",
  trades: [
    { id: "a", entry: 10, exit: 9, exitDate: "2026-11-05", exitReason: "stop" }, // exitKind 缺 → legacy
    { id: "b", entry: 10, exit: 9, exitDate: "2026-11-05", exitReason: "stop", exitKind: "daily" }, // 已有不动
    { id: "c", entry: 10, exit: null, variant: "value-stop10" }, // 持仓，无 exit 不补 exitKind
    { id: "d", entry: 10, exit: 11, exitDate: "2026-11-06", exitReason: "target", exitKind: "daily", variant: "rebound-hold12" }, // before-since 疑点（exitKind 已有）
  ],
}];
const challengers = [
  { id: "rebound-hold12", since: "2026-11-17" },
  { id: "value-stop10", since: "2026-10-28" },
];

test("005-① 账本回填：exitKind 缺失补 legacy，不猜日内/日线", () => {
  const plan = planBackfill(days, challengers);
  assert.equal(plan.stats.exitKindBackfill, 1, "只有 a 需要补");
  const a = plan.changes.find((c) => c.id === "a")!;
  assert.equal(a.patch.exitKind, "legacy");
  assert.equal(a.patch.backfilled, true);
  assert.ok(a.rules[0].includes("legacy"));
});

test("005-① 疑点只标 provenance 不改归属；早于 since 的变体不硬改", () => {
  const plan = planBackfill(days, challengers);
  const d = plan.changes.find((c) => c.id === "d")!;
  assert.equal(d.patch.provenance, "before-since");
  assert.equal(d.patch.variant, undefined, "绝不改 variant 归属");
  assert.equal(plan.stats.provenanceFlag, 1);
});

test("005-① 幂等 + 不改交易数字", () => {
  const plan = planBackfill(days, challengers);
  const next = applyBackfill(days, plan);
  assert.equal(planBackfill(next, challengers).changes.length, 0, "重跑无需改");
  assert.equal(next[0].trades[0].entry, 10, "entry 未动");
  assert.equal(next[0].trades[0].exit, 9, "exit 未动");
  assert.equal(next[0].trades[0].exitDate, "2026-11-05", "日期未动");
});

// ② gates/verdicts
const verdicts = { breakout: { clusterT: -2.257, n: 619, days: 200 } };

test("005-② gate reason 由 verdict 数字派生，单一出处", () => {
  const reason = gateReasonOf("breakout", verdicts.breakout, -2);
  assert.match(reason, /-2\.26/);
  assert.match(reason, /619 笔 \/ 200 天/);
});

test("005-② 检测 drift 并同步到权威值", () => {
  const gates = { breakout: { state: "disabled", reason: "t=-2.35（691 笔 / 212 天）" } };
  const drift = gateVerdictDrift(gates, verdicts, -2);
  assert.equal(drift.length, 1);
  const synced = syncGateReasons(gates, verdicts, -2);
  assert.deepEqual(synced.changed, ["breakout"]);
  assert.equal(synced.gates.breakout.reason, gateReasonOf("breakout", verdicts.breakout, -2));
  assert.equal(synced.gates.breakout.state, "disabled", "state 不变");
});

test("005-② 同数时无 drift（钉住'永远同数'）", () => {
  const gates = { breakout: { state: "disabled", reason: gateReasonOf("breakout", verdicts.breakout, -2) } };
  assert.equal(gateVerdictDrift(gates, verdicts, -2).length, 0);
});

// ④ deepScan 分类唯一权威
test("005-④ channelOf 是唯一分类：纸面实验 / foresight / deepScan / variant / 原版", () => {
  assert.equal(channelOf({ strategyId: "genome_v2", variant: null }), "纸面实验");
  assert.equal(channelOf({ variant: "foresight" }), "前瞻");
  assert.equal(channelOf({ variant: "value-stop10", deepScan: true }), "深扫", "deepScan 优先于 variant");
  assert.equal(channelOf({ variant: "value-stop10" }), "挑战者");
  assert.equal(channelOf({}), "现役");
  assert.deepEqual(CHANNEL_ORDER, ["现役", "挑战者", "深扫", "前瞻", "纸面实验"]);
});
