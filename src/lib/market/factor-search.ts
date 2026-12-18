/**
 * 因子→策略「组合搜索」——不依赖 AI，纯代码把已过 6 关的因子翻译成 spec 候选。
 *
 * 为什么要有它（2026-12-16）：
 *   因子层 6 关过了 9 个 passed 因子，但「因子 → 能赚钱的策略」这一步一直缺。
 *   历史结论：直接熔「因子表达式 > 0」的 spec 全部 clusterT ≤ 0（横截面 IC 活不过成本）。
 *   2026-12-15 手工把 largecap_shrink_days 翻译成 spec（用 spec 白名单里能判的变量
 *   换掉 spec 上下文没有的变量，如 shrinkDays → turnover、distHigh20 → d20）并做阈值
 *   网格搜索，跑出了 t=2.53、胜率 52.2%、超额 +1.29pp 的通过候选。
 *   本模块把那条手工路径固化成可重复跑的代码：新因子过 6 关 → 自动生成 spec 网格 →
 *   交给 strategy-verdict 跑全池回测判决。
 *
 * 铁律：
 *   - 只用 SPEC_JUDGEABLE_VARS 里回测能判的变量（用别的会被回测拒跑/永远 0 笔）。
 *   - 不碰判决门槛（|t|≥2 + 前后同向 + 超额>0，在 genome-verdict.ts 写死）。
 *   - 近亲检测与 id 去重走 strategy-genome 的现有实现，不另造一套。
 *   - 幂等：同一因子重复跑不会重复写入同一批候选。
 */

import { assignGenomeIdentity, isNearTwin, parseGenomeProposals, readGenome, ruleFingerprint, specSignature, type GenomeCandidate, type GenomeProposal } from "./strategy-genome.ts";
import { compileSpecExpr } from "./factor-expr.ts";
import type { StrategySpec } from "./strategies.ts";

/** 已过 6 关的因子（与 factor-queue 的 QueueEntry 兼容的最小子集）。 */
export type PassedFactor = {
  id: string;
  name: string;
  expr: string;
  direction: 1 | -1;
  rationale?: string;
};

export type SearchOpts = {
  /** 是否真的写进 strategy-genome.json（默认 false = 只出预览）。 */
  write?: boolean;
  /** 网格候选 id 前缀（默认 "fs-"）。 */
  prefix?: string;
  /** 单因子阈值网格最多生成多少个候选（防爆量，默认 40）。 */
  maxCandidates?: number;
  /**
   * 是否同时生成受控 pair/triple 组合（默认 false = 单因子阈值网格，保持旧默认行为）。
   * 组合模式必须显式传 true 才开启——这是 opt-in 闸：组合是「多因子拼接」的新东西，
   * 默认打开会让每日自动跑批悄悄多出一批组合候选、改掉现有单因子搜索的可预期性。
   */
  combinations?: boolean;
  /** 最多接受的 pair 组合数（默认 12）。 */
  maxPairs?: number;
  /** 最多接受的 triple 组合数（默认 6）。 */
  maxTriples?: number;
  /** 每个因子最多参与多少个组合候选（默认 3）。 */
  maxPerFamily?: number;
  /** 组合最多接受数（默认 40）。 */
  maxAcceptedCombinations?: number;
  /** 组合生成尝试上限（默认 40，包含被拒绝的尝试）。 */
  maxCombinationCandidates?: number;
};

/** 短哈希（6 位，稳定、无需 crypto）：用于 id 唯一化。 */
function hash6(s: string): string {
  let h = 2166136261;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 16777619) >>> 0;
  }
  return h.toString(36).padStart(6, "0").slice(0, 6);
}

export type SearchResult = {
  /** 通过校验、会进 genome 的候选。 */
  accepted: GenomeProposal[];
  /** 被校验拒绝的（附原因）。 */
  rejected: { id: string; reason: string }[];
  /** 每个因子是否被成功翻译成 spec 模板（false = 这个因子没法用可判变量表达）。 */
  perFactor: { factorId: string; translated: boolean; templateId?: string }[];
  counts?: {
    generated: number;
    rejected: number;
    accepted: number;
    combinationGenerated?: number;
    combinationAccepted?: number;
    pairAccepted?: number;
    tripleAccepted?: number;
  };
};

export type CombinationSearchOpts = {
  /** 最多接受的 pair 候选数。 */
  maxPairs?: number;
  /** 最多接受的 triple 候选数。只从已通过预筛的 pair 扩展。 */
  maxTriples?: number;
  /** 每个因子最多参与多少个组合候选。 */
  maxPerFamily?: number;
  /** pair + triple 最多接受数。 */
  maxAccepted?: number;
  /** 组合生成尝试上限（包含被拒绝的尝试，防计算爆炸）。 */
  maxGenerated?: number;
  /** 已存在的规则：用于跨单因子/历史候选的规则级去重。 */
  existing?: readonly StrategySpec[];
  /** 组合候选 id 前缀（默认 "fs-"）。 */
  prefix?: string;
};

export type CombinationSearchResult = {
  proposals: GenomeProposal[];
  generated: number;
  rejected: { id: string; reason: string }[];
  accepted: number;
  pairAccepted: number;
  tripleAccepted: number;
};

type TranslatedFactor = { factor: PassedFactor; template: { select: string[]; rankBy: string } };

const COMBINATION_GENERATION_BUDGET = 40;

function asRuleSpec(id: string, template: { select: string[]; rankBy: string }): StrategySpec {
  return {
    id,
    name: id,
    select: template.select,
    rankBy: template.rankBy,
    pricing: { shape: "spot" },
    holdDays: 12,
    stopPct: 7,
    targetPct: 18,
    source: "manual",
  };
}

function combinationProposal(
  factors: TranslatedFactor[],
  kind: "pair" | "triple",
  prefix: string,
): GenomeProposal {
  const sorted = [...factors].sort((a, b) => a.factor.id.localeCompare(b.factor.id));
  const factorIds = sorted.map(({ factor }) => factor.id);
  const select = [...new Set(sorted.flatMap(({ template }) => template.select.map((condition) => condition.trim())))].sort();
  const rankBy = sorted.map(({ template }) => `(${template.rankBy.trim()})`).join(" + ");
  const rule = asRuleSpec("combo-rule", { select, rankBy });
  const id = `${prefix}${kind}-${hash6(`${factorIds.join("+")}|${ruleFingerprint(rule)}`)}`.slice(0, 31);
  const names = sorted.map(({ factor }) => factor.name).join(" × ");
  return {
    ...rule,
    id,
    name: `${names}·${kind}`,
    rationale: `受控${kind === "pair" ? "双因子" : "三因子"}组合：${names}；仅合并各因子的可判选股条件与排序表达式，不展开阈值网格。`,
    seededFrom: factorIds,
    seededFromHow: "fusion",
  };
}

/**
 * 组合中的每个因子都必须贡献至少一个其他因子没有的规则 token，
 * 防止“多挂一个因子 id、规则完全被覆盖”的伪组合。
 */
function combinationAddsNewToken(factors: TranslatedFactor[]): boolean {
  const signatures = factors.map(({ factor, template }) => new Set(specSignature(asRuleSpec(`seed-${factor.id}`, template))));
  for (let i = 0; i < signatures.length; i += 1) {
    const others = new Set<string>();
    signatures.forEach((signature, j) => {
      if (j !== i) for (const token of signature) others.add(token);
    });
    if (![...signatures[i]].some((token) => !others.has(token))) return false;
  }
  return true;
}

/**
 * 生成受控 pair/triple 候选。
 *
 * 组合只合并已通过且能翻译到 spec 变量的因子模板，不做因子网格的笛卡尔积。
 * pair 预筛通过后才允许扩展 triple；规则级 fingerprint 和严格近亲检查跨因子集合生效。
 */
export function generateFactorCombinations(
  passed: PassedFactor[],
  opts: CombinationSearchOpts = {},
): CombinationSearchResult {
  const maxPairs = Math.max(0, Math.floor(opts.maxPairs ?? 12));
  const maxTriples = Math.max(0, Math.floor(opts.maxTriples ?? 6));
  const maxPerFamily = Math.max(1, Math.floor(opts.maxPerFamily ?? 3));
  const maxAccepted = Math.max(0, Math.floor(opts.maxAccepted ?? COMBINATION_GENERATION_BUDGET));
  const generationBudget = Math.max(0, Math.floor(opts.maxGenerated ?? COMBINATION_GENERATION_BUDGET));
  const prefix = opts.prefix ?? "fs-";
  const rejected: CombinationSearchResult["rejected"] = [];
  const translated: TranslatedFactor[] = [];
  const seenFactorIds = new Set<string>();
  const seenTemplateRules = new Set<string>();

  for (const raw of passed) {
    const factor = { ...raw, id: `${raw.id ?? ""}`.trim() };
    if (!factor.id) {
      rejected.push({ id: "?", reason: "因子 id 为空" });
      continue;
    }
    if (seenFactorIds.has(factor.id)) {
      rejected.push({ id: factor.id, reason: "重复因子 id，组合搜索只保留第一份" });
      continue;
    }
    seenFactorIds.add(factor.id);
    const template = translateFactor(factor);
    if (!template) {
      rejected.push({ id: factor.id, reason: "因子无法翻译为可判策略条件" });
      continue;
    }
    const templateRule = ruleFingerprint(asRuleSpec(`seed-${factor.id}`, template));
    if (seenTemplateRules.has(templateRule)) {
      rejected.push({ id: factor.id, reason: "因子翻译后的规则与已有因子重复，跳过冗余组合" });
      continue;
    }
    seenTemplateRules.add(templateRule);
    translated.push({ factor, template });
  }
  translated.sort((a, b) => a.factor.id.localeCompare(b.factor.id) || a.factor.name.localeCompare(b.factor.name));

  const proposals: GenomeProposal[] = [];
  const acceptedRows: { kind: "pair" | "triple"; spec: StrategySpec }[] = [];
  const seenRules = new Set((opts.existing ?? []).map((spec) => ruleFingerprint(spec)));
  const seenFactorSets = new Set<string>();
  const familyCounts = new Map<string, number>();
  let generated = 0;
  let pairAccepted = 0;
  let tripleAccepted = 0;

  const accept = (factors: TranslatedFactor[], kind: "pair" | "triple"): boolean => {
    if (generated >= generationBudget || proposals.length >= maxAccepted) return false;
    generated += 1;
    const factorIds = factors.map(({ factor }) => factor.id).sort();
    const factorSet = factorIds.join("+");
    const proposal = combinationProposal(factors, kind, prefix);
    const rule = ruleFingerprint(proposal);
    if (seenFactorSets.has(factorSet)) {
      rejected.push({ id: proposal.id, reason: "重复因子集合" });
      return false;
    }
    if (!combinationAddsNewToken(factors)) {
      rejected.push({ id: proposal.id, reason: "组合中存在不增加新选股/排序条件的冗余因子" });
      return false;
    }
    if (seenRules.has(rule)) {
      rejected.push({ id: proposal.id, reason: "规则 fingerprint 重复，跨因子集合也不重复生成" });
      return false;
    }
    // 只与同复杂度的已接受组合比较近亲；三因子是在合格 pair 上扩展的，
    // 单纯多加一条条件不应因为天然共享 pair 条件而让所有 triple 归零。
    const twin = isNearTwin(proposal, acceptedRows.filter((row) => row.kind === kind).map((row) => row.spec));
    if (twin.twin) {
      rejected.push({ id: proposal.id, reason: `与组合「${twin.withId ?? "?"}」近亲，跨因子集合不放行` });
      return false;
    }
    if (factorIds.some((id) => (familyCounts.get(id) ?? 0) >= maxPerFamily)) {
      rejected.push({ id: proposal.id, reason: `因子参与次数达到 maxPerFamily=${maxPerFamily}` });
      return false;
    }
    seenFactorSets.add(factorSet);
    seenRules.add(rule);
    proposals.push(proposal);
    acceptedRows.push({ kind, spec: proposal });
    for (const id of factorIds) familyCounts.set(id, (familyCounts.get(id) ?? 0) + 1);
    if (kind === "pair") pairAccepted += 1;
    else tripleAccepted += 1;
    return true;
  };

  const qualifiedPairs: [TranslatedFactor, TranslatedFactor][] = [];
  for (let i = 0; i < translated.length && pairAccepted < maxPairs && generated < generationBudget && proposals.length < maxAccepted; i += 1) {
    for (let j = i + 1; j < translated.length && pairAccepted < maxPairs && generated < generationBudget && proposals.length < maxAccepted; j += 1) {
      const pair: [TranslatedFactor, TranslatedFactor] = [translated[i], translated[j]];
      if (accept(pair, "pair")) qualifiedPairs.push(pair);
    }
  }

  for (const pair of qualifiedPairs) {
    if (tripleAccepted >= maxTriples || generated >= generationBudget || proposals.length >= maxAccepted) break;
    const pairIds = new Set(pair.map(({ factor }) => factor.id));
    const lastId = pair[pair.length - 1].factor.id;
    for (const third of translated) {
      if (tripleAccepted >= maxTriples || generated >= generationBudget || proposals.length >= maxAccepted) break;
      if (pairIds.has(third.factor.id) || third.factor.id.localeCompare(lastId) <= 0) continue;
      accept([...pair, third], "triple");
    }
  }

  return { proposals, generated, rejected, accepted: proposals.length, pairAccepted, tripleAccepted };
}

/** 给一批因子网格候选分配连续 revision；同一 factorIds 组合始终只占一个家族。 */
export function materializeFactorSearchCandidates(
  existing: GenomeCandidate[],
  proposals: GenomeProposal[],
  factors: PassedFactor[],
  since: string,
): GenomeCandidate[] {
  const additions: GenomeCandidate[] = [];
  const names = new Map(factors.map((factor) => [factor.id, factor.name]));
  for (const proposal of proposals) {
    additions.push({
      ...proposal,
      ...assignGenomeIdentity([...existing, ...additions], proposal),
      status: "proposed",
      since,
      source: "manual",
      note: `因子→策略搜索（2026-12-16）：${proposal.rationale}`,
      seededFactors: {
        factorIds: proposal.seededFrom ?? [],
        factorNames: (proposal.seededFrom ?? []).map((id) => names.get(id) ?? id),
        how: "fusion",
      },
    } as GenomeCandidate);
  }
  return additions;
}

/**
 * 因子 → spec 模板。
 *
 * 因子层的表达式变量（shrinkDays / rsi14 / distHigh20 / volCompress / marginBuy…）
 * 在 spec 上下文里不存在。这里按「经济含义」把它们翻译成 spec 白名单里能判的变量：
 *   shrinkDays（缩量天数少=活跃）       → turnover 低（换手率）         — 同向
 *   rsi14（超卖）                      → d60 跌幅 + d20 走弱
 *   distHigh20（远离高点）             → d20 跌幅
 *   volCompress（波动压缩）            → amp 低
 *   marginBuy（融资净买）              → 无同名可判变量 → 放弃翻译
 *
 * 翻译不出（factor 用到 spec 完全没有对应经济含义的变量）就返回 null：宁可不错配，
 * 不拿不相干的变量凑数（那会把「翻译不了」伪装成「测了没效果」）。
 */
export function translateFactor(f: PassedFactor): { select: string[]; rankBy: string } | null {
  const id = `${f.id ?? ""}`;
  const expr = `${f.expr ?? ""}`;
  // 因子表达式本身能直接在 spec 编译 → 直接用表达式（最忠实，不翻译）。
  try {
    compileSpecExpr(f.direction === 1 ? `${expr} > 0` : `${expr} < 0`);
    return {
      select: [f.direction === 1 ? `${expr} > 0` : `${expr} < 0`],
      rankBy: f.direction === 1 ? expr : `0 - (${expr})`,
    };
  } catch {
    /* 含 spec 没有的变量 → 走翻译 */
  }
  const t = `${id} ${expr} ${f.name ?? ""}`.toLowerCase();
  // 每个因子用「它自己的经济含义」翻译，不复用同一套锚。
  // 缩量活跃 → 低换手 + 量比（活跃的另一面）
  // 低位活跃反转（expr 里也含 shrinkDays，必须先于 /shrink/ 判，否则被抢走）
  if (/low_active/.test(t)) {
    return { select: ["d20 <= -5", "amp >= 3"], rankBy: "0 - d20" };
  }
  if (/shrink/.test(t)) {
    return { select: ["turnover <= 2", "volRatio >= 1"], rankBy: "volRatio - turnover" };
  }
  // RSI 超卖修复 → 跌深 + 短期走弱（反转）
  if (/low_rsi|rsi.*low|超卖/.test(t)) {
    return { select: ["d60 <= -10", "d20 <= -3"], rankBy: "0 - d60" };
  }
  // RSI 高（强势） → 中期动量双正
  if (/high_rsi|rsi.*high|强势/.test(t)) {
    return { select: ["d20 >= 5", "d60 >= 8"], rankBy: "d20 + d60" };
  }
  // 量比确认（大市值放量） → 量比高
  if (/volratio/.test(t)) {
    return { select: ["volRatio >= 1.5"], rankBy: "volRatio" };
  }
  // 波动压缩 → 振幅低
  if (/volcompress|compress/.test(t)) {
    return { select: ["amp <= 3"], rankBy: "0 - amp" };
  }
  // 融资净买：spec 没有 marginBuy 等价变量 → 诚实放弃
  return null;
}

/**
 * 从一个因子模板生成阈值网格（小、确定、可复现）。
 *
 * 「组合搜索」= 因子的经济含义（一条 select 条件） × 阈值扫描 × 组合维度。
 * 不从「同一条件换常数」里生成——那样会被近亲封禁拒掉（历史：换常数 = 换汤不换药）。
 * 这里把「阈值」当变量，把「维度」当组合：turnover / d20 / chg / volRatio / amp
 * 各取 2~3 个代表值，两两组合；每个候选都带因子自己的那条语义条件做锚。
 */
export function gridOf(
  f: PassedFactor,
  template: { select: string[]; rankBy: string },
): { select: string[]; rankBy: string }[] {
  const out: { select: string[]; rankBy: string }[] = [];
  const anchor = template.select;
  // 从锚条件本身抽阈值做网格（不再额外加 floatCap/d20/chg 组合——那会让所有因子撞同一签名被近亲拒）
  for (const cond of anchor) {
    const m = cond.match(/^([a-zA-Z_]+)\s*(<=|>=|<|>)\s*(-?\d+(?:\.\d+)?)$/);
    if (!m) { out.push({ select: anchor, rankBy: template.rankBy }); continue; }
    const [, varName, op, numStr] = m;
    const base = Number(numStr);
    const deltas = op === "<=" || op === ">=" ? [-1, 0, 1] : [-1, 0, 1];
    for (const d of deltas) {
      const v = base + d;
      // 低换手 / 低振幅这类「越小越严」的：<= 时取更小值叫更严，不另做区别，全部枚举
      const newCond = `${varName} ${op} ${v}`;
      out.push({
        select: anchor.map((x) => (x === cond ? newCond : x)),
        rankBy: template.rankBy,
      });
    }
  }
  return [...new Map(out.map((g) => [g.select.join("&"), g])).values()];
}

/**
 * 扫全部 passed 因子 → 生成候选 → 过 strategy-genome 的校验（id/近亲/可判性）。
 *
 * 不写盘时是纯函数（只读 genome 做近亲比对）；write=true 才落到 strategy-genome.json。
 */
export async function searchFromFactors(
  passed: PassedFactor[],
  opts: SearchOpts = {},
): Promise<{ result: SearchResult; wrote: boolean }> {
  const prefix = opts.prefix ?? "fs-";
  const max = opts.maxCandidates ?? 40;
  const genome = await readGenome();
  const existing = genome.list.filter((c): c is GenomeCandidate => !!c);
  const perFactor: SearchResult["perFactor"] = [];
  const proposals: GenomeProposal[] = [];

  for (const f of passed) {
    const template = translateFactor(f);
    if (!template) {
      perFactor.push({ factorId: f.id, translated: false });
      continue;
    }
    perFactor.push({ factorId: f.id, translated: true });
    const grid = gridOf(f, template);
    for (const g of grid) {
      if (proposals.length >= max) break;
      proposals.push({
        source: "manual",
        // id 规范：小写开头、≤32 字符（strategy-genome 的 ID_RE）。
        // id 唯一化：因子名 + select 条件短哈希（同一因子不同网格不再撞 id）
        id: `${prefix}${f.id}`.replace(/[^a-z0-9_-]/gi, "").toLowerCase().slice(0, 22) + "-" + hash6(g.select.join("&")), 
        name: `${f.name}·网格`,
        select: g.select,
        rankBy: g.rankBy,
        pricing: { shape: "spot" },
        holdDays: 12,
        stopPct: 7,
        targetPct: 18,
        rationale: `因子→策略搜索（2026-12-16）：由已过 6 关因子「${f.name}」(${f.id}) 按经济含义翻译成可判 spec，阈值网格扫描。`,
        seededFrom: [f.id],
        seededFromHow: "fusion",
      });
    }
    if (proposals.length >= max) break;
  }

  // 受控 pair/triple 组合：只从 passed 因子生成，独立预算。
  // opt-in（2026-12-18）：默认关闭，只有显式 combinations: true 才生成组合——
  // 保持单因子网格的默认行为不变，组合模式不悄悄改变每日自动跑批的输出。
  const combination = opts.combinations !== true
    ? null
    : generateFactorCombinations(passed, {
        maxPairs: opts.maxPairs,
        maxTriples: opts.maxTriples,
        maxPerFamily: opts.maxPerFamily,
        maxAccepted: opts.maxAcceptedCombinations,
        maxGenerated: opts.maxCombinationCandidates,
        existing,
        prefix,
      });
  const allProposals = [...proposals, ...(combination?.proposals ?? [])];

  // 走 genome 现有校验（id 规范 / 表达式编译 / 可判性 / 近亲 / 范围）。
  const check = parseGenomeProposals(JSON.stringify(allProposals), existing, [], passed.map((factor) => factor.id));
  const accepted = check.accepted;
  const rejected = [
    ...(combination?.rejected ?? []),
    ...check.rejected.map((r) => ({
      id: (r.proposal as { id?: string })?.id ?? "?",
      reason: r.reason,
    })),
  ];

  let wrote = false;
  if (opts.write && accepted.length > 0) {
    const today = new Date().toISOString().slice(0, 10);
    const { writeGenome } = await import("./strategy-genome.ts");
    const additions = materializeFactorSearchCandidates(existing, accepted, passed, today);
    await writeGenome({
      list: [
        ...genome.list,
        ...additions,
      ],
    });
    wrote = true;
  }
  return {
    result: {
      accepted,
      rejected,
      perFactor,
      counts: {
        generated: proposals.length + (combination?.generated ?? 0),
        rejected: rejected.length,
        accepted: accepted.length,
        combinationGenerated: combination?.generated ?? 0,
        combinationAccepted: accepted.filter((p) => (p.seededFrom?.length ?? 0) >= 2).length,
        pairAccepted: accepted.filter((p) => p.seededFrom?.length === 2).length,
        tripleAccepted: accepted.filter((p) => p.seededFrom?.length === 3).length,
      },
    },
    wrote,
  };
}
