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

import { parseGenomeProposals, readGenome, type GenomeCandidate, type GenomeProposal } from "./strategy-genome.ts";
import { compileSpecExpr } from "./factor-expr.ts";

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
  /** 最多生成多少个网格候选（防爆量，默认 40）。 */
  maxCandidates?: number;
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
};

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
      });
    }
    if (proposals.length >= max) break;
  }

  // 走 genome 现有校验（id 规范 / 表达式编译 / 可判性 / 近亲 / 范围）。
  const check = parseGenomeProposals(JSON.stringify(proposals), existing);
  const accepted = check.accepted;
  const rejected = check.rejected.map((r) => ({
    id: (r.proposal as { id?: string })?.id ?? "?",
    reason: r.reason,
  }));

  let wrote = false;
  if (opts.write && accepted.length > 0) {
    const today = new Date().toISOString().slice(0, 10);
    const { writeGenome } = await import("./strategy-genome.ts");
    await writeGenome({
      list: [
        ...genome.list,
        ...accepted.map((a) => ({
          ...a,
          status: "proposed" as const,
          since: today,
          source: "manual" as const,
          note: `因子→策略搜索（2026-12-16）：${a.rationale}`,
          seededFactors: {
            factorIds: a.seededFrom ?? [],
            factorNames: (a.seededFrom ?? []).map((id) => passed.find((p) => p.id === id)?.name ?? id),
            how: "fusion" as const,
          },
        })),
      ],
    });
    wrote = true;
  }
  return { result: { accepted, rejected, perFactor }, wrote };
}
