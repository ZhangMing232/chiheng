/**
 * 策略基因组轨道的纯函数测试：因子→策略融合、prompt 含已通过因子、近亲封禁。
 * 这些都不碰网络/文件，纯逻辑，直接单测。
 */

import assert from "node:assert/strict";
import { test } from "node:test";
import {
  specFromFactor,
  buildGenomePrompt,
  signatureOverlap,
  specSignature,
  isNearTwin,
  parseGenomeProposals,
  fusionFallback,
  assignGenomeIdentity,
  strategyFingerprint,
  familyIdFromSeededFactors,
  genomeFamilyIdOf,
  type GenomeCandidate,
  type GenomeContext,
} from "@/lib/market/strategy-genome";
import type { StrategySpec } from "@/lib/market/strategies";

function spec(over: Partial<StrategySpec> = {}): StrategySpec {
  return {
    id: "x",
    name: "X",
    select: ["pe <= 18"],
    rankBy: "40 - pe",
    pricing: { shape: "spot" },
    holdDays: 8,
    stopPct: 8,
    targetPct: 20,
    source: "manual",
    ...over,
  };
}

function candidate(over: Partial<GenomeCandidate> = {}): GenomeCandidate {
  return {
    ...spec({ id: over.id ?? "a", name: over.name ?? "A" }),
    ...over,
    status: over.status ?? "proposed",
    since: over.since ?? "2026-11-05",
    source: over.source ?? "ai",
  } as GenomeCandidate;
}

test("策略指纹由规则决定，改名不产生新版本，交易参数变化会变", () => {
  const base = spec();
  assert.equal(strategyFingerprint(base), strategyFingerprint({ ...base, name: "另一个名字" }));
  assert.notEqual(strategyFingerprint(base), strategyFingerprint({ ...base, holdDays: 9 }));
});

test("策略指纹包含规范化因子来源；同 spec 不同因子组合是独立版本", () => {
  const base = spec();
  assert.equal(
    strategyFingerprint({ ...base, seededFactors: { factorIds: ["f_b", "f_a", "f_a"] } }),
    strategyFingerprint({ ...base, seededFactors: { factorIds: ["f_a", "f_b"] } }),
  );
  assert.notEqual(
    strategyFingerprint({ ...base, seededFactors: { factorIds: ["f_a"] } }),
    strategyFingerprint({ ...base, seededFactors: { factorIds: ["f_b"] } }),
  );
});

test("parseGenomeProposals（2026-12-18 按用户要求5改）：同 spec 只换因子来源也拒绝，不能靠换来源造重复近亲", () => {
  // 用户要求5：未知因子、非法 parentId、重复近亲策略必须拒绝。
  // 「规则完全一样、只把 seededFrom 从 f_a 换成 f_b」就是换汤不换药的重复近亲，
  // 不再当作两个独立策略放行。要独立身份，必须有实质规则差异（或真·因子组合扩展）。
  const proposal = (id: string, seededFrom: string[]) => ({
    id,
    name: id,
    select: ["pe <= 18"],
    rankBy: "40 - pe",
    pricing: { shape: "spot" },
    holdDays: 8,
    stopPct: 8,
    targetPct: 20,
    rationale: "同一规则来自不同因子来源，不能算两个独立策略",
    seededFrom,
  });
  const { accepted, rejected } = parseGenomeProposals(
    JSON.stringify([proposal("factor_a", ["f_a"]), proposal("factor_b", ["f_b"]), proposal("factor_a_dup", ["f_a"])]),
    [],
    [],
    ["f_a", "f_b"],
  );
  assert.deepEqual(accepted.map((p) => p.id), ["factor_a"], "只保留第一条，同规则换因子来源也被拒");
  assert.ok(rejected.length >= 1);
  assert.ok(rejected.some((x) => /近亲|完全相同/.test(x.reason)), "拒绝理由说清是近亲/完全相同");
});

test("parseGenomeProposals：fusion 组合的跨因子近亲不能靠来源不同放行", () => {
  const base = (id: string, factor: string) => ({
    id,
    name: id,
    select: ["pe <= 18"],
    rankBy: "40 - pe",
    pricing: { shape: "spot" },
    holdDays: 8,
    stopPct: 8,
    targetPct: 20,
    rationale: "组合候选必须经过规则级近亲筛选，不能只靠因子来源绕过",
    seededFrom: [factor],
    seededFromHow: "fusion",
  });
  const { accepted, rejected } = parseGenomeProposals(
    JSON.stringify([base("fusion_a", "f_a"), base("fusion_b", "f_b")]),
    [],
    [],
    ["f_a", "f_b"],
  );
  assert.equal(accepted.length, 1);
  assert.equal(rejected.length, 1);
  assert.match(rejected[0]!.reason, /近亲/);
});

test("parseGenomeProposals：fusion 组合扩展新增签名 token 可过，冗余挂因子仍拒", () => {
  const single = {
    id: "fusion_single",
    name: "fusion single",
    select: ["pe <= 18", "pb <= 2"],
    rankBy: "40 - pe",
    pricing: { shape: "spot" },
    holdDays: 8,
    stopPct: 8,
    targetPct: 20,
    rationale: "单因子基础规则，作为组合扩展的基线",
    seededFrom: ["f_a"],
    seededFromHow: "fusion",
  };
  const expanded = {
    ...single,
    id: "fusion_expanded",
    select: ["pe <= 18", "pb <= 2", "d20 > 0"],
    rankBy: "(40 - pe) + (d20)",
    rationale: "在单因子基础上增加新条件与排序变量，属于真正扩展",
    seededFrom: ["f_a", "f_b"],
  };
  const redundant = {
    ...single,
    id: "fusion_redundant",
    rationale: "规则完全相同，只多挂一个因子 id，必须被拒绝",
    seededFrom: ["f_a", "f_b"],
  };
  const { accepted, rejected } = parseGenomeProposals(
    JSON.stringify([single, expanded, redundant]),
    [],
    [],
    ["f_a", "f_b"],
  );
  assert.deepEqual(accepted.map((p) => p.id), ["fusion_single", "fusion_expanded"]);
  assert.equal(rejected.length, 1);
  assert.match(rejected[0]!.reason, /近亲|完全相同/);
});

test("parseGenomeProposals：已提供因子集合时拒绝未知 seededFrom", () => {
  const raw = JSON.stringify([{
    id: "unknown_seed",
    name: "Unknown seed",
    select: ["pe <= 18"],
    rankBy: "40 - pe",
    pricing: { shape: "spot" },
    holdDays: 8,
    stopPct: 8,
    targetPct: 20,
    rationale: "声明了本轮不存在的因子来源，应该被拒绝",
    seededFrom: ["made_up_factor"],
  }]);
  const { accepted, rejected } = parseGenomeProposals(raw, [], [], ["f_a"]);
  assert.equal(accepted.length, 0);
  assert.equal(rejected.length, 1);
  assert.match(rejected[0]!.reason, /未知因子/);
});

test("因子来源顺序不影响策略家族身份；同源网格版本 revision 独立递增", () => {
  assert.equal(familyIdFromSeededFactors(["f_b", "f_a", "f_a"]), "factor:f_a+f_b");
  assert.equal(familyIdFromSeededFactors(["f_a", "f_b"]), "factor:f_a+f_b");
  const firstProposal = { ...spec({ id: "grid_one" }), seededFrom: ["largecap_shrink_days"], rationale: "网格一" };
  const firstIdentity = assignGenomeIdentity([], firstProposal);
  const first = {
    ...firstProposal,
    ...firstIdentity,
    seededFactors: { factorIds: firstProposal.seededFrom, factorNames: ["大市值缩量活跃"], how: "fusion" as const },
    status: "proposed" as const,
    since: "2026-12-17",
    source: "manual" as const,
  } as GenomeCandidate;
  const secondProposal = { ...spec({ id: "grid_two", holdDays: 9 }), seededFrom: ["largecap_shrink_days"], rationale: "网格二" };
  const secondIdentity = assignGenomeIdentity([first], secondProposal);
  assert.equal(firstIdentity.familyId, "factor:largecap_shrink_days");
  assert.equal(secondIdentity.familyId, firstIdentity.familyId);
  assert.equal(firstIdentity.revision, 1);
  assert.equal(secondIdentity.revision, 2);

  const legacy = candidate({ id: "legacy-grid", seededFactors: { factorIds: ["largecap_shrink_days"], factorNames: [], how: "fusion" } });
  assert.equal(genomeFamilyIdOf(legacy), firstIdentity.familyId, "旧候选即使没有 familyId 也能从来源因子归组");

  const oldGrid = {
    ...candidate({ id: "grid-f50-t1-d0-c1", name: "大市值低换手 阈值 f50 t1 d0 c-1" }),
    rationale: "组合搜索（2026-12-15）：大市值低换手活跃的阈值网格 f50/t1/d0/c-1。",
  };
  assert.equal(genomeFamilyIdOf(oldGrid), firstIdentity.familyId, "能从旧网格明确的来源描述归回因子家族");
  assert.equal(
    genomeFamilyIdOf(candidate({ id: "grid-f50-t1-d0-c1", name: "其他阈值候选" })),
    "grid-f50-t1-d0-c1",
    "只凭 grid id 不猜家族",
  );
});

test("变体来自母体但不属于母体：无因子来源时独立成家族，不继承母体 familyId/revision/成绩", () => {
  const parent = candidate({
    id: "parent",
    status: "rejected",
    familyId: "family-a",
    revision: 3,
    verdict: { at: "2026-12-01", trades: 40, excessPp: -1, clusteredT: -2.2, halvesSameSign: true, reason: "亏损" },
  });
  const proposal1 = { ...spec({ id: "child_one", holdDays: 9 }), parentId: parent.id, rationale: "迭代一" };
  const identity1 = assignGenomeIdentity([parent], proposal1);
  const first = { ...proposal1, ...identity1, status: "proposed" as const, since: "2026-12-17", source: "ai" as const } as GenomeCandidate;
  const proposal2 = { ...spec({ id: "child_two", holdDays: 10 }), parentId: parent.id, rationale: "迭代二" };
  const identity2 = assignGenomeIdentity([parent, first], proposal2);
  // parentId 记录「来自母体」，但 familyId 不继承母体——变体是独立策略。
  assert.equal(identity1.parentId, "parent");
  assert.equal(identity1.familyId, "child_one", "无因子来源的变体用自己的 id 独立成家族，不进母体 family-a");
  assert.equal(identity2.familyId, "child_two", "兄弟变体各自独立，不共用母体家族");
  assert.equal(identity1.revision, 1, "独立家族从 revision 1 起算，不接母体的 3");
  assert.equal(identity2.revision, 1);
  assert.equal(first.status, "proposed");
  assert.equal(first.verdict, undefined, "母体成绩与淘汰状态不继承");
});

test("同源因子派生的版本仍共属一个 factor 家族（研究同源，不是母子归属）", () => {
  const parent = candidate({ id: "parent", familyId: "factor:f_a", revision: 3 });
  const proposal = { ...spec({ id: "child_same_factor", holdDays: 9 }), parentId: parent.id, seededFrom: ["f_a"], rationale: "同源因子迭代" };
  const identity = assignGenomeIdentity([parent], proposal);
  assert.equal(identity.parentId, "parent", "仍然记录来自母体");
  assert.equal(identity.familyId, "factor:f_a", "有相同因子来源时共属 factor 家族");
  assert.equal(identity.revision, 4, "同源家族内 revision 连续递增");
});

// ── 因子→策略融合 ──────────────────────────────────────────────

test("specFromFactor：因子表达式能在 spec 上下文编译 → 熔成种子 spec", () => {
  const r = specFromFactor({ id: "d60", name: "60日涨幅", expr: "d60", direction: -1, rationale: "中期反转" });
  assert.equal(r.ok, true);

  if (!r.ok) return;
  assert.equal(r.spec.id, "fused_d60");
  assert.deepEqual(r.spec.select, ["d60 < 0"]);
  assert.equal(r.spec.rankBy, "0 - (d60)");
  assert.equal(r.spec.pricing.shape, "spot");
});

test("specFromFactor：因子表达式含 spec 上下文没有的变量 → 不硬熔，返回原因", () => {
  const r = specFromFactor({ id: "vol", name: "量波", expr: "std20 / amp20", direction: -1, rationale: "x" });
  assert.equal(r.ok, false);
  if (r.ok) return;
  assert.match(r.reason, /spec 上下文没有的变量/);
});

// ── buildGenomePrompt 含已通过因子 ───────────────────────────────

test("buildGenomePrompt：带 passedFactors 时列出可融合的因子", () => {
  const ctx: GenomeContext = {
    factorTombstones: [],
    rejectedChallengers: [],
    deadSpecs: [],
    liveSpecs: [],
    gateLines: [],
    passedFactors: [
      { id: "d60", name: "60日涨幅", expr: "d60", direction: -1, rationale: "中期反转" },
      { id: "volShrink", name: "缩量", expr: "volShrink", direction: -1, rationale: "抛压衰竭" },
    ],
  };
  const prompt = buildGenomePrompt(ctx);
  assert.match(prompt, /已通过 6 关的因子/);
  assert.match(prompt, /d60/);
  assert.match(prompt, /volShrink/);
  assert.match(prompt, /融合/);
});

// ── 近亲 / 同家族封禁（spec 级，治「换汤不换药」）────────────────

test("signatureOverlap：相同选股结构重叠=1，不同变量<1", () => {
  const a = spec({ select: ["pe <= 18"], rankBy: "40 - pe" });
  const b = spec({ select: ["pe <= 20"], rankBy: "30 - pe" }); // 只换常数
  const c = spec({ select: ["pb < 2"], rankBy: "30 - pe" }); // 换变量
  assert.equal(signatureOverlap(specSignature(a), specSignature(b)), 1);
  assert.ok(signatureOverlap(specSignature(a), specSignature(c)) < 1);
});

test("isNearTwin：同结构只换常数的 spec 判近亲；换变量不算", () => {
  const existing = [spec({ id: "a", select: ["pe <= 18"], rankBy: "40 - pe" })];
  const twin = spec({ id: "b", select: ["pe <= 22"], rankBy: "50 - pe" });
  const fresh = spec({ id: "c", select: ["pb < 2"], rankBy: "50 - pe" });
  assert.equal(isNearTwin(twin, existing).twin, true);
  assert.equal(isNearTwin(fresh, existing).twin, false);
});

test("parseGenomeProposals：选股逻辑和已有 spec 近亲的提案直接拒", () => {  const existing = [candidate({ id: "a", select: ["pe <= 18"], rankBy: "40 - pe" })];
  const raw = JSON.stringify([
    // 只换常数 → 近亲
    { id: "bb", name: "SpecB", select: ["pe <= 22"], rankBy: "50 - pe", pricing: { shape: "spot" }, holdDays: 8, stopPct: 8, targetPct: 20, rationale: "和 A 一样只是换了常数阈值没有换思路" },
    // 换变量 → 接受
    { id: "cc", name: "SpecC", select: ["pb < 2"], rankBy: "50 - pe", pricing: { shape: "spot" }, holdDays: 8, stopPct: 8, targetPct: 20, rationale: "换了估值维度来选股，不是 A 的近亲" },
  ]);
  const { accepted, rejected } = parseGenomeProposals(raw, existing);
  assert.equal(accepted.length, 1, "只有换变量的 C 被接受");
  assert.equal(accepted[0].id, "cc");
  assert.equal(rejected.length, 1, "B 因近亲被拒");
  assert.match(rejected[0].reason, /近亲/);
});

test("parseGenomeProposals：同一批近亲候选互相去重", () => {
  const raw = JSON.stringify([
    { id: "aa", name: "SpecA", select: ["pe <= 18"], rankBy: "40 - pe", pricing: { shape: "spot" }, holdDays: 8, stopPct: 8, targetPct: 20, rationale: "第一份估值规则候选说明" },
    { id: "bb", name: "SpecB", select: ["pe <= 22"], rankBy: "50 - pe", pricing: { shape: "spot" }, holdDays: 8, stopPct: 8, targetPct: 20, rationale: "第二份只是阈值变化的近亲候选" },
  ]);
  const { accepted, rejected } = parseGenomeProposals(raw, []);
  assert.equal(accepted.length, 1);
  assert.equal(rejected.length, 1);
  assert.match(rejected[0]!.reason, /近亲/);
});

test("parseGenomeProposals：parentId 不能借用无关父版本绕过近亲检查", () => {
  const existing = [
    candidate({ id: "a", select: ["pe <= 18"], rankBy: "40 - pe" }),
    candidate({ id: "b", select: ["pb < 2"], rankBy: "pb" }),
  ];
  const raw = JSON.stringify([
    { id: "child", name: "Child", parentId: "b", select: ["pe <= 22"], rankBy: "50 - pe", pricing: { shape: "spot" }, holdDays: 8, stopPct: 8, targetPct: 20, rationale: "错误地借用无关父版本绕过近亲检查" },
  ]);
  const { accepted, rejected } = parseGenomeProposals(raw, existing);
  assert.equal(accepted.length, 0);
  assert.equal(rejected.length, 1);
  assert.match(rejected[0]!.reason, /近亲/);
});

test("parseGenomeProposals：任一选股条件无效时拒绝整条提案", () => {
  const existing = [candidate({ id: "parent", select: ["pe <= 18"], rankBy: "40 - pe" })];
  const raw = JSON.stringify([
    {
      id: "bad_expr",
      name: "Bad expression",
      parentId: "parent",
      select: ["pb >>> 2"],
      rankBy: "40 - pe",
      pricing: { shape: "spot" },
      holdDays: 8,
      stopPct: 8,
      targetPct: 20,
      rationale: "这条提案包含无法编译的选股条件，整条都应该拒绝",
    },
    {
      id: "bad_type",
      name: "Bad condition type",
      parentId: "parent",
      select: [null],
      rankBy: "40 - pe",
      pricing: { shape: "spot" },
      holdDays: 8,
      stopPct: 8,
      targetPct: 20,
      rationale: "选股条件不是字符串时，也应该拒绝整条提案",
    },
    {
      id: "valid_after_bad",
      name: "Valid child",
      parentId: "parent",
      select: ["pe <= 16"],
      rankBy: "40 - pe",
      pricing: { shape: "spot" },
      holdDays: 8,
      stopPct: 8,
      targetPct: 20,
      rationale: "前面的非法提案不能阻止后续合法父版本迭代进入候选队列",
    },
  ]);

  const { accepted, rejected } = parseGenomeProposals(raw, existing);
  assert.deepEqual(accepted.map((proposal) => proposal.id), ["valid_after_bad"]);
  assert.equal(rejected.length, 2);
  assert.match(rejected[0]!.reason, /选股条件不过编译/);
  assert.match(rejected[1]!.reason, /选股条件不过编译/);
});

test("可判性闸：用回测取不到的变量（inflow/ytd）的提案直接拒，并告诉它能用什么", () => {
  const raw = JSON.stringify([
    { id: "aa", name: "SpecA", select: ["inflow > 0"], rankBy: "40 - pe", pricing: { shape: "spot" }, holdDays: 8, stopPct: 8, targetPct: 20, rationale: "用了回测没有的主力净流入，这条永远判不了" },
    { id: "bb", name: "SpecB", select: ["pe <= 18"], rankBy: "40 - pe", pricing: { shape: "spot" }, holdDays: 8, stopPct: 8, targetPct: 20, rationale: "用回测取得到的变量，可以判" },
  ]);
  const { accepted, rejected } = parseGenomeProposals(raw, []);
  assert.equal(accepted.length, 1, "只有用可判变量的 B 被接受");
  assert.equal(accepted[0].id, "bb");
  assert.equal(rejected.length, 1);
  assert.match(rejected[0].reason, /inflow/);
  assert.match(rejected[0].reason, /永远判不了/);
  assert.match(rejected[0].reason, /只能用这些变量/, "拒的时候要说清能用什么");
});

test("buildGenomePrompt：告诉 AI 哪些变量回测能判（省得提一堆判不了的）", () => {
  const ctx: GenomeContext = {
    factorTombstones: [],
    rejectedChallengers: [],
    deadSpecs: [],
    liveSpecs: [],
    gateLines: [],
    passedFactors: [],
  };
  const prompt = buildGenomePrompt(ctx);
  assert.match(prompt, /只能用回测能判的变量/);
  assert.match(prompt, /不许用：inflow、ytd/);
});

test("溯源：AI 声明的 seededFrom 因子 id 要留住（非字符串的丢掉）", () => {
  const raw = JSON.stringify([
    { id: "cc", name: "SpecC", select: ["pe <= 18"], rankBy: "40 - pe", pricing: { shape: "spot" }, holdDays: 8, stopPct: 8, targetPct: 20, rationale: "用了已过 6 关的因子做选股条件", seededFrom: ["shrinkDays", 123, null] },
  ]);
  const { accepted, rejected } = parseGenomeProposals(raw, []);
  assert.equal(accepted.length, 1);
  assert.equal(rejected.length, 0);
  assert.deepEqual(accepted[0].seededFrom, ["shrinkDays"], "只留字符串 id，数字/null 丢掉");
});

test("溯源：没声明 seededFrom 就是没融合，不硬凑", () => {
  const raw = JSON.stringify([
    { id: "dd", name: "SpecD", select: ["pb <= 2"], rankBy: "pb", pricing: { shape: "spot" }, holdDays: 8, stopPct: 8, targetPct: 20, rationale: "没用任何已过 6 关的因子，纯新思路" },
  ]);
  const { accepted } = parseGenomeProposals(raw, []);
  assert.equal(accepted.length, 1);
  assert.equal(accepted[0].seededFrom, undefined, "没声明就不该有 seededFrom");
});

test("溯源：prompt 里要求 AI 声明用了哪些因子（不然页面接不上线）", () => {
  const ctx: GenomeContext = {
    factorTombstones: [], rejectedChallengers: [], deadSpecs: [], liveSpecs: [], gateLines: [],
    passedFactors: [{ id: "shrinkDays", name: "缩量天数", expr: "shrinkDays", direction: 1, rationale: "量能萎缩" }],
  };
  const prompt = buildGenomePrompt(ctx);
  assert.match(prompt, /seededFrom/);
  assert.match(prompt, /缩量天数/, "已过 6 关的因子要列进 prompt，AI 才知道能融哪个");
});

// ── 融合回退（2026-11-05 修：老代码只试队首一个）──────────────────

test("fusionFallback：队首熔不了时，后面能熔的因子照样顶上（老代码这里会整轮哑火）", () => {
  // 真实场景（11-05 实测 20 个 passed 因子）：队首若换成 largecap_shrink_days
  // （用了 shrinkDays，spec 上下文没有这个变量）→ 老代码直接 return，
  // 后面 6 个能熔的料全部白攒。
  const seeds = [
    { id: "largecap_shrink_days", name: "大市值缩量活跃", expr: "shrinkDays / log(floatCap)", direction: 1 as const, rationale: "缩量叠加大市值" },
    { id: "q_lcap", name: "大市值溢价", expr: "floatCap", direction: 1 as const, rationale: "大市值有溢价" },
    { id: "d10_largecap", name: "大盘10日动量", expr: "d10 * floatCap", direction: 1 as const, rationale: "动量叠大市值" },
  ];
  const r = fusionFallback(seeds, [], []);
  assert.equal(r.accepted.length, 2, "队首熔不了，后面两个能熔的都要顶上");
  assert.equal(r.accepted[0]!.seededFrom[0], "q_lcap");
  assert.equal(r.accepted[0]!.seededFromHow, "fusion");
  assert.equal(r.rejected.length, 1, "熔不了的那个要如实记一条，不静默跳过");
  assert.match(r.rejected[0]!.reason, /shrinkDays/, "拒绝理由要说清是哪个变量对不上");
});

test("fusionFallback：熔不了的因子留原因，不拿别的字段凑", () => {
  const r = fusionFallback(
    [{ id: "bad", name: "用了 rsi14", expr: "floatCap * rsi14", direction: 1, rationale: "超买叠大市值" }],
    [], [],
  );
  assert.equal(r.accepted.length, 0);
  assert.equal(r.rejected.length, 1);
  assert.match(r.rejected[0]!.reason, /rsi14/);
  assert.match(r.rejected[0]!.reason, /白名单|没有/);
});

test("fusionFallback：id 撞了 / 近亲了要分别说清，不硬顶", () => {
  const seed = { id: "q_lcap", name: "大市值溢价", expr: "floatCap", direction: 1 as const, rationale: "大市值有溢价" };
  const withExisting = [{
    id: "fused_q_lcap", name: "已有", status: "proposed" as const, since: "2026-11-05", source: "ai" as const,
    select: ["pe <= 18"], rankBy: "pe", pricing: { shape: "spot" as const }, holdDays: 8, stopPct: 8, targetPct: 20,
  }] as GenomeCandidate[];
  const r = fusionFallback([seed], withExisting, []);
  assert.equal(r.accepted.length, 0);
  assert.match(r.rejected[0]!.reason, /id 已存在/);
});

test("fusionFallback：空种子不产出，也不编理由", () => {
  const r = fusionFallback([], [], []);
  assert.deepEqual(r, { accepted: [], rejected: [] });
});

test("融合回退的 prompt 把 20 个 passed 因子全列给 AI（AI 可以自己翻译变量）", () => {
  const passed = Array.from({ length: 20 }, (_, i) => ({
    id: `f${i}`, name: `因子${i}`, expr: "d10 * floatCap", direction: 1 as const, rationale: "动量叠大市值",
  }));
  const ctx: GenomeContext = {
    factorTombstones: [], rejectedChallengers: [], deadSpecs: [], liveSpecs: [], gateLines: [], passedFactors: passed,
  };
  const p = buildGenomePrompt(ctx);
  assert.equal(passed.filter((f) => p.includes(f.id)).length, 20);
  assert.match(p, /seededFrom/);
});

test("融合 prompt 说清「因子变量 ≠ spec 变量」，并列出能直用的同名变量", () => {
  // 11-05 实测：20 个 passed 因子里 14 个用了 shrinkDays / rsi14 / rangePos20
  // 这类因子层变量，spec 上下文根本没有。prompt 不说明，AI 会直接把 expr
  // 抄进 select → 编译器拒 → 白提一轮，还看不出为什么。
  const ctx: GenomeContext = {
    factorTombstones: [], rejectedChallengers: [], deadSpecs: [], liveSpecs: [], gateLines: [],
    passedFactors: [{ id: "mom10_shrinkdays", name: "缩量整理的10日动量", expr: "d10 * (1 + shrinkDays)", direction: 1, rationale: "缩量后动量延续" }],
  };
  const p = buildGenomePrompt(ctx);
  assert.match(p, /两套白名单/);
  assert.match(p, /shrinkDays/);
  assert.match(p, /d10/, "能直用的同名变量要列出来");
  assert.match(p, /不许拿一个不相干的变量凑数/);
});

// ── 2026-12-18 近亲判定加严（agent-12 复核发现的绕过路径）────────────
test("要求5：parentId 指向最强近亲，也不能豁免其它 ≥0.6 的近亲", () => {
  // 既有 a / b 都与新提案近亲（签名重叠 ≥0.6）。提案把最强的 a 写成 parentId，
  // 旧逻辑只看 a 就放行；加严后还要查 b，b 是真近亲 → 必须拒。
  const existing = [
    candidate({ id: "a", select: ["pe <= 18"], rankBy: "40 - pe" }),
    candidate({ id: "b", select: ["pe <= 19"], rankBy: "41 - pe" }),
  ];
  const raw = JSON.stringify([{
    id: "child", name: "Child", parentId: "a",
    select: ["pe <= 20"], rankBy: "50 - pe",
    pricing: { shape: "spot" }, holdDays: 8, stopPct: 8, targetPct: 20,
    rationale: "只把最强近亲写成父版本，试图绕过对其它近亲的检查",
  }]);
  const { accepted, rejected } = parseGenomeProposals(raw, existing);
  assert.equal(accepted.length, 0, "其它近亲仍要检查，不能靠 parentId 豁免");
  assert.match(rejected[0]!.reason, /近亲/);
});

test("要求5：同规则换因子来源（无实质扩展）也拒，不再当独立策略", () => {
  const single = {
    id: "fusion_single", name: "融合基准", select: ["pe <= 18"], rankBy: "40 - pe",
    pricing: { shape: "spot" }, holdDays: 8, stopPct: 8, targetPct: 20,
    rationale: "基础规则，用于近亲判定测试的合法提案", seededFrom: ["f_a"], seededFromHow: "fusion",
  };
  const sameRuleOtherFactor = { ...single, id: "fusion_other", rationale: "只换因子来源、规则完全没变，不能再当独立策略", seededFrom: ["f_b"] };
  const { accepted, rejected } = parseGenomeProposals(
    JSON.stringify([single, sameRuleOtherFactor]), [], [], ["f_a", "f_b"],
  );
  assert.deepEqual(accepted.map((p) => p.id), ["fusion_single"]);
  assert.ok(rejected.some((r) => /近亲|完全相同/.test(r.reason)));
});

test("要求5：因子集合不是真超集（丢了因子）不算扩展豁免", () => {
  const base = {
    id: "base", name: "base", select: ["pe <= 18", "pb <= 2"], rankBy: "40 - pe",
    pricing: { shape: "spot" }, holdDays: 8, stopPct: 8, targetPct: 20,
    rationale: "双因子基线的合法提案，用于超集扩展测试", seededFrom: ["f_a", "f_b"], seededFromHow: "fusion",
  };
  // 新提案：数量多了，但丢了 f_b（不是真超集）→ 不能豁免
  const notSuperset = {
    ...base, id: "not_superset", select: ["pe <= 18", "pb <= 2", "d20 > 0"],
    rankBy: "(40 - pe) + (d20)", seededFrom: ["f_a", "f_c", "f_d"],
    rationale: "因子集合更大了但丢了 f_b，不是真超集，不能豁免",
  };
  const { accepted } = parseGenomeProposals(
    JSON.stringify([base, notSuperset]), [], [], ["f_a", "f_b", "f_c", "f_d"],
  );
  assert.deepEqual(accepted.map((p) => p.id), ["base"], "非真超集的新增不能算扩展");
});
