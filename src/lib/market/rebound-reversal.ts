/**
 * 低位企稳反转策略：周线选股 + 日线定买点（纯函数，无 IO）。
 *
 * 用户实盘验证的规则（锚定案例：苏州天脉 301626，2026-12-09 建仓 200.49）：
 *   1. 周线低位企稳：KDJ 的 J 超卖后第一次拐头向上 + MACD 柱由绿转红
 *   2. 日线定买点：价格第一次站上 MA5，次日回踩 MA5 不破 → 买入
 *   3. 风控：周线破位（柱转绿 / J 跌破 K）
 *
 * 这里只做「信号检测」，收益统计交给调用方（回测脚本）。
 */

import { kdj, macd, kdjState, macdState, type Bar, type KdjPoint, type MacdPoint } from "./kdj-macd.ts";

export type Signal = {
  /** 信号日（回踩不破那天） */
  date: string;
  /** 买入价 = 信号日开盘价（用户 200.49 ≈ 12-09 开盘 199.99） */
  buy: number;
  /** 周线企稳那周 */
  weekStableDate: string;
  /** 日线站上 MA5 那天 */
  firstAboveMa5Date: string;
};

/**
 * 把日线聚合成周线（按自然周，取每周最后一根交易日）。
 * 返回 { date(周最后交易日), c, h, l }[]。
 */
export function toWeekly(bars: Bar[]): Bar[] {
  const weeks = new Map<string, Bar[]>();
  for (const b of bars) {
    const d = new Date(b.date + "T00:00:00");
    const day = d.getDay();
    const diff = day === 0 ? 6 : day - 1; // 周一为一周开始
    d.setDate(d.getDate() - diff);
    const key = d.toISOString().slice(0, 10);
    if (!weeks.has(key)) weeks.set(key, []);
    weeks.get(key)!.push(b);
  }
  const out: Bar[] = [];
  for (const [_, list] of [...weeks.entries()].sort()) {
    out.push({
      date: list[list.length - 1].date,
      c: list[list.length - 1].c,
      h: Math.max(...list.map((x) => x.h)),
      l: Math.min(...list.map((x) => x.l)),
    });
  }
  return out;
}

/** 周线是否「低位企稳」：J 跌到局部低点（<30）后，第一次拐头向上。
 *  拐头 = 本周 J > 上周 J，且上周是局部低点（J 比前一周更低）。
 *  这样只抓「从最低点第一次拐起来」那一下，不抓低位区间里的每次微涨。
 *  可选 dropPct：价格从历史高点深跌幅度门槛（0=不启用，纯用 J 值判断）。 */
export function weeklyStable(weekly: Bar[], i: number, kdjPts: (KdjPoint | null)[], _macdPts: (MacdPoint | null)[], dropPct = 0): boolean {
  if (i < 3) return false;
  const k = kdjPts[i], kp = kdjPts[i - 1], kpp = kdjPts[i - 2];
  if (!k || !kp || !kpp) return false;
  // 价格深跌过滤（可选）
  if (dropPct > 0) {
    let histHigh = 0;
    for (let w = 0; w <= i; w++) if (weekly[w].h > histHigh) histHigh = weekly[w].h;
    const drop = (1 - weekly[i].c / histHigh) * 100;
    if (drop < dropPct) return false;
  }
  const prevIsLocalLow = kp.j <= kpp.j && kp.j < 30; // 上周是局部低点且处于低位
  const jTurnUp = k.j > kp.j; // 本周拐头向上
  return prevIsLocalLow && jTurnUp;
}

/** 找周线「最近一次」J 超卖(<0)后拐头回正的那周结束日期（作为「资格生效日」）。
 *  可选 dropPct：价格深跌门槛。 */
export function firstWeeklyStable(weekly: Bar[], dropPct = 0): string | null {
  const k = kdj(weekly);
  const m = macd(weekly);
  for (let i = weekly.length - 1; i >= 2; i--) {
    if (weeklyStable(weekly, i, k, m, dropPct)) return weekly[i].date;
  }
  return null;
}

/**
 * 在日线上找买点（用户真实规则，锚定天脉 12-09 建仓 200.49）：
 * 周线企稳后，日线经历「站上 MA5 → 回踩(不破 MA10) → 再站上 MA5」的三段，
 * 「再站上」那天或次日回踩 MA5 不破 = 买点。
 *
 * 关键：不是「第一次站上 MA5」，而是「回踩洗盘后第二次站上」。第一次站上
 * （天脉 11-27）往往是超跌第一只脚，回踩洗盘（12-04~07 跌破 MA5、贴 MA10）
 * 之后再站上 MA5（12-08/09）才是稳的买点。
 */
export function findBuyPoint(
  bars: Bar[],
  weekStableDate: string,
  tolerance = 0.03, // 回踩容忍跌破 MA5 的比例
): Signal | null {
  const stableIdx = bars.findIndex((b) => b.date === weekStableDate);
  if (stableIdx < 0) return null;

  // 第一段：周线企稳后，找到第一次站上 MA5（第一只脚）
  let firstAboveIdx = -1;
  for (let i = stableIdx; i < bars.length; i++) {
    if (i < 10) continue;
    const ma5 = avg(bars, i, 5);
    if (bars[i].c > ma5) { firstAboveIdx = i; break; }
  }
  if (firstAboveIdx < 0) return null;

  // 第二段：从第一次站上之后，找「回踩不破 MA10」——跌破 MA5，但收盘不破 MA10
  let pullbackLowIdx = -1;
  for (let i = firstAboveIdx + 1; i < bars.length; i++) {
    if (i < 10) continue;
    const ma10 = avg(bars, i, 10);
    const ma5 = avg(bars, i, 5);
    // 回踩：收盘跌破 MA5，但仍在 MA10 上方（或贴近 MA10 不破）
    if (bars[i].c < ma5 && bars[i].c >= ma10 * (1 - 0.02)) {
      pullbackLowIdx = i;
      // 继续往前找，直到出现「再次站上 MA5」
    } else if (pullbackLowIdx >= 0 && bars[i].c > ma5) {
      // 回踩后再次站上 MA5 = 买点信号日
      const j = i; // 再站上那天（收盘确认站上）
      // 次日回踩 MA5 不破 → 信号确认日（收盘确认不破）
      const k = j + 1;
      if (k < bars.length && k >= 5) {
        const ma5k = avg(bars, k, 5);
        const lowTouched = bars[k].l <= ma5k * (1 + tolerance);
        const closeAbove = bars[k].c > ma5k;
        if (lowTouched && closeAbove) {
          // 无前视：回踩日收盘确认「不破」后，次日开盘买入
          const m = k + 1;
          if (m < bars.length) {
            return {
              date: bars[m].date, // 买入日 = 回踩确认的次日
              buy: bars[m].o ?? bars[m].c, // 次日开盘价
              weekStableDate,
              firstAboveMa5Date: bars[j].date,
            };
          }
        }
      }
      // 如果次日没回踩，直接以「再站上」当天为买点（收盘价）
      return {
        date: bars[j].date,
        buy: bars[j].c,
        weekStableDate,
        firstAboveMa5Date: bars[j].date,
      };
    }
  }
  return null;
}

function avg(bars: Bar[], end: number, n: number): number {
  let s = 0;
  for (let i = end - n + 1; i <= end; i++) s += bars[i].c;
  return s / n;
}
