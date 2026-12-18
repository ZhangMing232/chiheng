/**
 * 这个文件是干什么的：
 * 把「回测判决」写回策略基因组文件（data/strategy-genome.json）——**判决回写**。
 *
 * 为什么必须有它（这是整条轨道最后一块拼图）：
 * GenomeStatus 里有 "promoted" / "rejected" / "tombstone" 三个状态，但如果**没有任何东西
 * 去写它们**，这个文件就只会长不会收：AI 提一批 spec → 永远停在 "proposed" → 没人判 →
 * 没人知道哪套死了 → 近亲封禁学不到「什么死过」→ 下一轮照提一样的。
 * 轨道变成只进不出的队列。所以判决必须落盘，死的要变成墓碑，活的要能上线。
 *
 * 你需要知道的（纪律）：
 * 1. **判决门槛就是白皮书 §4 那条**：`design/STRATEGY-GEN2.md` §4 写死了「对应回测 |t| ≥ 2，
 *    或实盘挑战者转正」才准进选股条件。这里照抄：聚类 |t| ≥ 2 **且**前后同向，
 *    两道都过才算站住。**信噪比不是逐笔 t**——同一天平仓的票共享当天 beta，
 *    逐笔 t 能虚高 5~7 倍（10-28 已量到）。
 * 2. **样本不够不是判决**。只有 20 笔、或者回测没跑成，都只是「还没结论」，
 *    状态留在 "testing"，不许按「没结论 = 死了」处理。
 * 3. **纯函数**，不碰 fs。落盘由调用方（scripts/strategy-verdict.ts）做。
 */

import type { GenomeCandidate, GenomeStatus } from "./strategy-genome.ts";

/** 回测 dump 里的逐笔明细（只用到这几个字段）。 */
export type VerdictTrade = { ret?: number; bench?: number; exitDate?: string };

/**
 * 逐笔超额（ret - bench）按平仓日聚类的稳健 t。
 *
 * 为什么必须聚类：同一天平仓的票共享当天市场 beta，不是独立观测。逐笔 t 会把
 * 126 个交易日的 350 笔当成 350 个独立样本，t 能虚高（11-05 实测：基因组候选
 * 逐笔 t +1.27，信噪比 +0.72）。
 *
 * **口径和 scripts/cluster-t.py 完全一致**（同样的 G/(G-1) 小样本修正、同样的 N² 分母），
 * 已用 11-05 的真实 dump 交叉校验：中期反转 JS −0.98 / python −0.98；
 * 基因组候选 JS +0.72 / python +0.72。谁改了这里的公式，cluster-t.py 那边也得跟着复核。
 *
 * ⚠️ **退化样本必须报 null，不能报一个离谱的大数**。如果所有笔的超额几乎完全相同
 * （浮点残差让方差 ≈1e-37 而不是 0），直接代公式会算出 t ≈ 1e16 —— 一个「巨额通过」
 * 的假象。这里显式判「退化」并返回 null（= 算不出来 = 不是判决）。
 * 11-05 修：老的 JS 版（strategy-verdict.ts 内联那份）在这种样本上就出过 5.76e15。
 */
export function clusterTOf(
  trades: VerdictTrade[],
): { clusterT: number | null; excess: number; n: number; days: number; tIid: number | null } | null {
  const usable = trades.filter((t) => typeof t.ret === "number" && typeof t.bench === "number");
  if (usable.length < 2) return null;
  const exc = usable.map((t) => (t.ret as number) - (t.bench as number));
  const n = exc.length;
  const mean = exc.reduce((s, v) => s + v, 0) / n;

  // 逐笔 t（假设独立）——cluster-t.py 也算这个，用来对比聚类前后差多少。
  const varIid = exc.reduce((s, x) => s + (x - mean) ** 2, 0) / (n - 1);
  const tIid = varIid > 0 ? mean / Math.sqrt(varIid / n) : null;

  // 按平仓日聚类
  const byDay = new Map<string, number[]>();
  for (let i = 0; i < n; i += 1) {
    const d = usable[i].exitDate ?? "";
    const list = byDay.get(d);
    if (list) list.push(exc[i]);
    else byDay.set(d, [exc[i]]);
  }
  const g = byDay.size;
  // 未知日期仍作为一个统计簇参与稳健方差，但不能冒充一个已知平仓日满足覆盖门槛。
  const days = new Set(usable.map((trade) => trade.exitDate).filter((day): day is string => Boolean(day))).size;
  // 全部同一天平仓 = 只有 1 个簇，簇稳健方差估不出来（cluster-t.py 返回 nan）。
  if (g < 2) return { clusterT: null, excess: mean, n, days, tIid };

  // 退化检测：所有超额几乎完全相同 → 方差在数值上是 0，代公式会炸出假的大 t。
  const maxDev = exc.reduce((m, x) => Math.max(m, Math.abs(x - mean)), 0);
  const scale = Math.max(Math.abs(mean), 1e-12);
  if (maxDev <= scale * 1e-12) {
    return { clusterT: null, excess: mean, n, days, tIid };
  }

  // meat = Σ_g (Σ_{i∈g} (e_i - mean))²
  let meat = 0;
  for (const list of byDay.values()) {
    const s = list.reduce((a, e) => a + (e - mean), 0);
    meat += s * s;
  }
  // K=1 → (N-1)/(N-K) = 1，写出来是提醒别漏了小样本修正那一项（和 cluster-t.py 同款）
  const small = (n - 1) / (n - 1);
  const vClu = ((g / (g - 1)) * small * meat) / (n * n);
  const clusterT = vClu > 0 ? mean / Math.sqrt(vClu) : null;
  return { clusterT, excess: mean, n, days, tIid };
}

/**
 * 前后半段方向是否同向（先算每个平仓日的平均超额，再按平仓日切半）。
 * 同日交易共享市场冲击，必须整体留在同一半；日期缺失的交易共用一个未知日期簇。
 * null = 算不出来（有效平仓日太少）——**null 不等于「前后不同向」**，判决时区别对待。
 */
export function halvesMeanExcessOf(trades: VerdictTrade[]): { first: number; second: number } | null {
  const excessByDay = new Map<string, number[]>();
  for (const trade of trades) {
    if (typeof trade.ret !== "number" || typeof trade.bench !== "number") continue;
    const day = trade.exitDate ?? "";
    const values = excessByDay.get(day);
    const excess = trade.ret - trade.bench;
    if (values) values.push(excess);
    else excessByDay.set(day, [excess]);
  }
  const dailyMeans = [...excessByDay.entries()]
    .map(([day, values]) => ({ day, mean: values.reduce((sum, value) => sum + value, 0) / values.length }))
    // 未知日期只能参与逐笔/聚类统计，不能成为前后半段的伪平仓日；
    // 否则一批缺日期的成交会占据一个等权半段样本并改变方向判定。
    .filter(({ day }) => day.length > 0)
    .sort((a, b) => a.day.localeCompare(b.day));
  if (dailyMeans.length < 8) return null;
  const half = Math.floor(dailyMeans.length / 2);
  const mean = (rows: typeof dailyMeans) =>
    rows.length === 0 ? null : rows.reduce((sum, row) => sum + row.mean, 0) / rows.length;
  const h1 = mean(dailyMeans.slice(0, half));
  const h2 = mean(dailyMeans.slice(half));
  if (h1 == null || h2 == null) return null;
  return { first: h1, second: h2 };
}

/** 前后半段方向是否同向。相邻日期权重相同，同日成交先聚合成单个日期样本。 */
export function halvesSameSignOf(trades: VerdictTrade[]): boolean | null {
  const halves = halvesMeanExcessOf(trades);
  if (!halves) return null;
  return Math.sign(halves.first) === Math.sign(halves.second);
}

/** 从逐笔明细造出判决输入（跑成了、有多少笔、超额多少、信噪比多少、前后同不同向）。 */
export function verdictFromTrades(trades: VerdictTrade[]): GenomeVerdictInput {
  const s = clusterTOf(trades);
  const usable = trades.filter((t) => typeof t.ret === "number" && typeof t.bench === "number");
  const n = usable.length;
  const rets = usable.map((t) => t.ret as number);
  // 胜率 / 平均收益 / 跑赢基准率 —— 用户口径「找到胜率最高最能赚钱的」的两个直接指标。
  // 判决门槛不变（仍是 |t|≥2 + 前后同向 + 超额>0）；这两个只记录供排序/展示。
  const winRate = n > 0 ? rets.filter((r) => r > 0).length / n : null;
  const avgRetPct = n > 0 ? (rets.reduce((a, v) => a + v, 0) / n) * 100 : null;
  const beatRate = n > 0 ? usable.filter((t) => (t.ret as number) - (t.bench as number) > 0).length / n : null;
  return {
    ran: true,
    trades: n,
    exitDays: new Set(usable.map((t) => t.exitDate).filter((d): d is string => Boolean(d))).size,
    excessPp: s ? s.excess * 100 : null,
    clusteredT: s ? s.clusterT : null,
    halvesSameSign: halvesSameSignOf(trades),
    winRate,
    avgRetPct,
    beatRate,
  };
}
/** 判决所需的最小成交笔数。低于这个数不判生死，只说「还没结论」。 */
export const GENOME_MIN_TRADES = 30;
/** 最低平仓日数与赚钱路径证据报告的正式候选门槛一致。 */
export const GENOME_MIN_EXIT_DAYS = 20;

/** 白皮书 §4 的 |t| 门槛（聚类稳健 t）。 */
export const GENOME_T_GATE = 2;

export type GenomeVerdictInput = {
  /** 回测跑成了吗。false = 没跑成，不算判决。 */
  ran: boolean;
  /** 成交笔数。 */
  trades: number;
  /** 有效样本覆盖的平仓日数；回测需 20 日，纸面观察需 10 日。 */
  exitDays?: number;
  /** 超额（百分点）：逐笔 (ret - bench) 等权均值。 */
  excessPp: number | null;
  /** 聚类稳健 t（按 exitDate 聚类）。 */
  clusteredT: number | null;
  /** 前后半段是否同向。null = 还没算（不算前后不同向）。 */
  halvesSameSign: boolean | null;
  /** 胜率（收益 > 0 的笔数占比）。只记录，不参与判决。 */
  winRate?: number | null;
  /** 单笔平均收益（%，已扣费）。只记录，不参与判决。 */
  avgRetPct?: number | null;
  /** 跑赢基准率（ret > bench 的笔数占比）。只记录，不参与判决。 */
  beatRate?: number | null;
  /** 附注（原样落盘，给人看）。 */
  note?: string;
};

export type GenomeVerdictOutcome = {
  status: GenomeStatus;
  /** 败在哪几关（空 = 全过）。 */
  failedGates: string[];
  /** 一句话说清为什么。 */
  reason: string;
};

/**
 * 判决：聚类 |t| ≥ 2 **且**前后同向 **且**超额为正 → 站住（promoted）；
 * 差一道 → 判死（rejected）；样本不够 / 没跑成 → 还没结论（testing）。
 *
 * 🔴 2026-11-13 修（第三道关：超额符号）：
 * 原实现只卡 |t|≥2 和前后同向，`t` 取的是聚类的**绝对强度**——一个稳定跑输
 * 基准 1.24pp 的策略，其负向 t 同样过 |t|≥2，于是被判成 promoted。实测抓到
 * `fused_vol_confirmed_momentum`（t=-2.85、超额 -1.24pp、2352 笔）被写进
 * `data/strategy-genome.json` 的 status=promoted，理由文字自己都写着「超额 -1.24pp」。
 *
 * 这是自我进化链条上最致命的一环：**把「稳定输」当成「已验证」**，然后这条
 * 错误结论会被下一轮 AI 当既成事实读进去（passedFactors / 近亲封禁 / 融合种子），
 * 整个反思机制就在错误的地基上迭代。
 *
 * 为什么现在才加：白皮书 §4 原文是「|t| ≥ 2 且前后同向」，字面没写超额符号；
 * 11-13 用户要求「没有外部 AI 也能自我进化」，那这条链必须自己判断得了
 * 「赢还是输」——`|t|` 只回答「稳不稳」，不回答「赢没赢」，缺了符号就会被
 * 稳定亏损骗过去。所以补上第三道关，并在理由里写明判定依据。
 *
 * 纪律：超额为负且过 |t| 的，判 rejected 并明确写「稳定跑输」——它不是
 * 「没测出来」，是「测出来了，是反向的」，这两种要分开说（与 P1-3 页面
 * 「反向·不可用」的文案口径一致）。
 */
function judgeGenomeVerdictWithMinExitDays(v: GenomeVerdictInput, minExitDays: number): GenomeVerdictOutcome {
  if (!v.ran) {
    return { status: "testing", failedGates: [], reason: `回测没跑成，不算判决${v.note ? `：${v.note}` : ""}` };
  }
  if (v.trades < GENOME_MIN_TRADES) {
    return {
      status: "testing",
      failedGates: [],
      reason: `样本不足（${v.trades} 笔 < ${GENOME_MIN_TRADES} 笔），不是判决——继续攒，别当成死了`,
    };
  }
  if ((v.exitDays ?? 0) < minExitDays) {
    return {
      status: "testing",
      failedGates: [],
      reason: `平仓日不足（${v.exitDays ?? 0} 天 < ${minExitDays} 天），相关性样本太少，继续观察`,
    };
  }
  if (v.clusteredT == null || !Number.isFinite(v.clusteredT)) {
    return { status: "testing", failedGates: [], reason: "信噪比算不出来（笔数或平仓日不够），不是判决" };
  }
  const t = v.clusteredT;
  if (Math.abs(t) < GENOME_T_GATE) {
    return {
      status: "rejected",
      failedGates: ["信噪比"],
      reason: `信噪比=${t.toFixed(2)} 未过 |t|≥${GENOME_T_GATE}（超额 ${fmtPp(v.excessPp)}）`,
    };
  }
  if (v.halvesSameSign === false) {
    return {
      status: "rejected",
      failedGates: ["前后同向"],
      reason: `前后半段翻脸（信噪比=${t.toFixed(2)} 虽过线，但前后不同向）`,
    };
  }
  // null = 算不出来（样本太短 / 平仓日不够），**不是「前后同向」**。
  // 2026-11-08 全量体检：这里原先直接落到 promoted，理由还写「过线且前后同向」——
  // 两道关缺一道却算过关，是明确撒谎。白皮书要求两道都过，算不出来就是还没结论。
  if (v.halvesSameSign == null) {
    return {
      status: "testing",
      failedGates: [],
      reason: `信噪比=${t.toFixed(2)} 过线，但前后半段同向算不出来，不是判决——继续攒样本`,
    };
  }
  // 第三道关（2026-11-13 新增）：超额必须为正。|t| 只证「稳」，不证「赢」。
  // 超额算不出来（null）时不能放行——不知道赢没赢就不许标站住。
  if (v.excessPp == null || !Number.isFinite(v.excessPp)) {
    return {
      status: "testing",
      failedGates: [],
      reason: `信噪比=${t.toFixed(2)} 过线且前后同向，但超额算不出来——不能判赢，继续攒样本`,
    };
  }
  if (v.excessPp <= 0) {
    return {
      status: "rejected",
      failedGates: ["超额为正"],
      reason: `稳定跑输：信噪比=${t.toFixed(2)} 虽过线，但超额 ${fmtPp(v.excessPp)} 为负（${v.trades} 笔）——这是「反向信号」，不是「站住」`,
    };
  }
  return {
    status: "promoted",
    failedGates: [],
    reason: `信噪比=${t.toFixed(2)} 过线、前后同向、超额 ${fmtPp(v.excessPp)} 为正（${v.trades} 笔）`,
  };
}

/** 回测判决要求 20 个有效平仓日，避免集中在少数日期的成交虚增样本量。 */
export function judgeGenomeVerdict(v: GenomeVerdictInput): GenomeVerdictOutcome {
  return judgeGenomeVerdictWithMinExitDays(v, GENOME_MIN_EXIT_DAYS);
}

function fmtPp(x: number | null): string {
  if (x == null || !Number.isFinite(x)) return "?";
  return `${x >= 0 ? "+" : ""}${x.toFixed(2)}pp`;
}

/**
 * 把「回测根本判不了」的候选标掉（用它用到的变量回测取不到）。
 *
 * 为什么单独处理：这类 spec 永远不会出现在回测 dump 里（注册阶段就被跳过了），
 * 如果不管，它会永远停在 "proposed" —— 队列只进不出，近亲封禁也拿不到它的教训。
 * **注意这不是「判它没 alpha」，是「判它没法验」**——理由写清楚，别让人误读成策略被判死。
 */
export function applyUnjudgeableRejection(
  list: GenomeCandidate[],
  missingById: Record<string, string>,
  at: string = new Date().toISOString(),
): GenomeCandidate[] {
  return list.map((c) => {
    const missing = missingById[c.id];
    if (!missing) return c;
    const reason = `回测判不了（${missing}）——这条 spec 永远验不了，不留在队列里`;
    return {
      ...c,
      status: "rejected" as GenomeStatus,
      failedGates: ["可判性"],
      note: `${c.note ?? ""}｜${at.slice(0, 10)}：${reason}`.trim(),
      verdict: {
        at,
        trades: 0,
        excessPp: null,
        clusteredT: null,
        halvesSameSign: null,
        reason,
      },
    };
  });
}

/**
 * 把判决写回候选列表。**没找到这个 id 就原样返回**（不静默吞——调用方自己比对前后长度）。
 */
export function applyGenomeVerdict(
  list: GenomeCandidate[],
  specId: string,
  v: GenomeVerdictInput,
  at: string = new Date().toISOString(),
): GenomeCandidate[] {
  const outcome = judgeGenomeVerdict(v);
  return list.map((c) => {
    if (c.id !== specId) return c;
    // 判决段幂等：**先剥掉上一次写的判决段再写新的**。
    // 否则每日判决刷新一次、note 就长一段——跑一个月 note 里堆 30 遍同一个判决。
    const base = (c.note ?? "").split("｜判决 ")[0].trim();
    return {
      ...c,
      status: outcome.status,
      failedGates: outcome.failedGates.length > 0 ? outcome.failedGates : c.failedGates,
      note: `${base}｜判决 ${at.slice(0, 10)}：${outcome.reason}`.trim(),
      verdict: {
        at,
        trades: v.trades,
        exitDays: v.exitDays,
        excessPp: v.excessPp,
        clusteredT: v.clusteredT,
        halvesSameSign: v.halvesSameSign,
        winRate: v.winRate ?? null,
        avgRetPct: v.avgRetPct ?? null,
        beatRate: v.beatRate ?? null,
        reason: outcome.reason,
      },
    };
  });
}

/** 纸面阶段的独立判决：先要求足够成交样本与平仓日，再复用回测的统计门槛。 */
export const GENOME_PAPER_MIN_EXIT_DAYS = 10;

export function judgeGenomePaperVerdict(v: GenomeVerdictInput): GenomeVerdictOutcome {
  if (!v.ran || v.trades < GENOME_MIN_TRADES) return judgeGenomeVerdictWithMinExitDays(v, GENOME_PAPER_MIN_EXIT_DAYS);
  if ((v.exitDays ?? 0) < GENOME_PAPER_MIN_EXIT_DAYS) {
    return {
      status: "testing",
      failedGates: [],
      reason: `模拟盘样本已到 ${v.trades} 笔，但只覆盖 ${v.exitDays ?? 0}/${GENOME_PAPER_MIN_EXIT_DAYS} 个平仓日，继续观察`,
    };
  }
  // 纸面阶段沿用其 10 日门槛，不再套用回测的 20 日门槛。
  const outcome = judgeGenomeVerdictWithMinExitDays(v, GENOME_PAPER_MIN_EXIT_DAYS);
  return { ...outcome, reason: `模拟盘：${outcome.reason}` };
}

/** 模拟盘结论只写 paperStatus/paperVerdict，不更改回测的 status/verdict。 */
export function applyGenomePaperVerdict(
  list: GenomeCandidate[],
  specId: string,
  v: GenomeVerdictInput,
  at: string = new Date().toISOString(),
): GenomeCandidate[] {
  const outcome = judgeGenomePaperVerdict(v);
  return list.map((candidate) => {
    if (candidate.id !== specId) return candidate;
    return {
      ...candidate,
      paperStatus: outcome.status === "promoted" ? "qualified" : outcome.status === "rejected" ? "rejected" : "running",
      paperVerdict: {
        at,
        trades: v.trades,
        exitDays: v.exitDays ?? 0,
        excessPp: v.excessPp,
        clusteredT: v.clusteredT,
        halvesSameSign: v.halvesSameSign,
        avgRetPct: v.avgRetPct ?? null,
        winRate: v.winRate ?? null,
        beatRate: v.beatRate ?? null,
        reason: outcome.reason,
      },
    };
  });
}
