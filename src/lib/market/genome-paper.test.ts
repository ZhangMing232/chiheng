import assert from "node:assert/strict";
import { test } from "node:test";
import {
  startQueuedGenomeTrials,
  queueBacktestPassed,
  genomePaperCapacity,
  selectGenomePaperRows,
  genomeFamiliesConflict,
  MAX_OPEN_PER_GENOME,
  MAX_DAILY_OPENS_PER_GENOME,
} from "./genome-paper.ts";
import { applyGenomePaperVerdict } from "./genome-verdict.ts";
import type { GenomeCandidate } from "./strategy-genome.ts";

function candidate(over: Partial<GenomeCandidate> & { rationale?: string } = {}): GenomeCandidate & { rationale?: string } {
  return {
    id: "g1",
    name: "策略一",
    select: ["pb < 2"],
    rankBy: "-d60",
    pricing: { shape: "spot" },
    holdDays: 8,
    stopPct: 8,
    targetPct: 20,
    source: "ai",
    status: "promoted",
    since: "2026-12-01",
    paperStatus: "queued",
    ...over,
  } as GenomeCandidate & { rationale?: string };
}

test("回测通过才排模拟盘队列；不会重置既有观察状态", () => {
  const input = [
    candidate({ id: "passed", paperStatus: undefined }),
    candidate({ id: "draft", status: "testing", paperStatus: undefined }),
  ];
  const result = queueBacktestPassed(input);
  assert.equal(result[0]!.paperStatus, "queued");
  assert.equal(result[1]!.paperStatus, undefined);
});

test("提高纸面样本吞吐：最多三笔/日、三十个同时仓位，并按剩余名额选股", () => {
  assert.equal(MAX_DAILY_OPENS_PER_GENOME, 3);
  assert.equal(MAX_OPEN_PER_GENOME, 30);
  assert.equal(genomePaperCapacity(0, 0), 3);
  assert.equal(genomePaperCapacity(29, 0), 1);
  assert.equal(genomePaperCapacity(30, 0), 0);
  const rows = [
    { hit: true, quote: { id: "a" } },
    { hit: false, quote: { id: "b" } },
    { hit: true, quote: { id: "c" } },
    { hit: true, quote: { id: "d" } },
    { hit: true, quote: { id: "e" } },
  ];
  const picked = selectGenomePaperRows(rows, new Set(["a"]), 3);
  assert.deepEqual(
    picked.map((row) => row.quote.id),
    ["c", "d", "e"],
  );
});

test("同一批纸面选股不会重复同一只股票", () => {
  const rows = [
    { hit: true, quote: { id: "dup" } },
    { hit: true, quote: { id: "dup" } },
    { hit: true, quote: { id: "new" } },
  ];
  assert.deepEqual(selectGenomePaperRows(rows, new Set(), 3).map((row) => row.quote.id), ["dup", "new"]);
});

test("模拟盘最多三家族并行，同家族的父子版本不同时占样本", () => {
  const input = [
    candidate({ id: "a", familyId: "a" }),
    candidate({ id: "a2", familyId: "a", revision: 2 }),
    candidate({ id: "b", familyId: "b" }),
    candidate({ id: "c", familyId: "c" }),
    candidate({ id: "d", familyId: "d" }),
  ];
  const result = startQueuedGenomeTrials(input, "2026-12-17T09:30:00+08:00");
  assert.deepEqual(
    result.filter((c) => c.paperStatus === "running").map((c) => c.id),
    ["a", "b", "c"],
  );
  assert.equal(result[4]!.paperStatus, "queued", "第四家族继续排队");
  assert.equal(result[1]!.paperStatus, "queued", "同家族变体等当前版本完成");
});

test("深谷等独立纸面版本占用家族名额，基因组队列只补足到三家", () => {
  const input = [
    candidate({ id: "a", familyId: "a" }),
    candidate({ id: "b", familyId: "b" }),
    candidate({ id: "c", familyId: "c" }),
  ];
  const result = startQueuedGenomeTrials(input, "2026-12-17T09:30:00+08:00", 1);
  assert.deepEqual(
    result.filter((row) => row.paperStatus === "running").map((row) => row.id),
    ["a", "b"],
  );
  assert.equal(result[2]!.paperStatus, "queued");
});

test("纸面版本重新获得名额时保留首次启动日，并记录恢复日", () => {
  const row = candidate({ paperStatus: "queued", paperStartedAt: "2026-12-10T09:30:00+08:00" });
  const result = startQueuedGenomeTrials([row], "2026-12-17T09:30:00+08:00");
  assert.equal(result[0]!.paperStatus, "running");
  assert.equal(result[0]!.paperStartedAt, "2026-12-10T09:30:00+08:00");
  assert.equal(result[0]!.paperResumedAt, "2026-12-17T09:30:00+08:00");
});

test("兼容旧档案：从 seededFactors 识别家族，并把重复运行版本退回队列", () => {
  const seed = { factorIds: ["largecap_shrink_day"], factorNames: ["大市值缩量活跃"], how: "fusion" as const };
  const input = [
    candidate({ id: "legacy-a", paperStatus: "running", seededFactors: seed }),
    candidate({ id: "legacy-b", paperStatus: "running", seededFactors: seed }),
    candidate({ id: "other-family", paperStatus: "queued", seededFactors: { ...seed, factorIds: ["other-factor"] } }),
  ];
  const result = startQueuedGenomeTrials(input, "2026-12-17T09:30:00+08:00");
  assert.equal(result[0]!.paperStatus, "running");
  assert.equal(result[1]!.paperStatus, "queued", "同家族旧并行候选退回排队");
  assert.equal(result[2]!.paperStatus, "running", "释放出的名额可以给不同因子家族");
});

test("兼容旧档案：超过三家族的 running 版本收敛到前三家族", () => {
  const input = [
    candidate({ id: "r1", familyId: "f1", paperStatus: "running" }),
    candidate({ id: "r2", familyId: "f2", paperStatus: "running" }),
    candidate({ id: "r3", familyId: "f3", paperStatus: "running" }),
    candidate({ id: "r4", familyId: "f4", paperStatus: "running" }),
  ];
  const result = startQueuedGenomeTrials(input, "2026-12-17T09:30:00+08:00");
  assert.deepEqual(result.map((row) => row.paperStatus), ["running", "running", "running", "queued"]);
});

test("组合家族与单因子/低阶组合存在子集或超集关系时不能同时占用纸面名额", () => {
  assert.equal(genomeFamiliesConflict("factor:a", "factor:a+b"), true);
  assert.equal(genomeFamiliesConflict("factor:a+b", "factor:a+b+c"), true);
  assert.equal(genomeFamiliesConflict("factor:a+b", "factor:a+c"), false);
  const input = [
    candidate({ id: "single", familyId: "factor:a", paperStatus: "running" }),
    candidate({ id: "pair", familyId: "factor:a+b", paperStatus: "running" }),
    candidate({ id: "triple", familyId: "factor:a+b+c", paperStatus: "queued" }),
    candidate({ id: "other", familyId: "factor:d", paperStatus: "queued" }),
  ];
  const result = startQueuedGenomeTrials(input, "2026-12-18T09:30:00+08:00");
  assert.equal(result[0]!.paperStatus, "running");
  assert.equal(result[1]!.paperStatus, "queued", "pair 与单因子同源，不能并行占名额");
  assert.equal(result[2]!.paperStatus, "queued", "triple 与运行中的单因子/排队 pair 同源，继续排队");
  assert.equal(result[3]!.paperStatus, "running", "不同因子家族可正常启动");
});

test("兼容 2026-12-15 无 seededFactors 的旧因子网格：同家族只保留一版运行", () => {
  const source = "组合搜索（2026-12-15）：大市值低换手活跃的阈值网格 f50/t1/d0/c-1。";
  const input = [
    candidate({ id: "lc-shrink-turnover", seededFactors: { factorIds: ["largecap_shrink_days"], factorNames: [], how: "fusion" }, paperStatus: "running" }),
    candidate({ id: "grid-f50-t1-d0-c1", name: "大市值低换手 阈值 f50 t1 d0 c-1", rationale: source, paperStatus: "running" }),
    candidate({ id: "grid-f50-t2-d0-c1", name: "大市值低换手 阈值 f50 t2 d0 c-1", rationale: source, paperStatus: "running" }),
  ];
  const result = startQueuedGenomeTrials(input, "2026-12-17T09:30:00+08:00");
  assert.deepEqual(result.map((row) => row.paperStatus), ["running", "queued", "queued"]);
});

test("纸面判决和回测判决分开：达标只标 qualified，不改成实盘状态", () => {
  const row = candidate({
    status: "promoted",
    paperStatus: "running",
    verdict: {
      at: "2026-12-10",
      trades: 40,
      exitDays: 20,
      excessPp: 1,
      clusteredT: 2.4,
      halvesSameSign: true,
      reason: "回测",
    },
  });
  const out = applyGenomePaperVerdict(
    [row],
    "g1",
    {
      ran: true,
      trades: 40,
      exitDays: 20,
      excessPp: 0.6,
      clusteredT: 2.2,
      halvesSameSign: true,
      avgRetPct: -0.2,
      winRate: 0.4,
      beatRate: 0.7,
    },
    "2026-12-17T10:00:00Z",
  );
  assert.equal(out[0]!.paperStatus, "qualified");
  assert.equal(out[0]!.status, "promoted");
  assert.equal(out[0]!.verdict?.reason, "回测");
  assert.equal(out[0]!.paperVerdict?.avgRetPct, -0.2, "实际亏损与正超额分别保留");
  assert.equal(out[0]!.paperVerdict?.winRate, 0.4);
  assert.equal(out[0]!.paperVerdict?.beatRate, 0.7);
  assert.equal(out[0]!.paperVerdict?.excessPp, 0.6);
  assert.equal(
    out[0]!.paperVerdict?.reason.includes("模拟盘") ||
      out[0]!.paperVerdict?.reason.includes("过线"),
    true,
  );
});

test("纸面样本未到门槛时继续 running，回测数据不被覆写", () => {
  const row = candidate({
    paperStatus: "running",
    verdict: {
      at: "2026-12-10",
      trades: 80,
      exitDays: 20,
      excessPp: 0.7,
      clusteredT: 2.4,
      halvesSameSign: true,
      reason: "回测",
    },
  });
  const out = applyGenomePaperVerdict([row], "g1", {
    ran: true,
    trades: 12,
    exitDays: 12,
    excessPp: 0.4,
    clusteredT: 0.8,
    halvesSameSign: true,
  });
  assert.equal(out[0]!.paperStatus, "running");
  assert.equal(out[0]!.paperVerdict?.trades, 12);
  assert.equal(out[0]!.verdict?.trades, 80);
});

test("纸面样本必须覆盖至少十个平仓日；统计不够时继续攒样本", () => {
  const row = candidate({ status: "promoted", paperStatus: "running" });
  const input = {
    ran: true,
    trades: 30,
    exitDays: 9,
    excessPp: 0.8,
    clusteredT: 2.4,
    halvesSameSign: true,
  };
  const waiting = applyGenomePaperVerdict([row], "g1", input);
  assert.equal(waiting[0]!.paperStatus, "running");
  assert.match(waiting[0]!.paperVerdict?.reason ?? "", /9\/10 个平仓日/);

  const qualified = applyGenomePaperVerdict([row], "g1", { ...input, exitDays: 10 });
  assert.equal(qualified[0]!.paperStatus, "qualified");
});

// ── 2026-12-18：纸面观察期上限（让同源排队版本能轮上）────────────────
test("观察期到期：running 超 60 天未达门槛 → 判 rejected 释放家族名额，同源下一版轮上", () => {
  const old = candidate({
    id: "old", paperStatus: "running", paperStartedAt: "2026-10-01T09:30:00+08:00",
    familyId: "factor:f_a", paperVerdict: { at: "2026-10-01", trades: 4, exitDays: 2, excessPp: null, clusteredT: null, halvesSameSign: null, reason: "样本不足" },
  });
  const next = candidate({ id: "next", paperStatus: "queued", familyId: "factor:f_a" });
  const result = startQueuedGenomeTrials([old, next], "2026-12-18T09:30:00+08:00");
  assert.equal(result[0]!.paperStatus, "rejected", "到期判 rejected");
  assert.match(result[0]!.paperVerdict!.reason, /观察期超过 60 天/);
  assert.equal(result[1]!.paperStatus, "running", "同源排队版拿到名额");
});

test("未到期：running 不足 60 天仍保持运行，同源排队版继续等", () => {
  const fresh = candidate({ id: "fresh", paperStatus: "running", paperStartedAt: "2026-12-01T09:30:00+08:00", familyId: "factor:f_a" });
  const next = candidate({ id: "next", paperStatus: "queued", familyId: "factor:f_a" });
  const result = startQueuedGenomeTrials([fresh, next], "2026-12-18T09:30:00+08:00");
  assert.equal(result[0]!.paperStatus, "running");
  assert.equal(result[1]!.paperStatus, "queued", "同源仍排队");
});

test("重新获得名额的版本按 paperResumedAt 起算观察期", () => {
  const resumed = candidate({
    id: "resumed", paperStatus: "running",
    paperStartedAt: "2026-08-01T09:30:00+08:00", paperResumedAt: "2026-12-01T09:30:00+08:00",
    familyId: "factor:f_a",
  });
  const result = startQueuedGenomeTrials([resumed], "2026-12-18T09:30:00+08:00");
  assert.equal(result[0]!.paperStatus, "running", "按 resumed 算未到期");
});
