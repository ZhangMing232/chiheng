/**
 * 策略身份与母体变体隔离复核修复的守门测试（2026-12-18）。
 * 钉住本轮 5 处修复：
 *  A 未知因子两条通道都校验（要求5）
 *  E familyId 按实际因子组合而非 parentId（要求4）
 *  D 母策略标记不合并变体收益（要求2）
 *  C/B 纸面单判定（isFollowAccountTrade，要求2/3）
 */
import test from "node:test";
import assert from "node:assert/strict";
import {
  parseGenomeProposals,
  assignGenomeIdentity,
  familyIdFromSeededFactors,
  type GenomeCandidate,
} from "./strategy-genome.ts";
import { tagForStrategyLabel } from "./follow-advice.ts";
import { isFollowAccountTrade } from "./follow-plan.ts";
import type { StrategySpec } from "./strategies.ts";
import type { EventDay, EventTrade } from "./trade-events.ts";

const spec = (over: Partial<StrategySpec> = {}): StrategySpec => ({
  id: "x", name: "测试策略X", select: ["pe <= 18"], rankBy: "40 - pe",
  pricing: { shape: "spot" }, holdDays: 8, stopPct: 8, targetPct: 20, source: "manual", ...over,
});
const T = (p: Partial<EventTrade> & { id: string; name: string; entry: number; exit: number | null }): EventTrade => ({
  code: p.id, ...p,
});

const candidate = (over: Partial<GenomeCandidate> = {}): GenomeCandidate => ({
  ...spec({ id: over.id ?? "a", name: over.name ?? "A" }), ...over,
  status: over.status ?? "proposed", since: over.since ?? "2026-12-18", source: over.source ?? "ai",
} as GenomeCandidate);

// ── A：未知因子两条通道 ────────────────────────────────────────────
test("要求5：seededFrom 含未知因子 → 拒", () => {
  const p = [{ ...spec({ id: "p1" }), rationale: "测试策略的经济逻辑说明够长", seededFrom: ["ghost_factor"] }];
  const { accepted, rejected } = parseGenomeProposals(JSON.stringify(p), [], [], ["real_a"]);
  assert.equal(accepted.length, 0);
  assert.match(rejected[0]!.reason, /未知因子/);
});

test("要求5(修复)：seededFactors.factorIds 含未知因子 → 也拒（原漏洞：只校 seededFrom 时绕过）", () => {
  const p = [{
    ...spec({ id: "p2" }),
    rationale: "测试策略的经济逻辑说明够长",
    seededFactors: { factorIds: ["ghost_factor"] },
  }];
  const { accepted, rejected } = parseGenomeProposals(JSON.stringify(p), [], [], ["real_a"]);
  assert.equal(accepted.length, 0, "seededFactors 通道的未知因子必须被拒");
  assert.match(rejected[0]!.reason, /未知因子/);
});

test("要求5：两条通道都合法 → 通过且剥掉提案自带 seededFactors，以 seededFrom 为准", () => {
  const p = [{
    ...spec({ id: "p3" }),
    rationale: "测试策略的经济逻辑说明够长",
    seededFrom: ["real_a"],
    seededFactors: { factorIds: ["ghost_should_be_dropped"] },
  }];
  // 注意：ghost 在 seededFactors 里会被并集校验拒——这是期望（提案撒谎就该拒）。
  const r1 = parseGenomeProposals(JSON.stringify(p), [], [], ["real_a"]);
  assert.equal(r1.accepted.length, 0, "自带 seededFactors 写别的因子 → 与 seededFrom 不一致，仍按未知因子拒");

  // 合法场景：不写 seededFactors，只写 seededFrom
  const p2 = [{ ...spec({ id: "p4" }), rationale: "测试策略的经济逻辑说明够长", seededFrom: ["real_a"] }];
  const r2 = parseGenomeProposals(JSON.stringify(p2), [], [], ["real_a"]);
  assert.equal(r2.accepted.length, 1);
  assert.equal((r2.accepted[0] as { seededFactors?: unknown }).seededFactors, undefined, "accepted 不保留提案自带 seededFactors");
});

// ── E：familyId 按因子组合 ─────────────────────────────────────────
test("要求4(修复)：带 parentId 但换因子组合 → familyId 按新因子组合，不继承父家族", () => {
  const parent = candidate({ id: "parent", familyId: "factor:a", revision: 1, seededFactors: { factorIds: ["a"], factorNames: ["因子a"], how: "fusion" as const } });
  const proposal = { ...spec({ id: "child" }), rationale: "x", parentId: "parent", seededFrom: ["b"] };
  const identity = assignGenomeIdentity([parent], proposal as never);
  assert.equal(identity.familyId, "factor:b", "换了因子组合应独立家族");
  assert.equal(identity.parentId, "parent", "parentId 仍记录来源");
});

test("要求4：父子同因子组合 → 仍同家族（同源 v2）", () => {
  const parent = candidate({ id: "parent", familyId: "factor:a", revision: 1, seededFactors: { factorIds: ["a"], factorNames: ["因子a"], how: "fusion" as const } });
  const proposal = { ...spec({ id: "child" }), rationale: "x", parentId: "parent", seededFrom: ["a"] };
  const identity = assignGenomeIdentity([parent], proposal as never);
  assert.equal(identity.familyId, "factor:a");
  assert.equal(identity.revision, 2, "同源递增 revision");
});

test("要求4：不同因子组合 familyId 独立且不受顺序影响", () => {
  assert.equal(familyIdFromSeededFactors(["a", "b"]), "factor:a+b");
  assert.equal(familyIdFromSeededFactors(["b", "a"]), "factor:a+b", "顺序不影响");
  assert.notEqual(familyIdFromSeededFactors(["a", "b"]), familyIdFromSeededFactors(["a", "b", "c"]), "pair 与 triple 不同家族");
});

// ── D：母策略标记不合并变体收益 ────────────────────────────────────
test("要求2(修复)：低估值母策略标记只用母体战绩，不把 value/* 变体并进来", () => {
  const days: EventDay[] = [{
    date: "2026-12-01",
    trades: [
      ...Array.from({ length: 12 }, (_, i) => T({ id: `v${i}`, name: "母", entry: 100, exit: 101, style: "value" })),
      // 变体大幅亏损：若被合并，会把母体标记从"重点跟"拖成"别跟"
      ...Array.from({ length: 12 }, (_, i) => T({ id: `b${i}`, name: "变", entry: 100, exit: 50, style: "value", variant: "value-stop10" })),
    ],
  }];
  const tag = tagForStrategyLabel("低估值", days);
  assert.match(tag.text, /12笔/, "只数母体 12 笔，不含变体 12 笔");
  assert.equal(tag.tone, "steady", "母体小赚 → 稳着跟，不被变体大亏污染成别跟");
});

// ── C/B：纸面单判定 ────────────────────────────────────────────────
test("要求2/3：纸面单(strategyId)与前瞻腿被排除出跟单账户", () => {
  assert.equal(isFollowAccountTrade({ strategyId: "genome-x" }), false, "纸面单不是跟单账户");
  assert.equal(isFollowAccountTrade({ variant: "foresight" }), false, "前瞻腿不是跟单账户");
  assert.equal(isFollowAccountTrade({ style: "value" } as never), true, "普通变体/母策略算跟单");
  assert.equal(isFollowAccountTrade({ variant: "value-stop10" }), true, "参数变体算跟单");
});
