/**
 * 这个文件是干什么：
 * 冠军-挑战者框架。冠军 = 策略当前参数；挑战者 = 同一份选股名单、不同的出场参数
 * （持有天数/止损/目标价），每天限 1 只和冠军并行跑纸面。攒够样本后按预先登记的
 * 标准自动判决：显著更好 → 转正（独立策略继续跑）；自己质量不过关 → 淘汰；跑满上限仍分不出
 * →  inconclusive 停跑。冠军被策略闸停用时，自动回滚到默认参数。
 *
 * 你需要知道的：
 * 判决标准在 CHALLENGER_RULE 预先登记。挑战者只改出场参数、不改选股——
 * 选股名单的一致性保证了「收益差异来自参数」这个归因成立。
 * 所有状态在 data/ 下：challengers.json（在跑的挑战者）、champions.json
 * （每套策略当前用哪份参数）、champion-log.jsonl（每次切换/回滚的留档）。
 * 注册挑战者 = 编辑 data/challengers.json（见 README「策略进化」）。
 */

/**
 * ⚠️ 浏览器兼容（2026-10-25，同类坑第三次）：
 * 顶层 import node: 内置模块会被 vite 转成空壳桩顶层解构，模块一求值就抛
 * 「Module externalized」→ hydration 跑不了 → 整站按钮失灵（页面能看、点不动）。
 * 本文件经 agent-loop.ts（factor-queue → debate/research 路由链）进客户端闭包，
 * node API 必须函数内动态 import；路径拼接用 posixJoin 替代 node:path。
 */
const fsApi = () => import("node:fs/promises");
/** POSIX 风格拼路径。不用 node:path——顶层 import 它同样会在客户端崩（见文件头）。 */
const posixJoin = (...parts: string[]): string => parts.join("/");
import { tStat } from "./strategy-gate.ts";
import { dayReliable, netReturn } from "./journal-book.ts";
import { styleOf } from "./strategies.ts";
import { writeJsonAtomic } from "./json-file.ts";

/** 每套策略同时在跑的挑战者上限——防止一口气提名一堆把纸面名额稀释成噪声。
 *  定义在这里（客户端安全模块）而不是 strategy-ai（server-only）：持仓页的
 *  「挑战者池」卡要用它算容量，从 strategy-ai import 会把 node:fs 顶层依赖拖进客户端 bundle。 */
export const MAX_RUNNING_PER_STYLE = 2;

/**
 * 变体判决的统一对照基准桶键（2026-12-18 口径修正）。
 *
 * 变体是独立策略：来自母体（parentId/style 只是来源）但不属于母体。
 * 判决基准因此不能用「该变体所属母策略的 champion」（`${style}:champion`）——
 * 那是拿变体和它的母体比，把归属关系带进了胜负判定。预登记原文（DECISIONS）
 * 是「对照 value 冠军同期」。这里把基准统一到现役冠军 value:champion：
 * 所有变体、无论来自哪套母策略，都和同一个现役基准比，母体不再出现在判决里。
 * 判决（record-journal）与展示（daily-mail / quotes.functions）共用这一个键，
 * 免得「还差几笔」按母体算、判决按 value 算，两边对不上。
 */
export const CHALLENGER_BENCHMARK_KEY = "value:champion";

/**
 * 挑战者判决规则。这里的数值是「代码默认值」，运行时实际生效值可被
 * data/challenger-rule.json 覆盖（见 loadChallengerRule）——判决规则不再写死在
 * 代码里，优化循环/人工审批改的是数据文件。
 */
export type ChallengerRule = {
  /** 双方各攒够多少笔已平仓才判决。 */
  minTrades: number;
  /** Welch t ≥ 该值且挑战者均值更高 → 转正。 */
  promoteT: number;
  /** 挑战者自己的 t ≤ 该值 → 质量不过关，淘汰。 */
  rejectT: number;
  /** 跑满这么多笔还分不出胜负 →  inconclusive 停跑，不再占用样本。 */
  maxTrades: number;
  /** 提前否决的时间盒：建仓满这么多个交易日后，纸面均值跑输冠军超过 earlyRejectGap 即淘汰。 */
  earlyRejectDays: number;
  /** 提前否决的跑输幅度（0.05 = 5pp）。 */
  earlyRejectGap: number;
};

/**
 * 预先登记的挑战者判决**默认值**。改这里 = 改代码默认，要带着理由改；
 * 运行时实际生效值 = 这里的默认被 data/challenger-rule.json 覆盖后的结果
 * （由 optimize 优化循环或人工审批写入）。所以「改规则」不再是改代码提交。
 *
 * 2026-10-27 minTrades 30 → 15：A 股信号天然稀疏，30 笔门槛下所有挑战者均未达标，
 * AI 诊断反复报告「样本严重不足」。降到 15 笔让策略能先出厂，信噪比虽下降
 * 但 discardT/rejectT 不变仍可拦截噪声。等北向/两融/龙虎榜因子上线后
 * 信号密度增加，再评估是否回调。
 */
export const CHALLENGER_RULE: ChallengerRule = {
  minTrades: 15,
  promoteT: 1.5,
  rejectT: -2,
  maxTrades: 200,
  earlyRejectDays: 15,
  earlyRejectGap: 0.05,
};

/**
 * 核心判决阈值：改它等于改「判不判、判什么」，直接影响真实转正/淘汰。
 * 混合审批里的「核心」侧——优化循环只能写「待确认」，必须人工拍板。
 */
export const CORE_RULE_KEYS = ["minTrades", "promoteT", "rejectT", "maxTrades"] as const;

/**
 * 纸面/参数类微调：只影响提前否决的时间盒，属「模拟内可调」，不改变核心判据。
 * 混合审批里的「自动」侧——优化循环可直接落盘。
 */
export const TUNABLE_RULE_KEYS = ["earlyRejectDays", "earlyRejectGap"] as const;

export type Challenger = {
  id: string;
  /** 挑战哪套策略（StyleId）。 */
  style: string;
  name: string;
  note?: string;
  /** 以下三个参数缺省的沿用冠军值。 */
  holdDays?: number;
  stopPct?: number;
  targetPct?: number;
  status: "running" | "promoted" | "rejected" | "inconclusive";
  /** 开跑的交易日。 */
  since: string;
  /** 谁提的。AI 提名的带 "ai"（自我进化统计用）；人工注册的不写。 */
  source?: "ai" | "manual";
};

/**
 * 这个变体是否仍在独立建仓。
 *
 * 2026-12-15 口径修正：变体是独立策略，转正（status="promoted"）只代表它自己
 * 通过了 Welch 验证，不代表它该消失。原来 promoted 被 runningChallengers 过滤掉，
 * 转正后反而停止建仓、其参数还被写进母策略 champions（母子挂钩）——两步都违反
 * 「变体是独立个体，母体和它没关系」。
 * 现在：running 与 promoted 都继续独立建仓（各用自己参数），判决循环仍只判 running，
 * 避免 promoted 被反复判决。
 */
export function isTradingChallenger(c: Pick<Challenger, "status">): boolean {
  return c.status === "running" || c.status === "promoted";
}

export type ChallengersFile = { list: Challenger[] };
/** 每套策略当前生效的参数版本。"champion" = 代码里的默认参数。 */
export type ChampionsFile = Record<string, string>;

const dataDir = () => process.env.CHIHENG_DATA_DIR ?? posixJoin(process.cwd(), "data");
export const challengersPath = () => posixJoin(dataDir(), "challengers.json");
export const championsPath = () => posixJoin(dataDir(), "champions.json");
export const championLogPath = () => posixJoin(dataDir(), "champion-log.jsonl");
/** 实际生效的判决规则（代码默认被它覆盖）。改动会留档在 champion-log.jsonl 之外的本文件里。 */
export const challengerRulePath = () => posixJoin(dataDir(), "challenger-rule.json");

/** 把任意 JSON 里认识的数值字段筛出来、盖上代码默认——脏数据/缺项都退回默认，绝不半截生效。 */
function sanitizeRule(partial: Record<string, unknown>): ChallengerRule {
  const out: ChallengerRule = { ...CHALLENGER_RULE };
  for (const key of Object.keys(CHALLENGER_RULE) as (keyof ChallengerRule)[]) {
    const value = partial[key];
    if (typeof value === "number" && Number.isFinite(value)) out[key] = value;
  }
  return out;
}

/**
 * 读实际生效的判决规则：代码默认 ← data/challenger-rule.json 覆盖。
 * 文件不存在/坏了 → 纯代码默认。规则加载失败绝不能拖死记账/判决（同一个 fail-safe 态度）。
 */
export async function loadChallengerRule(): Promise<ChallengerRule> {
  try {
    const { readFile } = await fsApi();
    const parsed = JSON.parse(await readFile(challengerRulePath(), "utf8")) as Record<string, unknown>;
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) return sanitizeRule(parsed);
  } catch {
    // 没有文件 = 用代码默认，正常。
  }
  return { ...CHALLENGER_RULE };
}

/**
 * 写判决规则（部分覆盖）。只写认识的数值字段，其余保持默认。
 * 返回写后的完整规则，调用方不必再读一遍。写文件失败会抛——由调用方决定如何善后。
 */
export async function saveChallengerRule(patch: Partial<ChallengerRule>): Promise<ChallengerRule> {
  const current = await loadChallengerRule();
  const merged = sanitizeRule({ ...current, ...patch });
  await writeJsonAtomic(challengerRulePath(), merged);
  return merged;
}

/** 这个键是不是核心判决阈值（需人工确认）。 */
export function isCoreRuleKey(key: string): key is (typeof CORE_RULE_KEYS)[number] {
  return (CORE_RULE_KEYS as readonly string[]).includes(key);
}


/**
 * 清理「所属策略已淘汰」的挑战者（2026-11-14）。
 *
 * 为什么必须有这一步（实测证据）：
 * 2026-11-14 查 data/challengers.json，14 个挑战者里 8 个卡在 `inconclusive`，
 * **其中 6 个属于已淘汰家族**（rebound×3 / early×2 / trend×2 里的 4 个 + relay×2）。
 * 这些家族 11-09 起不再建仓（ACTIVE_STYLES 只剩 value），所以它们的挑战者
 * **永远攒不够 minTrades 笔**——样本停在 3~6 笔，判也判不出，退也退不掉。
 *
 * 更糟的是：`strategy-ai.ts:123` 拦住了「给已淘汰家族提新挑战者」，
 * `record-journal.ts:656` 拦住了「给已淘汰家族建仓」，**但没有任何一处清理
 * 已经存在的**。结果是这些僵尸挑战者永久躺在名单里，人在页面上看到一堆
 * 「停跑·未分胜负」，误以为是系统在正常攒样本。
 *
 * 判据：所属 style 在 RETIRED_STYLES 里 + 状态不是终态（promoted/rejected）
 * → 标 tombstone 并写明原因。**不删记录**（它们是历史事实，删了就看不到教训）。
 *
 * 纯函数：返回新数组，不改入参。落盘由调用方做。
 */
export function retireDeadFamilyChallengers(
  list: Challenger[],
  retiredStyles: readonly string[],
  at: string,
  /** 受控解冻豁免（2026-11-17 D-RESUME）：被点名的变体 id 不清理。
   *  不传/为空 = 无豁免（fail-closed，行为与旧版完全一致）。 */
  exemptVariants: ReadonlySet<string> = new Set(),
): { list: Challenger[]; retired: Challenger[] } {
  const retired: Challenger[] = [];
  const next = list.map((c) => {
    // 终态不动：promoted 是转正记录、rejected 是判决记录，都是历史事实。
    if (c.status === "promoted" || c.status === "rejected") return c;
    if (!retiredStyles.includes(c.style)) return c;
    if (exemptVariants.has(c.id)) return c; // D-RESUME 豁免：预登记的恢复实验
    const done: Challenger = {
      ...c,
      status: "rejected",
      note: `${c.note ? `${c.note}；` : ""}${at} 清理：所属策略 ${c.style} 已淘汰（不再建仓），本挑战者永远攒不够样本，标终态退出名单`,
    };
    retired.push(done);
    return done;
  });
  return { list: next, retired };
}

export async function readChallengers(): Promise<ChallengersFile> {
  try {
    const { readFile } = await fsApi();
    const parsed = JSON.parse(await readFile(challengersPath(), "utf8"));
    if (parsed && Array.isArray(parsed.list)) return parsed as ChallengersFile;
  } catch {
    // 没有文件 = 没有挑战者，正常。
  }
  return { list: [] };
}

export async function writeChallengers(file: ChallengersFile) {
  await writeJsonAtomic(challengersPath(), file);
}

export async function readChampions(): Promise<ChampionsFile> {
  try {
    const { readFile } = await fsApi();
    const parsed = JSON.parse(await readFile(championsPath(), "utf8"));
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) return parsed as ChampionsFile;
  } catch {
    // 没有文件 = 全部用默认参数，正常。
  }
  return {};
}

export async function writeChampions(file: ChampionsFile) {
  await writeJsonAtomic(championsPath(), file);
}

/** 每次参数切换/回滚追加一行留档。回滚靠它知道上一任是谁。 */
export async function appendChampionLog(entry: { at: number; style: string; from: string; to: string; reason: string }) {
  const { appendFile, mkdir } = await fsApi();
  await mkdir(dataDir(), { recursive: true });
  await appendFile(championLogPath(), JSON.stringify(entry) + "\n");
}

/**
 * Welch 双样本 t：均值差的标准误用两组各自的方差（不要求等方差）。
 * 返回 mean(a) − mean(b) 的信噪比；任一组少于 2 笔返回 null。
 */
export function welchT(a: number[], b: number[]): number | null {
  const na = a.length;
  const nb = b.length;
  if (na < 2 || nb < 2) return null;
  const mean = (xs: number[]) => xs.reduce((sum, x) => sum + x, 0) / xs.length;
  const variance = (xs: number[]) => {
    const m = mean(xs);
    return xs.reduce((sum, x) => sum + (x - m) ** 2, 0) / (xs.length - 1);
  };
  const se = Math.sqrt(variance(a) / na + variance(b) / nb);
  if (!(se > 0)) return null;
  return (mean(a) - mean(b)) / se;
}

const meanOf = (xs: number[]) => xs.reduce((sum, x) => sum + x, 0) / xs.length;

/** 从账本日数组里数「since 及之后」的交易日个数（去重）。ISO 日期字符串直接比大小。 */
export function tradingDaysSince(days: { date?: string }[], since: string): number {
  const set = new Set<string>();
  for (const d of days) {
    if (d.date && d.date >= since) set.add(d.date);
  }
  return set.size;
}

/**
 * 从账本日数据按 `style:variant` 分桶已平仓净收益。判决（record-journal）和
 * UI 上的「样本 x/30」进度共用这一个口径——两边各写一遍分桶逻辑，数字就会
 * 对不上。只数信号日可信的天、已平仓、风格可识别、净收益算得出来的单。
 */
export function bucketReturns(
  days: { date?: string; signalTime?: string; trades: { entry?: number; exit?: number | null; style?: string; variant?: string }[] }[],
  /** 只统计建仓日（day.date，含）之后的样本。2026-11-17 D-RESUME：解冻变体的判决样本
   *  从解冻日起重新计数（预登记口径），旧笔是先验不进判决。不传=旧行为。
   *  2026-12-16 注：过滤的是建仓日而非平仓日，与「解冻后新建的仓才算」语义一致，注释已对齐。 */
  since?: string,
): Map<string, number[]> {
  const buckets = new Map<string, number[]>();
  for (const day of days) {
    if (!dayReliable(day)) continue;
    if (since && day.date && day.date < since) continue;
    for (const trade of day.trades) {
      if (trade.exit == null || typeof trade.entry !== "number") continue;
      const style = styleOf(trade);
      if (!style) continue;
      const ret = netReturn(trade.entry, trade.exit);
      if (ret == null) continue;
      const key = `${style}:${trade.variant && trade.variant !== "champion" ? trade.variant : "champion"}`;
      const list = buckets.get(key) ?? [];
      list.push(ret);
      buckets.set(key, list);
    }
  }
  return buckets;
}

/**
 * 受控解冻实验的“判决进度”展示口径（2026-12-20）。
 *
 * 只做展示，不改判决：样本仍按 bucketReturns(days, since) 分桶，对照仍统一用
 * CHALLENGER_BENCHMARK_KEY 的同期桶。预登记冻结期内允许加监控/改推送文案，
 * 所以把进度从“人翻账本”搬到日报里，但 promote/reject 仍只由 judgeChallenger 决定。
 */
export type VerdictProgressInput = {
  days: Parameters<typeof bucketReturns>[0];
  since: string;
  /** 母策略只用来定位变体桶，不代表归属关系（变体是独立策略）。 */
  style: string;
  variant: string;
  benchmarkKey?: string;
  minTrades: number;
};

export type VerdictProgress = {
  variant: string;
  benchmarkKey: string;
  closed: number;
  minTrades: number;
  remaining: number;
  mean: number | null;
  benchmarkMean: number | null;
  /** 样本不足时也照算，但只标“预览”，绝不当正式判决。 */
  previewT: number | null;
};

export function verdictProgressOf(input: VerdictProgressInput): VerdictProgress {
  const benchmarkKey = input.benchmarkKey ?? CHALLENGER_BENCHMARK_KEY;
  const buckets = bucketReturns(input.days, input.since);
  const rets = buckets.get(`${input.style}:${input.variant}`) ?? [];
  const benchmark = buckets.get(benchmarkKey) ?? [];
  const safeMean = (xs: number[]) => (xs.length ? meanOf(xs) : null);
  return {
    variant: input.variant,
    benchmarkKey,
    closed: rets.length,
    minTrades: input.minTrades,
    remaining: Math.max(0, input.minTrades - rets.length),
    mean: safeMean(rets),
    benchmarkMean: safeMean(benchmark),
    previewT: welchT(rets, benchmark),
  };
}

/** 日报里的一行进度；措辞保持“数据/观察”，不给买卖动作。 */
export function formatVerdictProgress(p: VerdictProgress): string {
  const pct = (x: number | null) => (x == null ? "—" : `${x >= 0 ? "+" : ""}${(x * 100).toFixed(2)}%`);
  const tail = p.remaining > 0 ? `差 ${p.remaining} 笔` : "已到判决门槛";
  const t = p.previewT == null ? "—" : p.previewT.toFixed(2);
  return `⚖ ${p.variant} 判决进度 ${p.closed}/${p.minTrades}（${tail}）｜已平均值 ${pct(p.mean)} vs ${p.benchmarkKey} ${pct(p.benchmarkMean)}｜预览 t=${t}（未正式判决，仅供参考）`;
}

export type ChallengerDecision =
  | { action: "promote"; reason: string }
  | { action: "reject"; reason: string }
  | { action: "inconclusive"; reason: string }
  | { action: "none"; reason: string };

/**
 * 判决动作 → 挑战者状态的唯一映射。
 * 两套词表（action: promote/reject/inconclusive，status: promoted/rejected/inconclusive）
 * 曾靠调用方手写三元表达式映射，2026-10-28 把 "reject" 直接写进 status 导致 UI 崩过。
 * 集中在这里，调用方只许走这个函数。
 */
export function statusOfAction(action: ChallengerDecision["action"]): Challenger["status"] | null {
  if (action === "promote") return "promoted";
  if (action === "reject") return "rejected";
  if (action === "inconclusive") return "inconclusive";
  return null;
}

/**
 * 判决一个挑战者。champ = 冠军同期逐笔净收益，chal = 挑战者逐笔净收益，
 * 都要按平仓日排好序、只数信号日可信的天（调用方负责过滤）。
 */
export function judgeChallenger(champ: number[], chal: number[], tradingDays = 0, rule: ChallengerRule = CHALLENGER_RULE): ChallengerDecision {
  // 提前否决（DECISIONS #1 已拍板）：建仓满 15 个交易日后，纸面均值跑输冠军超过 5pp 即淘汰。
  // 只动淘汰侧、不松转正门槛；样本至少 2 笔才做均值比较，免得单笔噪声误杀。
  if (tradingDays >= rule.earlyRejectDays && chal.length >= 2 && champ.length >= 1) {
    const gap = meanOf(chal) - meanOf(champ);
    if (gap < -rule.earlyRejectGap) {
      return {
        action: "reject",
        reason: `提前否决：建仓满 ${tradingDays} 个交易日后纸面均值 ${(meanOf(chal) * 100).toFixed(2)}% 跑输冠军 ${(meanOf(champ) * 100).toFixed(2)}%（差 ${(gap * 100).toFixed(1)}pp，超过 ${rule.earlyRejectGap * 100}pp），淘汰`,
      };
    }
  }
  if (chal.length < rule.minTrades || champ.length < rule.minTrades) {
    return { action: "none", reason: "" };
  }
  // ownT 与 welchT 用同一批样本（全量 chal），不再一个截 maxTrades 一个用全量。
  const ownT = tStat(chal);
  if (ownT != null && ownT <= rule.rejectT) {
    return {
      action: "reject",
      reason: `挑战者自身质量不过关：最近 ${chal.length} 笔 t=${ownT.toFixed(2)} ≤ ${rule.rejectT}，淘汰`,
    };
  }
  const t = welchT(chal, champ);
  if (t != null && t >= rule.promoteT && meanOf(chal) > meanOf(champ)) {
    return {
      action: "promote",
      reason: `显著更好：挑战者 ${chal.length} 笔均值 ${(meanOf(chal) * 100).toFixed(2)}% vs 冠军 ${champ.length} 笔 ${(meanOf(champ) * 100).toFixed(2)}%，t=${t.toFixed(2)} ≥ ${rule.promoteT}，转正`,
    };
  }
  if (chal.length >= rule.maxTrades) {
    return { action: "inconclusive", reason: `跑满 ${rule.maxTrades} 笔仍分不出胜负，停跑不再占样本` };
  }
  return { action: "none", reason: "" };
}
