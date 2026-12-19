/**
 * 低位企稳反转策略：完整买卖逻辑（2026-12-19 v3，测试驱动）。
 *
 * 用户实盘验证（天脉/五洲/慧博/大普微四个案例）：
 *
 * 买点：
 *   1. 周线低位：股价从历史高点深跌 >= dropPct，且周线 J 拐头向上 → 开启窗口
 *   2. 日线第一次金叉 → 第一只脚（记录，不买）
 *   3. 日线第二次金叉 + 站稳 MA10 → 买入（无前视：次日开盘买）
 *
 * 卖点（两道保险）：
 *   1. 日线预警：J 或 DIF 拐头向下
 *   2. 周线强制：周线 J 拐头向下 → 清仓
 *
 * 关键（2026-12-19 数据验证）：
 *   - 「金叉」= J 金叉 和 DIF 金叉 错开 1~2 天也算同一次（天脉 12-08 J金叉、12-09 DIF金叉）
 *   - 「低位」用价格深跌（跌幅%），不用 J 值（次新股 KDJ 初始化太慢，J 值反映不了跌幅）
 */
import { kdj, macd, type Bar, type KdjPoint, type MacdPoint } from "./kdj-macd.ts";

export function toWeekly(bars: Bar[]): Bar[] {
  const weeks = new Map<string, Bar[]>();
  for (const b of bars) {
    const d = new Date(b.date + "T00:00:00");
    const day = d.getDay();
    const diff = day === 0 ? 6 : day - 1;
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

/** J 金叉：今日 J 上穿 K 和 D。 */
function jCrossUp(cur: KdjPoint, prev: KdjPoint): boolean {
  return cur.j >= cur.k && cur.j >= cur.d && prev.j < prev.k && prev.j < prev.d;
}
/** DIF 金叉：DIF 上穿 DEA 且柱转红。 */
function difCrossUp(cur: MacdPoint, prev: MacdPoint): boolean {
  return cur.dif >= cur.dea && prev.dif < prev.dea && cur.hist > 0 && prev.hist <= 0;
}
/** J 拐头向下（单日）。 */
function jTurnDown(cur: KdjPoint, prev: KdjPoint): boolean {
  return cur.j < prev.j;
}
/** DIF 拐头向下（单日）。 */
function difTurnDown(cur: MacdPoint, prev: MacdPoint): boolean {
  return cur.dif < prev.dif;
}
/** J 连续2根拐头向下。 */
function jTurnDown2(K: (KdjPoint | null)[], i: number): boolean {
  const a = K[i - 1], b = K[i];
  return !!(a && b && a.j < (K[i - 2]?.j ?? Infinity) && b.j < a.j);
}
/** DIF 连续2根拐头向下。 */
function difTurnDown2(M: (MacdPoint | null)[], i: number): boolean {
  const a = M[i - 1], b = M[i];
  return !!(a && b && a.dif < (M[i - 2]?.dif ?? Infinity) && b.dif < a.dif);
}
/** 站上 MA n。 */
function aboveMa(bars: Bar[], i: number, n: number): boolean {
  if (i < n - 1) return false;
  let s = 0;
  for (let j = i - n + 1; j <= i; j++) s += bars[j].c;
  return bars[i].c > s / n;
}

export type TradeEvent = {
  buyDate: string;
  buy: number;
  warnDate: string | null;
  exitDate: string | null;
  exit: number | null;
  state: "open" | "warned" | "closed";
};

/** 判断某日是否是「金叉事件」：最近 3 天内 J 金叉 和 DIF 金叉 都出现过（错开 1~2 天算同一次）。 */
function isCrossEvent(K: (KdjPoint | null)[], M: (MacdPoint | null)[], i: number): boolean {
  if (i < 2) return false;
  let hasJ = false, hasD = false;
  for (let t = Math.max(1, i - 2); t <= i; t++) {
    const k = K[t], kp = K[t - 1], m = M[t], mp = M[t - 1];
    if (!k || !kp || !m || !mp) continue;
    if (jCrossUp(k, kp)) hasJ = true;
    if (difCrossUp(m, mp)) hasD = true;
  }
  return hasJ && hasD;
}

/**
 * 完整策略状态机。返回最近一次完整交易。
 */
export function runTrade(bars: Bar[], opts: { dropPct?: number } = {}): TradeEvent | null {
  const dropPct = opts.dropPct ?? 40;
  if (bars.length < 60) return null;

  const K = kdj(bars);
  const M = macd(bars);
  const weekly = toWeekly(bars);
  const WK = kdj(weekly);

  // 每个日线日期 → 该日之前最近一个已收盘周索引
  const dayWeekIdx = (dayDate: string): number => {
    let best = -1;
    for (let w = 0; w < weekly.length; w++) {
      if (weekly[w].date <= dayDate) best = w;
      else break;
    }
    return best;
  };

  const trades: TradeEvent[] = [];

  // 低位背景：价格深跌（全程判断，因为已经在低位）
  let histHigh = -Infinity;
  for (const w of weekly) if (w.h > histHigh) histHigh = w.h;

  let weeklyTurnedUp = false; // 周线 J 拐头向上（硬起点，之前一切金叉都忽略）
  let sawFirstCross = false; // 周线拐头后，已见第一次金叉
  let pulledBack = false;    // 第一次金叉后经历了回调
  let buyIdx = -1;

  for (let i = 10; i < bars.length - 1; i++) {
    const wi = dayWeekIdx(bars[i].date);
    if (wi < 2) continue;
    const k = K[i], kp = K[i - 1], m = M[i], mp = M[i - 1];
    if (!k || !kp || !m || !mp) continue;

    const wkJ = WK[wi], wkJPrev = WK[wi - 1];
    const weeklyTurnDown = wkJ && wkJPrev ? wkJ.j < wkJPrev.j : false;
    const weeklyTurnUp = wkJ && wkJPrev ? wkJ.j > wkJPrev.j : false;

    // ── 买入后：两道保险卖点，谁先触发谁卖 ──
    if (buyIdx >= 0) {
      // 第一道：日线 J 或 DIF 连续2根拐头向下
      const dailyExit = jTurnDown2(K, i) || difTurnDown2(M, i);
      // 第二道：周线 J 拐头向下
      const weeklyExit = weeklyTurnDown;
      if (dailyExit || weeklyExit) {
        const buy = bars[buyIdx].o ?? bars[buyIdx].c;
        const exit = bars[i].c;
        trades.push({
          buyDate: bars[buyIdx].date, buy,
          warnDate: null,
          exitDate: bars[i].date, exit, state: "closed",
        });
        weeklyTurnedUp = false; sawFirstCross = false; pulledBack = false; buyIdx = -1;
      }
      continue;
    }

    // ── 低位背景：价格深跌（低于历史高点的 dropPct%）──
    const drop = (1 - bars[i].c / histHigh) * 100;
    if (drop < dropPct) continue; // 没跌够深，不参与

    // ── 周线拐头向上 = 硬起点（第一次出现后才开始看金叉）──
    if (!weeklyTurnedUp) {
      if (weeklyTurnUp) {
        weeklyTurnedUp = true;
        sawFirstCross = false;
        pulledBack = false;
      }
      continue; // 周线还没拐头，这天不参与
    }

    // 周线拐头向下 = 起点失效，重置
    if (weeklyTurnDown) {
      weeklyTurnedUp = false;
      sawFirstCross = false;
      pulledBack = false;
      continue;
    }

    // 金叉事件（只在"未金叉"或"已回调后"才判定，避免同一次金叉因窗口重叠被算多次）
    let cross = false;
    if (!sawFirstCross || pulledBack) {
      cross = isCrossEvent(K, M, i);
    }
    // 日线回调（J 或 DIF 拐头向下）
    const pullback = jTurnDown(k, kp) || difTurnDown(m, mp);

    if (!sawFirstCross && cross) {
      sawFirstCross = true;
      pulledBack = false;
      continue;
    }
    if (sawFirstCross && !pulledBack && pullback) {
      pulledBack = true;
      continue;
    }
    if (sawFirstCross && pulledBack && cross && aboveMa(bars, i, 10)) {
      buyIdx = i + 1;
    }
  }

  // 数据末尾仍持有的（主循环已遍历到结尾，说明到数据结束都没触发卖点）
  if (buyIdx >= 0 && buyIdx < bars.length) {
    const buy = bars[buyIdx].o ?? bars[buyIdx].c;
    trades.push({
      buyDate: bars[buyIdx].date, buy,
      warnDate: null,
      exitDate: null, exit: null,
      state: "open",
    });
  }

  return trades.length > 0 ? trades[trades.length - 1] : null;
}
