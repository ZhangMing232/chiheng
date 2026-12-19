/**
 * 深谷（Deep Valley）策略 · 卖点对比扫描。
 *
 * 买点固定：价格深跌 60% + 周线 J 拐头 + 日线回踩 MA5 不破。
 * 对比四种卖法，看哪个收益最高、回撤最小：
 *   A. 固定持有 10 日
 *   B. 固定持有 20 日
 *   C. 日线连续2根拐头向下（J 或 DIF）→ 卖
 *   D. 周线 J 拐头向下 → 卖
 *   E. 两道保险：日线连续2根拐头（预警）或 周线拐头（强制）谁先谁卖
 *
 * 只读，不写数据。
 */
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { kdj, macd, type Bar, type KdjPoint, type MacdPoint } from "@/lib/market/kdj-macd";

const KLINE_DIR = "data/backtest/kline";
const files = readdirSync(KLINE_DIR).filter((f) => /^(sh|sz)\d{6}\.json$/.test(f));
const capFile = JSON.parse(readFileSync("data/backtest/cap.json", "utf8")) as Record<string, number>;
const DROP_PCT = 60;

function toWeekly(bars: Bar[]): Bar[] {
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
  return [...weeks.entries()].sort().map(([_, list]) => ({
    date: list[list.length - 1].date,
    c: list[list.length - 1].c,
    h: Math.max(...list.map((x) => x.h)),
    l: Math.min(...list.map((x) => x.l)),
  }));
}

function weeklyStable(weekly: Bar[], i: number, K: (KdjPoint | null)[], dropPct: number): boolean {
  if (i < 3) return false;
  const k = K[i], kp = K[i - 1], kpp = K[i - 2];
  if (!k || !kp || !kpp) return false;
  let histHigh = 0;
  for (let w = 0; w <= i; w++) if (weekly[w].h > histHigh) histHigh = weekly[w].h;
  const drop = (1 - weekly[i].c / histHigh) * 100;
  if (drop < dropPct) return false;
  return kp.j <= kpp.j && kp.j < 30 && k.j > kp.j;
}

function firstWeeklyStable(weekly: Bar[], K: (KdjPoint | null)[], dropPct: number): string | null {
  for (let i = weekly.length - 1; i >= 2; i--) {
    if (weeklyStable(weekly, i, K, dropPct)) return weekly[i].date;
  }
  return null;
}

function avg(bars: Bar[], end: number, n: number): number {
  let s = 0;
  for (let i = end - n + 1; i <= end; i++) s += bars[i].c;
  return s / n;
}

function findBuyPoint(bars: Bar[], weekStableDate: string): { date: string; buy: number } | null {
  const stableIdx = bars.findIndex((b) => b.date === weekStableDate);
  if (stableIdx < 0) return null;
  let firstAboveIdx = -1;
  for (let i = stableIdx; i < bars.length; i++) {
    if (i < 10) continue;
    if (bars[i].c > avg(bars, i, 5)) { firstAboveIdx = i; break; }
  }
  if (firstAboveIdx < 0) return null;
  let pullbackLowIdx = -1;
  for (let i = firstAboveIdx + 1; i < bars.length; i++) {
    if (i < 10) continue;
    const ma10 = avg(bars, i, 10), ma5 = avg(bars, i, 5);
    if (bars[i].c < ma5 && bars[i].c >= ma10 * 0.98) {
      pullbackLowIdx = i;
    } else if (pullbackLowIdx >= 0 && bars[i].c > ma5) {
      const j = i, k = j + 1;
      if (k < bars.length && k >= 5) {
        const ma5k = avg(bars, k, 5);
        if (bars[k].l <= ma5k * 1.03 && bars[k].c > ma5k) {
          const m = k + 1;
          if (m < bars.length) return { date: bars[m].date, buy: bars[m].o ?? bars[m].c };
        }
      }
      return { date: bars[j].date, buy: bars[j].c };
    }
  }
  return null;
}

// 一笔交易：买入后，用不同卖法算收益
type Trade = { buyDate: string; buyIdx: number; buy: number };
const mean = (xs: number[]) => (xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : 0);
const winRate = (xs: number[]) => (xs.length ? xs.filter((x) => x > 0).length / xs.length * 100 : 0);
const maxDrawdown = (rets: number[]) => {
  // 用累计净值算最大回撤
  let peak = 0, eq = 1, maxDd = 0;
  for (const r of rets) {
    eq *= 1 + r / 100;
    if (eq > peak) peak = eq;
    const dd = (eq / peak - 1) * 100;
    if (dd < maxDd) maxDd = dd;
  }
  return maxDd;
};

// 收集所有买点
const trades: { id: string; bars: Bar[]; trade: Trade }[] = [];
for (const f of files) {
  const id = f.replace(".json", "");
  const raw = JSON.parse(readFileSync(join(KLINE_DIR, f), "utf8")) as any;
  const arr = (Array.isArray(raw) ? raw : raw.bars ?? []) as any[];
  const bars: Bar[] = arr.filter((b) => b && b.c > 0 && b.h > 0 && b.l > 0).map((b) => ({ date: b.date, c: b.c, h: b.h, l: b.l, o: b.o ?? b.c }));
  if (bars.length < 60) continue;
  const weekly = toWeekly(bars);
  const K = kdj(weekly);
  const stable = firstWeeklyStable(weekly, K, DROP_PCT);
  if (!stable) continue;
  const sig = findBuyPoint(bars, stable);
  if (!sig) continue;
  if (sig.buy < 4 || (capFile[id] ?? 0) < 40) continue;
  const buyIdx = bars.findIndex((b) => b.date === sig.date);
  if (buyIdx < 0) continue;
  trades.push({ id, bars, trade: { buyDate: sig.date, buyIdx, buy: sig.buy } });
}

// 卖法 A/B：固定持有
function sellFixed(t: { bars: Bar[]; trade: Trade }, holdDays: number): number | null {
  const { bars, trade } = t;
  const j = trade.buyIdx + holdDays;
  if (j >= bars.length) return null;
  return (bars[j].c / trade.buy - 1) * 100;
}

// 卖法 C：日线连续2根拐头向下
function sellDailyTurn(t: { bars: Bar[]; trade: Trade }): number | null {
  const { bars, trade } = t;
  const K = kdj(bars), M = macd(bars);
  const jTurnDown2 = (i: number) => {
    const a = K[i - 1], b = K[i];
    return !!(a && b && a.j < (K[i - 2]?.j ?? Infinity) && b.j < a.j);
  };
  const difTurnDown2 = (i: number) => {
    const a = M[i - 1], b = M[i];
    return !!(a && b && a.dif < (M[i - 2]?.dif ?? Infinity) && b.dif < a.dif);
  };
  for (let i = trade.buyIdx + 2; i < bars.length; i++) {
    if (jTurnDown2(i) || difTurnDown2(i)) {
      return (bars[i].c / trade.buy - 1) * 100;
    }
  }
  return null;
}

// 卖法 D：周线 J 拐头向下
function sellWeeklyTurn(t: { bars: Bar[]; trade: Trade }): number | null {
  const { bars, trade } = t;
  const weekly = toWeekly(bars);
  const WK = kdj(weekly);
  const buyDate = trade.buyDate;
  // 找买入后第一根周线 J 拐头向下
  for (let w = 1; w < weekly.length; w++) {
    if (weekly[w].date < buyDate) continue;
    const a = WK[w], b = WK[w - 1];
    if (a && b && a.j < b.j) {
      // 用该周最后一天收盘卖出
      const exitIdx = bars.findIndex((bb) => bb.date >= weekly[w].date);
      if (exitIdx >= 0 && exitIdx > trade.buyIdx) return (bars[exitIdx].c / trade.buy - 1) * 100;
    }
  }
  return null;
}

// 卖法 E：两道保险（日线连续2根拐头 或 周线拐头，谁先谁卖）
function sellBoth(t: { bars: Bar[]; trade: Trade }): number | null {
  const { bars, trade } = t;
  const K = kdj(bars), M = macd(bars);
  const weekly = toWeekly(bars);
  const WK = kdj(weekly);
  const jTurnDown2 = (i: number) => {
    const a = K[i - 1], b = K[i];
    return !!(a && b && a.j < (K[i - 2]?.j ?? Infinity) && b.j < a.j);
  };
  const difTurnDown2 = (i: number) => {
    const a = M[i - 1], b = M[i];
    return !!(a && b && a.dif < (M[i - 2]?.dif ?? Infinity) && b.dif < a.dif);
  };
  const buyDate = trade.buyDate;
  // 遍历日线，日线拐头或周线拐头谁先谁卖
  for (let i = trade.buyIdx + 2; i < bars.length; i++) {
    if (jTurnDown2(i) || difTurnDown2(i)) return (bars[i].c / trade.buy - 1) * 100;
    // 检查周线是否拐头
    let w = -1;
    for (let ww = 0; ww < weekly.length; ww++) { if (weekly[ww].date <= bars[i].date) w = ww; else break; }
    if (w >= 1) {
      const a = WK[w], b = WK[w - 1];
      if (a && b && a.j < b.j) return (bars[i].c / trade.buy - 1) * 100;
    }
  }
  return null;
}

console.log(`深谷策略卖点对比（买点固定：深跌60%+周线拐头+日线回踩，共 ${trades.length} 笔）\n`);
const pad = (s: string, n: number) => s.padEnd(n);
console.log(pad("卖法", 22) + pad("样本", 8) + pad("均收益", 10) + pad("胜率", 8) + pad("最大回撤", 10));

const methods: { name: string; fn: (t: any) => number | null }[] = [
  { name: "A 固定持有10日", fn: (t) => sellFixed(t, 10) },
  { name: "B 固定持有20日", fn: (t) => sellFixed(t, 20) },
  { name: "C 日线连续2根拐头", fn: sellDailyTurn },
  { name: "D 周线拐头", fn: sellWeeklyTurn },
  { name: "E 两道保险", fn: sellBoth },
];

for (const m of methods) {
  const rets: number[] = [];
  for (const t of trades) {
    const r = m.fn(t);
    if (r != null) rets.push(r);
  }
  console.log(pad(m.name, 22) + pad(String(rets.length), 8) + pad(mean(rets).toFixed(2) + "%", 10) + pad(winRate(rets).toFixed(1) + "%", 8) + pad(maxDrawdown(rets).toFixed(1) + "%", 10));
}
