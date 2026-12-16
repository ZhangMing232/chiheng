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
