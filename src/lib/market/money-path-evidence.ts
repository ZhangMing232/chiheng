/**
 * 这个文件是干什么的：
 * 把全池回测的逐笔 dump 升级成一份「能不能往实盘走」的证据报告（data/evidence-report.json）。
 *
 * 为什么要有它：
 * 原来的 data/strategy-verdicts.json 只回答「聚类 t 过没过 2」。这只是一关——
 * 一条策略可能 t 很高但全靠一段暴走、bootstrap 一重采样就翻负、试了几十条才挑出它、
 * 或者参数踩在悬崖尖上。这里把这些第二意见一次算齐，并明确标出做不到的部分
 * （股票池只含今天还在交易的股票 = 幸存者偏差未校正），不许把「回测好看」冒充「赚钱已验证」。
 *
 * 纪律：
 * 1. 纯函数、零 IO（读文件函数除外，且只在服务端调用）。
 * 2. 不改任何判决/闸门：这里只产出证据等级和 blockers，promote/reject 仍由原判决管。
 * 3. 所有统计复用 robustness.ts / genome-verdict.ts 的唯一实现，不在本文件重写公式。
 * 4. 幸存者偏差没修之前 actionable 一律 false——这是事实，不是保守姿态。
 */

import { clusterTOf, verdictFromTrades, type VerdictTrade } from "./genome-verdict.ts";
import {
  bootstrapSharpeCI,
  dsr,
  kurtosisOf,
  mean,
  paramSensitivity,
  psr,
  skewness,
  std,
  walkForward,
  type BootstrapCI,
  type DailyPoint,
  type DsrResult,
  type SensitivityResult,
  type WalkForwardResult,
} from "./robustness.ts";
import { readJsonFile } from "./json-file.ts";
import { survivorshipStateOf, type SurvivorshipInput } from "./survivorship.ts";

/** 回测 dump 里一条逐笔记录（只看这几个字段，别依赖别的）。 */
export type EvidenceTrade = VerdictTrade;

/** 成功分支才进报告；失败分支（{error}）在本地消费掉，不把联合类型漏给 UI。 */
type WfOk = Exclude<WalkForwardResult, { error: string }>;
type BootOk = Exclude<BootstrapCI, { error: string }>;

export type EvidenceGrade = "纸面候选" | "待补证" | "证伪" | "样本不足";

export type StrategyEvidence = {
  key: string;
  n: number;
  days: number;
  /** 超额均值（百分点），ret - bench 的等权均值 ×100。 */
  excessPp: number | null;
  clusterT: number | null;
  halvesSameSign: boolean | null;
  winRate: number | null;
  avgRetPct: number | null;
  beatRate: number | null;
  /** 按平仓日聚合的日度超额序列长度（walk-forward / bootstrap 的样本量）。 */
  dailyCount: number;
  walkForward: WfOk | null;
  bootstrap: BootOk | null;
  psr: number | null;
  dsr: DsrResult | null;
  /** 除幸存者偏差外都过关 = 可做纸面前测候选。 */
  paperCandidate: boolean;
  /** 可进真钱跟单 = paperCandidate 且幸存者偏差已校正。当前数据下永远是 false。 */
  actionable: boolean;
  grade: EvidenceGrade;
  /** 全部阻断项（含幸存者偏差），给人看为什么还不能上真钱。 */
  blockers: string[];
  note: string;
};

export type EvidenceReport = {
  at: string;
  lookback: number;
  universe: number;
  /** 已知且本次没有修掉的限制——必须跟数字一起展示，不许藏在脚注里。 */
  limitations: string[];
  survivorshipAware: boolean;
  /** 校正做到哪一步：名单/追加/K 线覆盖都要和数字一起留痕。 */
  survivorship: SurvivorshipInput & { reason: string };
  strategies: Record<string, StrategyEvidence>;
  /** 参数邻域敏感度（如 value-stop10 对 8%/12% 止损）。null = 邻点缺失，不编结论。 */
  sensitivity: Record<string, SensitivityResult<string> | null>;
  counts: { total: number; paperCandidates: number; actionable: number };
};

const MIN_TRADES = 30;
const MIN_DAYS = 20;
const MIN_WF_CONSISTENCY = 0.6;
const MIN_BOOTSTRAP_POSITIVE = 0.9;
const WF_WINDOWS = 5;
const BOOTSTRAP_DRAWS = 500;
const BOOTSTRAP_SEED = 42;
const DSR_CONFIDENCE = 0.95;

/** 逐笔超额按平仓日聚合成日度序列：同一天多笔共享 beta，先等权压成一天再统计。 */
export function dailyExcessOf(trades: readonly EvidenceTrade[]): DailyPoint[] {
  const byDate = new Map<string, { sum: number; n: number }>();
  for (const t of trades) {
    if (typeof t.ret !== "number" || typeof t.bench !== "number" || !t.exitDate) continue;
    if (!Number.isFinite(t.ret) || !Number.isFinite(t.bench)) continue;
    const acc = byDate.get(t.exitDate) ?? { sum: 0, n: 0 };
    acc.sum += t.ret - t.bench;
    acc.n += 1;
    byDate.set(t.exitDate, acc);
  }
  return [...byDate.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([date, v]) => ({ date, ret: v.sum / v.n }));
}

/** per-period（未年化）夏普：psr/dsr 要的就是这个口径，年化会夸大样本量。 */
function periodSharpe(xs: number[]): number {
  const s = std(xs);
  return s > 0 ? mean(xs) / s : 0;
}

/**
 * 生成完整证据报告。tradesByStrategy 来自 BT_DUMP 的 dump.trades。
 * sensitivityGroups: { 基准 key: [邻点 key, ...] }，比如 value-stop10 对 8%/12% 止损。
 */
export function buildEvidenceReport(
  tradesByStrategy: Record<string, readonly EvidenceTrade[]>,
  options: {
    at?: string;
    lookback?: number;
    universe?: number;
    survivorshipAware?: boolean;
    /** 回测本轮的完整校正明细；传了就以它为准，老调用只传 survivorshipAware 仍兼容。 */
    survivorship?: SurvivorshipInput;
    sensitivityGroups?: Record<string, readonly string[]>;
  } = {},
): EvidenceReport {
  const survivorshipInput: SurvivorshipInput = options.survivorship ?? {
    enabled: options.survivorshipAware === true,
    listRead: options.survivorshipAware === true,
    listed: 0,
    added: 0,
    covered: 0,
  };
  const surv = survivorshipStateOf(survivorshipInput);
  const survivorshipAware = surv.aware;
  const limitations = [
    // 2026-12-20：名单读到但退市票没 K 线覆盖时，surv 会把aware 拉回 false，
    // 不许拿「名单读到了」冒充「偏差真的修了」。
    surv.limitation,
    "总市值 100 亿门槛用的是今日快照，不是历史市值；PE/PB 用真实逐日序列，但历史流动性是成交量×收盘价折算。",
    "日度序列是「按天等权超额累加」，不是复利净值；夏普/回撤不能和复利口径直接比。",
    "walk-forward/bootstrap 用日度等权，clusterT/超额用逐笔等权；成交笔数在日子之间不均时两者可能不同向，必须并列看，不许拿一个替代另一个。",
  ];
  if (!survivorshipAware) {
    limitations.push("幸存者偏差未修之前，任何策略的 actionable 都是 false——回测好看不等于能上真钱。");
  }

  // 第一遍：基础统计 + 日度序列（psr/dsr 需要跨策略估计「运气极值」的分母）。
  const base = new Map<
    string,
    { v: ReturnType<typeof verdictFromTrades>; days: number; daily: DailyPoint[] }
  >();
  for (const [key, trades] of Object.entries(tradesByStrategy)) {
    const ct = clusterTOf([...trades]);
    base.set(key, { v: verdictFromTrades([...trades]), days: ct?.days ?? 0, daily: dailyExcessOf(trades) });
  }
  const trialSharpes = [...base.values()]
    .map((x) => (x.daily.length >= MIN_DAYS ? periodSharpe(x.daily.map((d) => d.ret)) : null))
    .filter((x): x is number => x != null);
  const nTrials = trialSharpes.length;
  const trialSharpeStd = std(trialSharpes);

  // 第二遍：稳健性第二意见 + 分级。
  const strategies: Record<string, StrategyEvidence> = {};
  for (const [key, entry] of base) {
    const { v, days, daily } = entry;
    const rets = daily.map((d) => d.ret);

    let wfResult: WfOk | null = null;
    if (daily.length >= WF_WINDOWS * 2) {
      const wf = walkForward(daily, WF_WINDOWS);
      if (!("error" in wf)) wfResult = wf;
    }

    let bootResult: BootOk | null = null;
    if (rets.length >= 5) {
      const b = bootstrapSharpeCI(rets, { draws: BOOTSTRAP_DRAWS, seed: BOOTSTRAP_SEED });
      if (!("error" in b)) bootResult = b;
    }

    let psrValue: number | null = null;
    let dsrResult: DsrResult | null = null;
    if (daily.length >= MIN_DAYS && nTrials >= 3) {
      const observed = periodSharpe(rets);
      const skew = skewness(rets);
      const kurt = kurtosisOf(rets);
      try {
        psrValue = psr(observed, daily.length, 0, skew, kurt);
        dsrResult = dsr(observed, nTrials, daily.length, trialSharpeStd, skew, kurt, DSR_CONFIDENCE);
      } catch {
        // 偏度/峰度和这个夏普自相矛盾（方差项非正）→ 算不出来，报 null，不编一个 0.99。
        psrValue = null;
        dsrResult = null;
      }
    }

    const robustBlockers: string[] = [];
    if (v.trades < MIN_TRADES) robustBlockers.push(`样本不足（${v.trades} 笔 < ${MIN_TRADES} 笔）`);
    if (days < MIN_DAYS) robustBlockers.push(`平仓日不足（${days} 天 < ${MIN_DAYS} 天）`);
    if (v.clusteredT == null || !Number.isFinite(v.clusteredT)) {
      robustBlockers.push("信噪比算不出来（退化样本），不是通过");
    } else if (v.clusteredT < 2) {
      robustBlockers.push(`信噪比 ${v.clusteredT.toFixed(2)} 未过 +2（只认正向 edge）`);
    }
    if (v.excessPp == null || v.excessPp <= 0) robustBlockers.push("超额非正（|t| 只证稳，不证赢）");
    if (v.halvesSameSign !== true) {
      robustBlockers.push(v.halvesSameSign == null ? "前后半段同向算不出来" : "前后半段翻脸");
    }
    if (wfResult && wfResult.consistencyRate < MIN_WF_CONSISTENCY) {
      robustBlockers.push(`walk-forward 只有 ${(wfResult.consistencyRate * 100).toFixed(0)}% 窗口盈利（<60%）`);
    }
    if (bootResult && bootResult.probPositive < MIN_BOOTSTRAP_POSITIVE) {
      robustBlockers.push(`bootstrap P(夏普>0)=${(bootResult.probPositive * 100).toFixed(0)}%（<90%）`);
    }
    if (dsrResult && !dsrResult.survives) {
      robustBlockers.push(`DSR=${dsrResult.dsr.toFixed(2)} 未过 ${DSR_CONFIDENCE} 多重检验线`);
    }

    const survivorshipBlocker = surv.blocker ? [surv.blocker] : [];
    const blockers = [...robustBlockers, ...survivorshipBlocker];
    const paperCandidate = robustBlockers.length === 0;
    const actionable = paperCandidate && survivorshipAware;
    const reversed = v.clusteredT != null && v.clusteredT <= -2;
    const grade: EvidenceGrade = reversed
      ? "证伪"
      : paperCandidate
        ? "纸面候选"
        : v.trades < MIN_TRADES || days < MIN_DAYS
          ? "样本不足"
          : "待补证";

    const note = paperCandidate
      ? actionable
        ? "统计关全过且幸存者偏差已校正——仍需纸面前测确认成交/容量后才谈真钱。"
        : "统计关全过，可作纸面前测候选；幸存者偏差未修，不能上真钱。"
      : blockers.slice(0, 3).join("；") || "还没结论";

    strategies[key] = {
      key,
      n: v.trades,
      days,
      excessPp: v.excessPp,
      clusterT: v.clusteredT,
      halvesSameSign: v.halvesSameSign,
      winRate: v.winRate ?? null,
      avgRetPct: v.avgRetPct ?? null,
      beatRate: v.beatRate ?? null,
      dailyCount: daily.length,
      walkForward: wfResult,
      bootstrap: bootResult,
      psr: psrValue,
      dsr: dsrResult,
      paperCandidate,
      actionable,
      grade,
      blockers,
      note,
    };
  }

  const sensitivity: Record<string, SensitivityResult<string> | null> = {};
  for (const [baseKey, neighbors] of Object.entries(options.sensitivityGroups ?? {})) {
    const usable = neighbors.filter((k) => strategies[k]?.excessPp != null);
    if (strategies[baseKey]?.excessPp == null || usable.length === 0) {
      sensitivity[baseKey] = null;
      continue;
    }
    sensitivity[baseKey] = paramSensitivity(baseKey, usable, (k) => strategies[k]!.excessPp as number);
  }

  const values = Object.values(strategies);
  return {
    at: options.at ?? new Date().toISOString(),
    lookback: options.lookback ?? 250,
    universe: options.universe ?? 2646,
    limitations,
    survivorshipAware,
    survivorship: { ...survivorshipInput, reason: surv.reason },
    strategies,
    sensitivity,
    counts: {
      total: values.length,
      paperCandidates: values.filter((x) => x.paperCandidate).length,
      actionable: values.filter((x) => x.actionable).length,
    },
  };
}

/** 数据目录与读取（只在服务端调用）。 */
export function evidencePath(): string {
  return `${process.env.CHIHENG_DATA_DIR ?? "data"}/evidence-report.json`;
}

export async function readEvidenceReport(): Promise<EvidenceReport | null> {
  const result = await readJsonFile<EvidenceReport>(evidencePath());
  return result.ok ? result.data : null;
}
