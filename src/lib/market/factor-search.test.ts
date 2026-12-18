/**
 * 因子→策略组合搜索的测试（2026-12-16）。
 * 钉住：翻译只用可判变量、网格可复现、写盘幂等、判决门槛不变。
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import assert from "node:assert/strict";
import { generateFactorCombinations, materializeFactorSearchCandidates, searchFromFactors, translateFactor, gridOf, type PassedFactor } from "./factor-search.ts";
import { parseGenomeProposals, ruleFingerprint } from "./strategy-genome.ts";

test("翻译：spec 能直接编译的因子直接用表达式", () => {
  const r = translateFactor({ id: "t1", name: "x", expr: "d20 / (amp + 1)", direction: 1 });
  assert.ok(r, "可编译 → 有翻译结果");
  assert.ok(r!.select[0].includes("d20"), "select 直接用表达式");
});

test("翻译：spec 没有的变量按经济含义翻，且只用可判变量", () => {
  const r = translateFactor({ id: "largecap_shrink_days", name: "大市值缩量活跃", expr: "shrinkDays / log(floatCap)", direction: -1 });
  assert.ok(r, "shrinkDays 能按 turnover 经济含义翻译");
  assert.ok(r!.select.some((s) => /turnover/.test(s)), "翻成 turnover（低换手）");
  const r2 = translateFactor({ id: "largecap_low_rsi", name: "大市值低RSI修复", expr: "floatCap * (100 - rsi14)", direction: 1 });
  assert.ok(r2 && r2.select.some((s) => /d60/.test(s)), "rsi → d60 跌幅");
});

test("翻译：没有等价可判变量的因子诚实放弃（不凑数）", () => {
  const r = translateFactor({ id: "largecap_margin_momentum", name: "大盘融资非线性动量", expr: "log(floatCap) * d10 * sqrt(abs(marginBuy) + 0.0001)", direction: 1 });
  assert.equal(r, null, "marginBuy 无 spec 等价变量 → null，不硬翻");
});

test("网格：同一因子生成多个阈值变体，且不重复", () => {
  const template = { select: ["turnover <= 2", "volRatio >= 1"], rankBy: "volRatio - turnover" };
  const g = gridOf({ id: "f", name: "n", expr: "", direction: 1 }, template);
  assert.ok(g.length >= 3, "至少 3 个阈值变体");
  assert.equal(new Set(g.map((x) => x.select.join("&"))).size, g.length, "无重复");
});

test("因子网格落盘前分配同一家族和不同 revision", () => {
  const factor: PassedFactor = { id: "largecap_shrink_day", name: "大市值缩量活跃", expr: "shrinkDays", direction: -1 };
  const proposals = [
    { id: "fs-a", name: "网格一", select: ["floatCap >= 50"], rankBy: "floatCap", pricing: { shape: "spot" as const }, holdDays: 12, stopPct: 7, targetPct: 18, source: "manual" as const, rationale: "grid a", seededFrom: [factor.id] },
    { id: "fs-b", name: "网格二", select: ["floatCap >= 100"], rankBy: "floatCap", pricing: { shape: "spot" as const }, holdDays: 12, stopPct: 7, targetPct: 18, source: "manual" as const, rationale: "grid b", seededFrom: [factor.id] },
  ];
  const materialized = materializeFactorSearchCandidates([], proposals, [factor], "2026-12-17");
  assert.equal(materialized[0]!.familyId, `factor:${factor.id}`);
  assert.equal(materialized[1]!.familyId, materialized[0]!.familyId);
  assert.deepEqual(materialized.map((candidate) => candidate.revision), [1, 2]);
  assert.ok(materialized.every((candidate) => candidate.fingerprint));
  assert.deepEqual(materialized[0]!.seededFactors?.factorIds, [factor.id]);
});

test("规则指纹不含因子来源；同一规则跨因子集合可做规则级去重", () => {
  const base = {
    id: "a", name: "a", select: ["d20 > 0"], rankBy: "d20",
    pricing: { shape: "spot" as const }, holdDays: 12, stopPct: 7, targetPct: 18, source: "manual" as const,
  };
  assert.equal(ruleFingerprint(base), ruleFingerprint({ ...base, id: "b", name: "b" }));
});

test("受控组合搜索：只合并可翻译因子、pair 先过筛、triple 从合格 pair 扩展", () => {
  const passed: PassedFactor[] = [
    { id: "f_c", name: "振幅", expr: "amp", direction: 1 },
    { id: "f_a", name: "动量", expr: "d20", direction: 1 },
    { id: "f_b", name: "市值", expr: "floatCap", direction: 1 },
    { id: "f_bad", name: "融资", expr: "marginBuy", direction: 1 },
    { id: "f_a", name: "动量重复", expr: "d20", direction: 1 },
  ];
  const first = generateFactorCombinations(passed, { maxPairs: 3, maxTriples: 2, maxPerFamily: 3, maxAccepted: 5 });
  const second = generateFactorCombinations(passed, { maxPairs: 3, maxTriples: 2, maxPerFamily: 3, maxAccepted: 5 });
  assert.deepEqual(first.proposals.map((p) => p.id), second.proposals.map((p) => p.id), "排序和 id 必须稳定");
  assert.ok(first.pairAccepted >= 1);
  assert.ok(first.tripleAccepted >= 1, "至少有一个合格 pair 可扩展 triple");
  assert.ok(first.generated <= 40, "默认组合生成预算不能超过 40");
  assert.equal(first.accepted, first.proposals.length);
  assert.ok(first.rejected.some((row) => /无法翻译/.test(row.reason)), "不可翻译因子应进入拒绝计数");
  assert.ok(first.rejected.some((row) => /重复因子/.test(row.reason)), "重复因子应进入拒绝计数");
  assert.ok(first.proposals.every((p) => (p.seededFrom?.length ?? 0) >= 2));
});

test("受控组合搜索：maxPerFamily 与 maxAccepted 限制生效，且不做网格笛卡尔积", () => {
  const passed: PassedFactor[] = [
    { id: "a", name: "A", expr: "d20", direction: 1 },
    { id: "b", name: "B", expr: "floatCap", direction: 1 },
    { id: "c", name: "C", expr: "amp", direction: 1 },
    { id: "d", name: "D", expr: "turnover", direction: 1 },
  ];
  const result = generateFactorCombinations(passed, { maxPairs: 99, maxTriples: 99, maxPerFamily: 1, maxAccepted: 2 });
  assert.ok(result.generated <= 40);
  assert.ok(result.accepted <= 2);
  assert.ok(result.proposals.every((p) => p.seededFrom?.length === 2 || p.seededFrom?.length === 3));
  assert.ok(result.rejected.some((row) => /maxPerFamily|maxAccepted/.test(row.reason)) || result.accepted === 2);
});

test("受控组合搜索：maxGenerated 计算预算超限时停止生成", () => {
  const passed: PassedFactor[] = [
    { id: "a", name: "A", expr: "d20", direction: 1 },
    { id: "b", name: "B", expr: "floatCap", direction: 1 },
    { id: "c", name: "C", expr: "amp", direction: 1 },
    { id: "d", name: "D", expr: "turnover", direction: 1 },
    { id: "e", name: "E", expr: "volRatio", direction: 1 },
  ];
  const result = generateFactorCombinations(passed, { maxPairs: 99, maxTriples: 99, maxAccepted: 99, maxGenerated: 2 });
  assert.ok(result.generated <= 2, "生成尝试不得超过 maxGenerated");
  assert.ok(result.accepted <= 2, "接受数不得超过生成预算");
});

test("受控组合搜索：重复因子集合/重复规则不会重复生成", () => {
  const passed: PassedFactor[] = [
    { id: "a", name: "A", expr: "d20", direction: 1 },
    { id: "b", name: "B", expr: "floatCap", direction: 1 },
    { id: "c", name: "C", expr: "amp", direction: 1 },
  ];
  const result = generateFactorCombinations(passed, { maxPairs: 99, maxTriples: 99, maxAccepted: 99, maxGenerated: 40 });
  const sets = result.proposals.map((p) => [...(p.seededFrom ?? [])].sort().join("+"));
  assert.equal(new Set(sets).size, sets.length, "同一因子集合只能出现一次");
  const rules = result.proposals.map((p) => ruleFingerprint(p));
  assert.equal(new Set(rules).size, rules.length, "规则 fingerprint 不能重复");
});

test("受控组合搜索：组合 seededFrom 含未知因子 ID 会被 genome 校验拒绝", () => {
  const passed: PassedFactor[] = [
    { id: "a", name: "A", expr: "d20", direction: 1 },
    { id: "b", name: "B", expr: "floatCap", direction: 1 },
  ];
  const pair = generateFactorCombinations(passed, { maxPairs: 1, maxTriples: 0 }).proposals[0]!;
  const bad = { ...pair, id: "fs-unknown", seededFrom: ["a", "missing_factor"], seededFromHow: "fusion" as const };
  const check = parseGenomeProposals(JSON.stringify([bad]), [], [], ["a", "b"]);
  assert.equal(check.accepted.length, 0);
  assert.match(check.rejected[0]!.reason, /未知因子/);
});

test("受控组合搜索：pair/triple 落盘有独立 seededFactors、fingerprint、family 和 revision", () => {
  const passed: PassedFactor[] = [
    { id: "a", name: "A", expr: "d20", direction: 1 },
    { id: "b", name: "B", expr: "floatCap", direction: 1 },
    { id: "c", name: "C", expr: "amp", direction: 1 },
  ];
  const result = generateFactorCombinations(passed, { maxPairs: 99, maxTriples: 99, maxAccepted: 99, maxGenerated: 40 });
  const pair = result.proposals.find((p) => p.seededFrom?.length === 2)!;
  const triple = result.proposals.find((p) => p.seededFrom?.length === 3)!;
  const materialized = materializeFactorSearchCandidates([], [pair, triple], passed, "2026-12-18");
  const pairRow = materialized[0]!;
  const tripleRow = materialized[1]!;
  assert.equal(pairRow.familyId, "factor:a+b");
  assert.equal(tripleRow.familyId, "factor:a+b+c");
  assert.equal(pairRow.revision, 1);
  assert.equal(tripleRow.revision, 1);
  assert.deepEqual(pairRow.seededFactors?.factorIds, ["a", "b"]);
  assert.deepEqual(tripleRow.seededFactors?.factorIds, ["a", "b", "c"]);
  assert.ok(pairRow.fingerprint && tripleRow.fingerprint);
  assert.notEqual(pairRow.fingerprint, tripleRow.fingerprint);
  assert.equal(pairRow.status, "proposed", "组合只能进入回测/纸面验证队列");
  assert.equal(tripleRow.status, "proposed");
});

test("searchFromFactors：默认只跑单因子网格（opt-in 关闭），不悄悄生成组合", async () => {
  const previous = process.env.CHIHENG_DATA_DIR;
  const dir = mkdtempSync(join(tmpdir(), "chiheng-factor-combo-off-"));
  process.env.CHIHENG_DATA_DIR = dir;
  try {
    const passed: PassedFactor[] = [
      { id: "a", name: "A", expr: "d20", direction: 1 },
      { id: "b", name: "B", expr: "floatCap", direction: 1 },
    ];
    const { result } = await searchFromFactors(passed, {
      write: false,
      maxPairs: 2,
      maxTriples: 1,
      maxAcceptedCombinations: 3,
      maxCombinationCandidates: 10,
    });
    assert.equal(result.counts?.combinationGenerated ?? 0, 0, "默认不生成组合");
    assert.ok(result.accepted.every((p) => (p.seededFrom?.length ?? 0) === 1), "只应有单因子候选");
  } finally {
    if (previous === undefined) delete process.env.CHIHENG_DATA_DIR;
    else process.env.CHIHENG_DATA_DIR = previous;
    rmSync(dir, { recursive: true, force: true });
  }
});

test("searchFromFactors：显式 combinations:true 才生成受控 pair/triple 组合，且只作为 proposed 候选", async () => {
  const previous = process.env.CHIHENG_DATA_DIR;
  const dir = mkdtempSync(join(tmpdir(), "chiheng-factor-combo-on-"));
  process.env.CHIHENG_DATA_DIR = dir;
  try {
    const passed: PassedFactor[] = [
      { id: "a", name: "A", expr: "d20", direction: 1 },
      { id: "b", name: "B", expr: "floatCap", direction: 1 },
      { id: "c", name: "C", expr: "amp", direction: 1 },
    ];
    const { result, wrote } = await searchFromFactors(passed, {
      write: false,
      combinations: true,
      maxCandidates: 0,
      maxPairs: 2,
      maxTriples: 1,
      maxAcceptedCombinations: 3,
      maxCombinationCandidates: 10,
    });
    assert.equal(wrote, false);
    assert.ok((result.counts?.combinationAccepted ?? 0) >= 1);
    assert.ok((result.counts?.tripleAccepted ?? 0) >= 1, "受控 triple 扩展应能通过 fusion 近亲检查");
    assert.ok(result.accepted.some((p) => (p.seededFrom?.length ?? 0) >= 2));
    assert.ok(result.accepted.every((p) => (p.seededFrom?.length ?? 0) >= 2));
    assert.ok(result.counts?.generated && result.counts.generated <= 10);
  } finally {
    if (previous === undefined) delete process.env.CHIHENG_DATA_DIR;
    else process.env.CHIHENG_DATA_DIR = previous;
    rmSync(dir, { recursive: true, force: true });
  }
});
