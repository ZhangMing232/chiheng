/**
 * 这个文件是干什么的：
 * 策略级自动闸门：哪套策略实盘证据显示「在亏」就自动停用，冷却一段时间后假释
 * （每天限 1 只），假释样本转正恢复满仓，再犯冷却翻倍。
 *
 * 你需要知道的：
 * 判决标准在 STRATEGY_GATE 里预先登记（pre-registration），跑之前定死、写进代码，
 * 事后看数据挑标准是过拟合的入口。统计口径：最近 window 笔已平仓、扣费后收益、
 * t ≤ −2 判负（均值比 0 低两个标准误——单笔波动大，几百笔的均值也能是运气，
 * 和 README 回测纪律同款）。
 * 状态存在 data/strategy-gates.json，记账进程每分钟新起一次，状态必须落盘。
 * 停用只停「新开仓」：持仓的止损止盈照跑（和 hardGate 同一立场）。
 */

/**
 * ⚠️ 浏览器兼容（2026-10-25，同类坑第三次）：
 * 顶层 import node: 内置模块会被 vite 转成空壳桩顶层解构，模块一求值就抛
 * 「Module externalized」→ hydration 跑不了 → 整站按钮失灵（页面能看、点不动）。
 * 本文件经 challenger.ts / agent-loop.ts（factor-queue → debate/research
 * 路由链）进客户端闭包，node API 必须函数内动态 import；
 * 路径拼接用 posixJoin 替代 node:path（gatesPath 是同步导出，posixJoin 也是同步的）。
 */
const fsApi = () => import("node:fs/promises");
/** POSIX 风格拼路径。不用 node:path——顶层 import 它同样会在客户端崩（见文件头）。 */
const posixJoin = (...parts: string[]): string => parts.join("/");
import { isTradingDay } from "./session.ts";
import { clusterTOf } from "./genome-verdict.ts";
import { writeJsonAtomic } from "./json-file.ts";

/** 预先登记的判决标准。改这里等于改规则本身，要带着理由改。 */
export const STRATEGY_GATE = {
  /** 判决窗口：最近 N 笔已平仓（按平仓日顺序）。攒不够 N 笔不判决——小样本的信噪比是噪音。 */
  window: 20,
  /**
   * 最少需要多少个**不同交易日**才用聚类稳健 t 判决。
   * 线上一天最多 10 笔，20 笔可能只落在 2 天里（2026-10-29 实测 breakout 最近 20 笔
   * 全在 10-28、10-29 两天）——raw t 把 2 天当 20 个独立观测，是假的。天数不够就
   * 不判，交给回测判决（250 天、几百笔）去说。
   */
  minDays: 20,
  /** t ≤ −2 判「这套在亏」→ 停用。 */
  disableT: -2,
  /** 首次冷却：停用多少个交易日后假释（每天限 1 只）。 */
  cooldownDays: 10,
  /** 再犯冷却翻倍的上限。 */
  maxCooldownDays: 40,
  /** 假释转正：假释期间攒够 window 笔且 t > 0 → 恢复每天 10 只。 */
  restoreT: 0,
} as const;

export type GateRecord = {
  state: "disabled" | "paroled";
  /** 进入当前状态的交易日。disabled 时用于数冷却天数，paroled 时用于攒样本。 */
  since: string;
  /** 当前冷却期长度（交易日）。再犯翻倍：10 → 20 → 40 封顶。 */
  cooldownDays: number;
  /** 第几次被停用。1 = 首次。 */
  strikes: number;
  reason: string;
};

export type GatesFile = Record<string, GateRecord>;

export function gatesPath(): string {
  return posixJoin(process.env.CHIHENG_DATA_DIR ?? posixJoin(process.cwd(), "data"), "strategy-gates.json");
}

export async function readStrategyGates(): Promise<GatesFile> {
  try {
    const { readFile } = await fsApi();
    const parsed = JSON.parse(await readFile(gatesPath(), "utf8"));
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) return parsed as GatesFile;
  } catch {
    // 没有文件 = 没有任何策略被停用，正常起步。
  }
  return {};
}

export async function writeStrategyGates(gates: GatesFile) {
  await writeJsonAtomic(gatesPath(), gates);
}

/**
 * 单样本 t 统计量：均值 / 标准误。样本标准差（n−1 分母）。
 * 收益几乎不会逐笔独立（同涨同跌），这个 t 会偏乐观——判决往严里不靠它宽，
 * 所以可以接受。笔数太少返回 null：不判决。
 */
export function tStat(rets: number[]): number | null {
  const n = rets.length;
  if (n < 8) return null;
  const mean = rets.reduce((sum, value) => sum + value, 0) / n;
  const variance = rets.reduce((sum, value) => sum + (value - mean) ** 2, 0) / (n - 1);
  const sd = Math.sqrt(variance);
  // 全部同值（如全 0）算不出标准误，不判决。用相对阈值：浮点累加下「恒等」的
  // 序列也会留下 ~1e-17 量级的残余方差，不能拿 sd === 0 判断。
  if (!(sd > Math.abs(mean) * 1e-6 + 1e-12)) return null;
  return mean / (sd / Math.sqrt(n));
}

/**
 * 聚类稳健 t：**转发到唯一实现 `genome-verdict.ts` 的 `clusterTOf`**，本文件不再自己算。
 *
 * 为什么必须转发（2026-11-08 全量体检发现的真 bug）：这里原先自己实现了一遍，
 * 缺两样东西——① `g/(g-1)` 小样本修正；② 退化样本判 null。第②条尤其致命：
 * 所有笔超额几乎相同时，浮点累加留下 ~1e-17 的残余方差，老的 `se > 0` 判不住，
 * 实测会算出 **t ≈ 1.15e16 的假通过**（clusterTOf 正确返回 null）。
 * 闸门是「停用/假释/恢复」的真开仓开关，假 t 会直接改实盘行为。
 * 记忆里那条「信噪比一律走 clusterTOf」说的就是这个，这里以前漏了。
 *
 * 签名保持 (rets, dates) 兼容现有调用与测试；内部转成 {ret, bench, exitDate} 喂给
 * clusterTOf（bench=0 → 超额就是净收益本身，口径与原来逐笔均值一致）。
 */
export function clusterTStat(rets: number[], dates: string[]): number | null {
  const n = rets.length;
  if (n < 8 || dates.length !== n) return null;
  const cg = clusterTOf(rets.map((r, i) => ({ ret: r, bench: 0, exitDate: dates[i] })));
  return cg ? cg.clusterT : null;
}

/** 全池回测判决：每套策略的聚类稳健 t 等。由 scripts/strategy-verdict.ts 每日刷新。 */
export type BacktestVerdict = { clusterT: number; excess: number; n: number; days: number };
export type BacktestVerdictsFile = { at: string; lookback: number; universe: number; strategies: Record<string, BacktestVerdict> };

export function backtestVerdictsPath(): string {
  return posixJoin(process.env.CHIHENG_DATA_DIR ?? posixJoin(process.cwd(), "data"), "strategy-verdicts.json");
}

/** 读回测判决；文件不在 / 格式坏当「没有」。 */
export async function readBacktestVerdicts(): Promise<Record<string, BacktestVerdict>> {
  try {
    const { readFile } = await fsApi();
    const parsed = JSON.parse(await readFile(backtestVerdictsPath(), "utf8")) as BacktestVerdictsFile;
    return (parsed?.strategies && typeof parsed.strategies === "object") ? parsed.strategies : {};
  } catch {
    return {};
  }
}

/** 两个交易日之间隔了多少个交易日（不含 from，含 to）。全程按 UTC 日期步进，不依赖运行时区。 */
export function tradingDaysBetween(from: string, to: string): number {
  if (!(from < to)) return 0;
  let count = 0;
  let cursor = new Date(`${from}T00:00:00Z`).getTime();
  const end = new Date(`${to}T00:00:00Z`).getTime();
  while (cursor < end) {
    cursor += 24 * 60 * 60 * 1000;
    const iso = new Date(cursor).toISOString().slice(0, 10);
    if (isTradingDay(iso)) count += 1;
  }
  return count;
}

export type GateDecision =
  | { action: "disable"; next: GateRecord; reason: string }
  | { action: "parole"; next: GateRecord; reason: string }
  | { action: "restore"; next: null; reason: string }
  | { action: "none"; next: GateRecord | null; reason: string };

/**
 * 闸门用的 t：有平仓日就用聚类稳健 t + 最少交易日门槛，没有就退回 raw t。
 */
function gateT(tail: number[], dates?: string[]): number | null {
  if (tail.length < STRATEGY_GATE.window) return null;
  if (dates && dates.length === tail.length) {
    const distinctDays = new Set(dates).size;
    // 天数不够：20 笔可能只落在 2 天，信噪比没有意义，不判决（交给回测判决）
    if (distinctDays < STRATEGY_GATE.minDays) return null;
    return clusterTStat(tail, dates);
  }
  return tStat(tail);
}

/**
 * 对一套策略做一次判决。纯函数：传入该策略按平仓日排序的逐笔净收益、
 * 当前状态记录和今天日期，返回该做什么。
 *
 * `dates`（与 rets 对齐的平仓日）可选：传了就按聚类稳健 t + 最少交易日门槛判决，
 * 不传退回老的 raw t（历史测试 / 调用方兼容）。
 */
export function evaluateGate(input: {
  rets: number[];
  record: GateRecord | null;
  today: string;
  dates?: string[];
}): GateDecision {
  const { rets, record, today, dates } = input;
  // 假释期间只认假释之后（since 起）的样本：停用前的老样本不能替假释期背书。
  // 没有 dates 无法按日期截断时退回旧行为（历史测试/调用方兼容）。
  const scoped =
    record != null && record.state === "paroled" && dates != null && dates.length === rets.length
      ? { rets: rets.filter((_, i) => dates[i]! >= record.since), dates: dates.filter((d) => d >= record.since) }
      : { rets, dates };
  const tail = scoped.rets.slice(-STRATEGY_GATE.window);
  const tailDates = scoped.dates ? scoped.dates.slice(-STRATEGY_GATE.window) : undefined;
  const t = gateT(tail, tailDates);

  if (!record) {
    if (t != null && t <= STRATEGY_GATE.disableT) {
      const reason = `最近 ${STRATEGY_GATE.window} 笔已平仓、t=${t.toFixed(2)} ≤ ${STRATEGY_GATE.disableT}，判定策略失效`;
      return {
        action: "disable",
        next: { state: "disabled", since: today, cooldownDays: STRATEGY_GATE.cooldownDays, strikes: 1, reason },
        reason,
      };
    }
    return { action: "none", next: null, reason: "" };
  }

  if (record.state === "disabled") {
    const waited = tradingDaysBetween(record.since, today);
    if (waited >= record.cooldownDays) {
      const reason = `冷却 ${waited} 个交易日已满（${record.cooldownDays}），假释观察：每天限 1 只`;
      return { action: "parole", next: { ...record, state: "paroled", since: today }, reason };
    }
    return { action: "none", next: record, reason: "" };
  }

  // paroled
  if (t != null && t <= STRATEGY_GATE.disableT) {
    const cooldown = Math.min(record.cooldownDays * 2, STRATEGY_GATE.maxCooldownDays);
    const reason = `假释期间再次失效：最近 ${STRATEGY_GATE.window} 笔 t=${t.toFixed(2)} ≤ ${STRATEGY_GATE.disableT}，冷却翻倍至 ${cooldown} 个交易日`;
    return {
      action: "disable",
      next: { state: "disabled", since: today, cooldownDays: cooldown, strikes: record.strikes + 1, reason },
      reason,
    };
  }
  if (t != null && t > STRATEGY_GATE.restoreT) {
    return { action: "restore", next: null, reason: `假释样本转正：最近 ${STRATEGY_GATE.window} 笔 t=${t.toFixed(2)} > ${STRATEGY_GATE.restoreT}，恢复每天 10 只` };
  }
  return { action: "none", next: record, reason: "" };
}
