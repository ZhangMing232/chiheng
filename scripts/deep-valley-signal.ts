/**
 * 深谷策略 · 每日观察名单（方案2：轻量观察，不碰真钱）。
 *
 * 收盘后跑：扫全市场 K 线缓存（data/backtest/kline/），找出「今天」满足深谷买点
 * （价格深跌65% + 周线J局部低点拐头 + 日线回踩MA5不破）的票，落盘
 * data/deep-valley-signals.json。只观察、不下单、不记账。
 *
 * 用法：node --experimental-strip-types --import ./scripts/alias.mjs scripts/deep-valley-signal.ts
 */
import { readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { kdj, type Bar, type KdjPoint } from "@/lib/market/kdj-macd";

const KLINE_DIR = "data/backtest/kline";
const OUT = "data/deep-valley-signals.json";
const DROP_PCT = 65;
const J_LOW = 40;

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

function avg(bars: Bar[], end: number, n: number): number {
  let s = 0;
  for (let i = end - n + 1; i <= end; i++) s += bars[i].c;
  return s / n;
}

const files = readdirSync(KLINE_DIR).filter((f) => /^(sh|sz)\d{6}\.json$/.test(f));
// 今天的日期 = 缓存里最新的交易日
let today = "";
const probe = JSON.parse(readFileSync(join(KLINE_DIR, files[0]!), "utf8")) as Bar[];
const probeBars = (Array.isArray(probe) ? probe : (probe as unknown as { bars?: Bar[] }).bars ?? []) as Bar[];
today = probeBars[probeBars.length - 1]?.date ?? "";

const capFile = JSON.parse(readFileSync("data/backtest/cap.json", "utf8")) as Record<string, number>;

const hits: { id: string; buy: number; dropPct: number; weeklyJ: number }[] = [];
for (const f of files) {
  const id = f.replace(".json", "");
  const raw = JSON.parse(readFileSync(join(KLINE_DIR, f), "utf8")) as Bar[];
  const arr = (Array.isArray(raw) ? raw : (raw as unknown as { bars?: Bar[] }).bars ?? []) as Bar[];
  const bars: Bar[] = arr.filter((b) => b && b.c > 0 && b.h > 0 && b.l > 0).map((b) => ({ ...b }));
  if (bars.length < 60) continue;

  // 可交易过滤：股价 >= 4、市值 >= 40 亿
  const lastClose = bars[bars.length - 1].c;
  if (lastClose < 4 || (capFile[id] ?? 0) < 40) continue;

  const weekly = toWeekly(bars);
  if (weekly.length < 8) continue;
  const WK = kdj(weekly.map((w) => ({ date: w.date, c: w.c, h: w.h, l: w.l })));

  // 历史最高价（周线 high）
  let histHigh = 0;
  for (const w of weekly) if (w.h > histHigh) histHigh = w.h;

  // 找「最近一次」周线J局部低点拐头
  let stableWeekIdx = -1;
  for (let w = weekly.length - 1; w >= 2; w--) {
    const k = WK[w], kp = WK[w - 1], kpp = WK[w - 2];
    if (!k || !kp || !kpp) continue;
    const drop = (1 - weekly[w].c / histHigh) * 100;
    if (drop < DROP_PCT) continue;
    if (kp.j < J_LOW && kp.j <= kpp.j && k.j > kp.j) { stableWeekIdx = w; break; }
  }
  if (stableWeekIdx < 0) continue;

  // 日线回踩 MA5 不破买点（复刻 buildDeepValleyMap）
  const stableDate = weekly[stableWeekIdx].date;
  const stableIdx = bars.findIndex((b) => b.date === stableDate);
  if (stableIdx < 0) continue;
  let firstAboveIdx = -1;
  for (let i = stableIdx; i < bars.length; i++) {
    if (i < 10) continue;
    if (bars[i].c > avg(bars, i, 5)) { firstAboveIdx = i; break; }
  }
  if (firstAboveIdx < 0) continue;
  let pullbackLowIdx = -1;
  let buyIdx = -1;
  for (let i = firstAboveIdx + 1; i < bars.length; i++) {
    if (i < 10) continue;
    const ma10 = avg(bars, i, 10), ma5 = avg(bars, i, 5);
    if (bars[i].c < ma5 && bars[i].c >= ma10 * 0.98) {
      pullbackLowIdx = i;
    } else if (pullbackLowIdx >= 0 && bars[i].c > ma5) {
      const j = i, k2 = j + 1;
      if (k2 < bars.length && k2 >= 5) {
        const ma5k = avg(bars, k2, 5);
        if (bars[k2].l <= ma5k * 1.01 && bars[k2].c > ma5k) {
          const m3 = k2 + 1;
          if (m3 < bars.length) buyIdx = m3;
        }
      }
      if (buyIdx < 0) buyIdx = j;
      break;
    }
  }
  if (buyIdx < 0) continue;

  // 只看「今天」的买点
  if (bars[buyIdx].date !== today) continue;

  const buy = bars[buyIdx].o ?? bars[buyIdx].c;
  // 深跌幅度统一用周线收盘价（和选股判定口径一致，不用日线买价，避免偏低）
  const dropPct = (1 - weekly[stableWeekIdx].c / histHigh) * 100;
  const weeklyJ = WK[stableWeekIdx]?.j ?? 0;
  hits.push({ id, buy, dropPct: Math.round(dropPct), weeklyJ: Math.round(weeklyJ) });
}

const payload = {
  at: new Date().toISOString(),
  tradingDay: today,
  count: hits.length,
  dropPct: DROP_PCT,
  signals: hits,
};
writeFileSync(OUT, JSON.stringify(payload, null, 2));
console.log(`深谷观察名单：${today} 共 ${hits.length} 个买点，已落盘 ${OUT}`);
for (const h of hits) {
  console.log(`  ${h.id}  买价 ${h.buy.toFixed(2)}  深跌 ${h.dropPct}%  周线J ${h.weeklyJ}`);
}
