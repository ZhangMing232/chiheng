/**
 * 跟单建议：从账本算「每个策略/变体已落袋的真实战绩」，给开仓推送打标。
 *
 * 为什么要有它（用户 2026-12-16「看推送不知道是哪个策略选出来的，跟单老亏钱」）：
 *   开仓推送原来只报「买了什么、什么价、止损目标」，不带策略战绩；而且变体名
 *   是英文 slug（value-stop10 / rebound-hold12），用户看不懂哪个能跟。
 *   本模块把账本里**已平仓（落袋）**的笔按 style/variant 聚合成胜率 + 均收益，
 *   再打成「重点跟 / 稳着跟 / 底仓·别追 / 别跟 / 样本少·观察」五档，
 *   并把变体英文 id 换成中文名（来自 challengers.json）。
 *
 * 铁律：
 *   - **只算已平仓**：浮仓的浮盈不算战绩（跟单要看真落袋，不看纸面富贵）。
 *   - 扣费口径与 exitPct 一致（往返 0.302%），不虚高。
 *   - 纯函数、零 IO：账本和 challengers 由调用方读好喂进来。
 *   - 样本少（<10 笔）只标「观察」，不吹「重点跟」——14 笔 79% 也可能是运气。
 */

import type { EventDay, EventTrade } from "./trade-events.ts";
import { ROUND_TRIP_PCT } from "./trade-events.ts";

/** 与 trade-events.exitPct 同一权威口径（从 fill-model.roundTripFee 派生，不再手写常量）。 */
export { ROUND_TRIP_PCT };

export type ClosedStat = { n: number; wins: number; avgPct: number };

/** 一笔的策略键：有变体用 style/variant，否则用 style。 */
export function strategyKey(t: EventTrade): string {
  return t.variant ? `${t.style ?? "?"}/${t.variant}` : (t.style ?? "?");
}

/**
 * 只按已平仓的笔算战绩（浮仓不算）。
 * 返回 key → { n 笔数, wins 胜数, avgPct 落袋均收益% }。
 */
export function computeClosedStats(days: EventDay[]): Record<string, ClosedStat> {
  const acc: Record<string, ClosedStat> = {};
  for (const d of days) {
    for (const t of d.trades) {
      if (t.exit == null || !(t.entry > 0)) continue; // 浮仓 / 脏数据不算
      // 研究仓（strategyId）和前瞻观察腿（variant=foresight）不属于跟单账户，
      // 不能进“重点跟/别跟”的战绩样本。
      if (t.strategyId || t.variant === "foresight") continue;
      const key = strategyKey(t);
      const a = (acc[key] ??= { n: 0, wins: 0, avgPct: 0 });
      const net = (t.exit / t.entry - 1) * 100 - ROUND_TRIP_PCT;
      a.n += 1;
      if (net > 0) a.wins += 1;
      a.avgPct += net;
    }
  }
  for (const a of Object.values(acc)) a.avgPct = a.n > 0 ? a.avgPct / a.n : 0;
  return acc;
}

export type FollowTag = { text: string; tone: "strong" | "steady" | "base" | "bad" | "observe" };

/** 最少落袋笔数——低于这个数不给「重点跟/别跟」的强结论。 */
export const MIN_FOLLOW_SAMPLES = 10;

/**
 * 给一笔开仓打跟单标记。
 * 规则（用户要的「跟谁」直接写进推送）：
 *   - 落袋 ≥10 笔、胜率≥50%、均收益≥+1% → 重点跟
 *   - 落袋 ≥10 笔、胜率≥50%、均收益 0~+1% → 稳着跟
 *   - 落袋 ≥10 笔、胜率<45% 或均收益<0 → 别跟
 *   - 母策略（无变体）的 value/despair → 底仓·别追（长期底仓不是每日机会）
 *   - 其余（样本少 / 中间态）→ 样本少·观察
 */
export function followTagOf(t: EventTrade, stats: Record<string, ClosedStat>): FollowTag {
  const s = stats[strategyKey(t)];
  if (!s || s.n < MIN_FOLLOW_SAMPLES) {
    const isBase = !t.variant && (t.style === "value" || t.style === "despair");
    return isBase
      ? { text: "底仓·别追", tone: "base" }
      : { text: `样本少·观察(${s?.n ?? 0}笔)`, tone: "observe" };
  }
  const win = s.wins / s.n;
  if (win >= 0.5 && s.avgPct >= 1) return { text: `重点跟(${s.n}笔${(win * 100).toFixed(0)}%胜+${s.avgPct.toFixed(1)}%)`, tone: "strong" };
  if (win >= 0.5 && s.avgPct >= 0) return { text: `稳着跟(${s.n}笔${(win * 100).toFixed(0)}%胜+${s.avgPct.toFixed(1)}%)`, tone: "steady" };
  if (win < 0.45 || s.avgPct < 0) return { text: `别跟(${s.n}笔${(win * 100).toFixed(0)}%胜${s.avgPct >= 0 ? "+" : ""}${s.avgPct.toFixed(1)}%)`, tone: "bad" };
  return { text: `观察(${s.n}笔${(win * 100).toFixed(0)}%胜)`, tone: "observe" };
}

/** 把 challengers 的 {id,name} 变成查表：变体英文 id → 中文名。 */
export function variantNameMap(list: { id: string; name?: string }[]): Record<string, string> {
  const m: Record<string, string> = {};
  for (const c of list) if (c.name) m[c.id] = c.name;
  return m;
}

/**
 * 造一个给 formatOpen/formatOpensBatch 用的「策略名」回调：
 * 变体优先显示中文名（challengers 的 name），退回英文 id；母策略由调用方的 styleName 兜。
 */
export function makeStrategyNamer(
  base: (id?: string) => string,
  variantNames: Record<string, string>,
): (style?: string, variant?: string) => string {
  return (style, variant) => {
    // foresight 是 relay 名下的前瞻腿（variant=foresight，challengers 里没这条），
    // 给个中文名，别露英文 slug。
    if (variant === "foresight") return "前瞻腿";
    if (variant) return variantNames[variant] ?? variant;
    return base(style);
  };
}

/** 造一个给 formatOpen/formatOpensBatch 用的「跟单标记」回调。 */
export function makeFollowAdvicer(days: EventDay[]): (t: EventTrade) => string {
  const stats = computeClosedStats(days);
  return (t) => followTagOf(t, stats).text;
}

/**
 * 挂单推送用：按中文策略标签粗判跟单标记。
 * reviewed.json 的信号只有中文 strategy（低估值/绝望底仓/热点·题材补涨），没有 style id，
 * 这里按关键词映射到账本里对应策略的已落袋战绩。显示层提示，不参与任何判决。
 */
export function tagForStrategyLabel(label: string, days: EventDay[]): FollowTag {
  const stats = computeClosedStats(days);
  const keyHints: Record<string, string[]> = {
    "低估值": ["value"],
    "绝望底仓": ["despair"],
    "热点·题材补涨": ["relay"],
    "题材补涨": ["relay"],
  };
  const prefix = Object.entries(keyHints).find(([k]) => label.includes(k))?.[1] ?? [];
  // 2026-12-18 修（要求2）：只取母策略自己的战绩，不把它的变体（value/*）合并进来。
  // 挂单信号的中文标签（「低估值」）指的就是母策略本身；把变体成绩并进来会
  // 稀释/放大母体战绩，等于混用了两者的样本。变体有各自的精确标记路径（followTagOf）。
  const key = prefix.find((p) => stats[p] != null);
  const merged: ClosedStat = key ? { ...stats[key] } : { n: 0, wins: 0, avgPct: 0 };
  if (merged.n < MIN_FOLLOW_SAMPLES) {
    const isBase = label.includes("低估值") || label.includes("绝望底仓");
    return isBase ? { text: "底仓·别追", tone: "base" } : { text: `样本少·观察(${merged.n}笔)`, tone: "observe" };
  }
  const win = merged.wins / merged.n;
  if (win >= 0.5 && merged.avgPct >= 1) return { text: `重点跟(${merged.n}笔${(win * 100).toFixed(0)}%胜+${merged.avgPct.toFixed(1)}%)`, tone: "strong" };
  if (win >= 0.5 && merged.avgPct >= 0) return { text: `稳着跟(${merged.n}笔${(win * 100).toFixed(0)}%胜+${merged.avgPct.toFixed(1)}%)`, tone: "steady" };
  if (win < 0.45 || merged.avgPct < 0) return { text: `别跟(${merged.n}笔${(win * 100).toFixed(0)}%胜${merged.avgPct >= 0 ? "+" : ""}${merged.avgPct.toFixed(1)}%)`, tone: "bad" };
  return { text: `观察(${merged.n}笔)`, tone: "observe" };
}

/** 组装统一推送行所需的原始记录（挂单 signal 与开仓 trade 都能喂进来）。 */
export type TradeSource = {
  name: string;
  code: string;
  style?: string;
  variant?: string;
  buy: number | null;
  sell: number | null;
  stop: number | null;
  holdDays: number | null;
};

/**
 * 统一推送行的组装器（两条推送线共用）：给定账本 + 策略中文名解析，
 * 返回一个把原始记录变成 TradeLine 的函数（策略名 + 跟单标记都填好）。
 */
export function makeTradeLineBuilder(
  days: EventDay[],
  variantNames: Record<string, string>,
  baseName: (style?: string) => string,
): (s: TradeSource) => TradeSource & { strategy: string; tag: FollowTag } {
  const stats = computeClosedStats(days);
  const nameOf = makeStrategyNamer(baseName, variantNames);
  return (s) => {
    const probe: EventTrade = {
      id: s.code, name: s.name, entry: s.buy ?? 0, exit: null,
      style: s.style, variant: s.variant,
    };
    return {
      name: s.name,
      code: s.code,
      strategy: nameOf(s.style, s.variant),
      tag: followTagOf(probe, stats),
      buy: s.buy,
      sell: s.sell,
      stop: s.stop,
      holdDays: s.holdDays,
    };
  };
}
