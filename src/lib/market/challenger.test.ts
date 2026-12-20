/**
 * 这个文件是干什么的：
 * 守住挑战者判决逻辑：Welch t 的方向和量级、转正/淘汰/inconclusive 的每条转换。
 *
 * 你需要知道的：
 * 标准预先登记在 challenger.ts 的 CHALLENGER_RULE，测试锁死的是
 * 「登记的标准真的被正确执行」。改标准要连测试一起改，这是故意的。
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { bucketReturns, CHALLENGER_BENCHMARK_KEY, CHALLENGER_RULE, formatVerdictProgress, isTradingChallenger, judgeChallenger, verdictProgressOf, welchT, retireDeadFamilyChallengers } from "@/lib/market/challenger";

/** 交替骨架：均值≈mean、样本标准差≈sd 的 n 笔收益。 */
function makeRets(n: number, mean: number, sd: number): number[] {
  return Array.from({ length: n }, (_, i) => (i % 2 === 0 ? mean + sd : mean - sd));
}

test("welchT：a 明显好于 b → 正大数；反过来 → 负；样本不足 → null", () => {
  const good = welchT(makeRets(30, 0.02, 0.004), makeRets(30, 0, 0.004));
  assert.ok(good != null && good > 5, `期望 t >> 0，实际 ${good}`);
  const bad = welchT(makeRets(30, 0, 0.004), makeRets(30, 0.02, 0.004));
  assert.ok(bad != null && bad < -5, `期望 t << 0，实际 ${bad}`);
  assert.equal(welchT([0.01], [0.02, 0.03]), null);
});

test("任一方样本不足 → 不判决", () => {
  const d = judgeChallenger(makeRets(30, 0, 0.01), makeRets(12, 0.05, 0.001));
  assert.equal(d.action, "none");
});

test("挑战者显著更好 → 转正（t≥1.5 且均值更高）", () => {
  const d = judgeChallenger(makeRets(40, 0, 0.01), makeRets(35, 0.015, 0.004));
  assert.equal(d.action, "promote");
});

test("均值更高但不够显著 → 不转正", () => {
  // 差 0.4 个点、波动 2 个点、35 笔：t≈0.86，够不上 promoteT
  const d = judgeChallenger(makeRets(40, 0, 0.02), makeRets(35, 0.004, 0.02));
  assert.equal(d.action, "none");
});

test("挑战者自身 t≤−2 → 淘汰，哪怕样本还不够 minTrades 之外的一切", () => {
  const d = judgeChallenger(makeRets(40, 0.01, 0.01), makeRets(35, -0.03, 0.004));
  assert.equal(d.action, "reject");
});

test("跑满 maxTrades 仍不分胜负 → inconclusive 停跑", () => {
  const champ = makeRets(60, 0.002, 0.01);
  const chal = makeRets(CHALLENGER_RULE.maxTrades, 0.002, 0.01);
  const d = judgeChallenger(champ, chal);
  assert.equal(d.action, "inconclusive");
});

// ── bucketReturns：判决和 UI 进度共用的分桶口径 ───────────────────

test("bucketReturns：按 style:variant 分桶，未平仓/不可信天/无风格不入桶", async () => {
  const { bucketReturns } = await import("@/lib/market/challenger");
  const days = [
    {
      signalTime: "09:35", // 可信（早盘后）
      trades: [
        { entry: 10, exit: 11, style: "breakout", variant: "c_a" },       // +10% 进 breakout:c_a
        { entry: 10, exit: 9.5, style: "breakout" },                        // 冠军桶 breakout:champion
        { entry: 10, exit: null, style: "rebound", variant: "c_b" },        // 未平仓，不入
        { entry: 10, exit: 12, style: "rebound", variant: "champion" },     // 显式 champion → 冠军桶
      ],
    },
    { signalTime: "15:05", trades: [{ entry: 10, exit: 11, style: "breakout", variant: "c_a" }] }, // 收盘后记的（不可信天），整桶跳过
    { signalTime: "09:35", trades: [{ entry: 10, exit: 11, style: "已退市旧策略" }] }, // 无风格不入
  ];
  const buckets = bucketReturns(days);
  assert.equal((buckets.get("breakout:c_a") ?? []).length, 1);
  assert.equal((buckets.get("breakout:champion") ?? []).length, 1);
  assert.equal((buckets.get("rebound:champion") ?? []).length, 1);
  assert.equal(buckets.has("rebound:c_b"), false);
});

// ── 提前否决（DECISIONS #1）：建仓满 15 个交易日后跑输冠军 5pp 即淘汰 ───

test("提前否决：满 15 天且纸面跑输冠军超 5pp → 淘汰（即使样本不满 30 笔）", () => {
  const champ = makeRets(30, 0.01, 0.01); // 冠军均值 +1%
  const chal = makeRets(3, -0.06, 0.001); // 挑战者均值 −6%，差 −7pp
  const d = judgeChallenger(champ, chal, 15);
  assert.equal(d.action, "reject");
  assert.match(d.reason, /提前否决/);
});

test("提前否决：满 15 天但跑输不足 5pp → 不提前淘汰", () => {
  const champ = makeRets(30, 0.01, 0.01);
  const chal = makeRets(3, -0.02, 0.001); // 差 −3pp，不到 5pp
  const d = judgeChallenger(champ, chal, 15);
  assert.equal(d.action, "none");
});

test("提前否决：没满 15 天 → 不触发", () => {
  const champ = makeRets(30, 0.01, 0.01);
  const chal = makeRets(3, -0.06, 0.001); // 差 −7pp，但只跑了 10 天
  const d = judgeChallenger(champ, chal, 10);
  assert.equal(d.action, "none");
});

test("tradingDaysSince：数 since 及之后的去重交易日", async () => {
  const { tradingDaysSince } = await import("@/lib/market/challenger");
  const days = [
    { date: "2026-10-08" },
    { date: "2026-10-09" },
    { date: "2026-10-09" }, // 重复
    { date: "2026-10-10" },
  ];
  assert.equal(tradingDaysSince(days, "2026-10-09"), 2); // 10-09、10-10
  assert.equal(tradingDaysSince(days, "2026-10-11"), 0); // 之后没有
});

// ── 清理已淘汰家族的僵尸挑战者（2026-11-14）──────────────────────────

test("🔴 已淘汰家族的挑战者被标终态，不再永久占名单", () => {
  // 实测场景：rebound/early/trend/relay 11-09 起不再建仓，
  // 它们的挑战者永远攒不够样本，却一直躺在 inconclusive。
  const list = [
    { id: "rebound-hold10", style: "rebound", name: "反转·持10天", status: "inconclusive" as const, since: "2026-11-04" },
    { id: "trend-stop8", style: "trend", name: "趋势·止损8", status: "inconclusive" as const, since: "2026-10-29" },
    { id: "value-stop8", style: "value", name: "低估值·止损8", status: "running" as const, since: "2026-11-02" },
  ];
  const { list: next, retired } = retireDeadFamilyChallengers(list, ["rebound", "early", "trend", "relay"], "2026-11-14");
  assert.equal(retired.length, 2, "两个僵尸被清");
  assert.equal(next[0].status, "rejected");
  assert.match(next[0].note!, /所属策略 rebound 已淘汰/);
  assert.equal(next[2].status, "running", "现役 value 的挑战者不动");
});

test("终态不动：promoted / rejected 是历史事实，清理不覆盖", () => {
  const list = [
    { id: "a", style: "rebound", name: "A", status: "rejected" as const, since: "2026-10-01", note: "原判决" },
    { id: "b", style: "trend", name: "B", status: "promoted" as const, since: "2026-10-02" },
  ];
  const { retired, list: next } = retireDeadFamilyChallengers(list, ["rebound", "trend"], "2026-11-14");
  assert.equal(retired.length, 0, "终态不该被再清一次");
  assert.equal(next[0].note, "原判决", "原判决理由不能被覆盖");
});

test("现役家族一个都不动", () => {
  const list = [
    { id: "v1", style: "value", name: "V1", status: "running" as const, since: "2026-11-01" },
    { id: "v2", style: "value", name: "V2", status: "inconclusive" as const, since: "2026-11-02" },
  ];
  const { retired, list: next } = retireDeadFamilyChallengers(list, ["rebound", "early", "trend", "relay"], "2026-11-14");
  assert.equal(retired.length, 0);
  assert.deepEqual(next.map((c) => c.status), ["running", "inconclusive"]);
});

// 2026-11-17 D-RESUME：受控解冻豁免——被点名的变体不被僵尸清理。
test("retireDeadFamilyChallengers：豁免名单内的变体保持 running，不传豁免=行为不变", () => {
  const list = [
    { id: "rebound-hold12", style: "rebound", status: "running" },
    { id: "old-zombie", style: "rebound", status: "running" },
    { id: "trend-stop8", style: "trend", status: "running" },
  ] as never[];
  const { list: next, retired } = retireDeadFamilyChallengers(
    list, ["rebound", "trend"], "2026-11-17", new Set(["rebound-hold12", "trend-stop8"]),
  );
  const byId = Object.fromEntries(next.map((c: { id: string; status: string }) => [c.id, c.status]));
  assert.equal(byId["rebound-hold12"], "running", "豁免变体不被清理");
  assert.equal(byId["trend-stop8"], "running", "豁免变体不被清理");
  assert.equal(byId["old-zombie"], "rejected", "未豁免的照常清理");
  assert.equal(retired.length, 1);

  // 不传豁免（fail-closed 默认）= 旧行为：全清
  const { retired: retired2 } = retireDeadFamilyChallengers(list, ["rebound", "trend"], "2026-11-17");
  assert.equal(retired2.length, 3, "无豁免时行为与旧版一致");
});

// 2026-11-17 D-RESUME：判决样本从解冻日起重新计数（预登记口径）。
test("bucketReturns：since 过滤掉解冻前的平仓，不传=旧行为", () => {
  const days = [
    { date: "2026-11-01", trades: [{ entry: 10, exit: 11, style: "rebound", variant: "rebound-hold12" }] },
    { date: "2026-11-20", trades: [{ entry: 10, exit: 12, style: "rebound", variant: "rebound-hold12" }] },
  ];
  const all = bucketReturns(days as never);
  assert.equal(all.get("rebound:rebound-hold12")!.length, 2, "不传 since = 全量");
  const since = bucketReturns(days as never, "2026-11-17");
  assert.equal(since.get("rebound:rebound-hold12")!.length, 1, "解冻前的旧笔被过滤");
  assert.equal(since.get("rebound:rebound-hold12")![0] > 0, true, "留下的是解冻后的 +20%");
});


test("2026-12-15：转正的变体仍独立建仓（promoted 不算历史）", () => {
  // 变体是独立策略：转正 = 自己通过 Welch 验证，不是消失、也不是接管母策略。
  assert.equal(isTradingChallenger({ status: "running" }), true);
  assert.equal(isTradingChallenger({ status: "promoted" }), true, "promoted 继续独立建仓");
  assert.equal(isTradingChallenger({ status: "rejected" }), false);
  assert.equal(isTradingChallenger({ status: "inconclusive" }), false);
});

test("2026-12-16：statusOfAction 是 action→status 的唯一映射（防两套词表写错）", async () => {
  const { statusOfAction } = await import("@/lib/market/challenger");
  assert.equal(statusOfAction("promote"), "promoted");
  assert.equal(statusOfAction("reject"), "rejected");
  assert.equal(statusOfAction("inconclusive"), "inconclusive");
  assert.equal(statusOfAction("none"), null);
});

// ── 2026-12-20：判决进度只展示，不改判决 ────────────────────────────

test("verdictProgressOf：只数 since 后的样本，对照统一用 value:champion 同期", () => {
  const days = [
    {
      date: "2026-11-01",
      trades: [
        { entry: 10, exit: 11, style: "rebound", variant: "rebound-hold12" }, // 解冻前，不计
        { entry: 10, exit: 10.2, style: "value" },                          // 解冻前，不计
      ],
    },
    {
      date: "2026-11-20",
      trades: [
        { entry: 10, exit: 11.5, style: "rebound", variant: "rebound-hold12" },
        { entry: 10, exit: 12, style: "rebound", variant: "rebound-hold12" },
        { entry: 10, exit: 9.9, style: "value" },
      ],
    },
    { date: "2026-11-21", trades: [{ entry: 10, exit: 10.5, style: "value" }] },
  ];
  const p = verdictProgressOf({
    days: days as never,
    since: "2026-11-17",
    style: "rebound",
    variant: "rebound-hold12",
    minTrades: 12,
  });
  assert.equal(p.closed, 2, "只看解冻后已平仓的 2 笔");
  assert.equal(p.remaining, 10);
  assert.equal(p.benchmarkKey, CHALLENGER_BENCHMARK_KEY, "变体不跟母体比");
  assert.ok(p.mean != null && p.mean > 0.1, `挑战者均值 ${p.mean}`);
  assert.ok(p.benchmarkMean != null && p.benchmarkMean < p.mean, "同期冠军桶也对过");
  assert.ok(p.previewT != null && p.previewT > 0, `预览 t=${p.previewT}`);
});

test("verdictProgressOf：没有样本时显示 0/N，不编均值也不算 t", () => {
  const p = verdictProgressOf({
    days: [{ date: "2026-11-20", trades: [] }] as never,
    since: "2026-11-17",
    style: "value",
    variant: "value-stop12-t25",
    minTrades: 12,
  });
  assert.equal(p.closed, 0);
  assert.equal(p.remaining, 12);
  assert.equal(p.mean, null);
  assert.equal(p.benchmarkMean, null);
  assert.equal(p.previewT, null);
});

test("formatVerdictProgress：只报进度和观察数字，不越过红线给买卖动作", () => {
  const text = formatVerdictProgress({
    variant: "rebound-hold12",
    benchmarkKey: CHALLENGER_BENCHMARK_KEY,
    closed: 9,
    minTrades: 12,
    remaining: 3,
    mean: 0.1402,
    benchmarkMean: -0.0056,
    previewT: 3.64,
  });
  assert.match(text, /rebound-hold12 判决进度 9\/12/);
  assert.match(text, /差 3 笔/);
  assert.match(text, /\+14\.02%/);
  assert.match(text, /value:champion -0\.56%/);
  assert.match(text, /预览 t=3\.64/);
  assert.match(text, /未正式判决/);
  assert.doesNotMatch(text, /买入|卖出|建议/);
});
