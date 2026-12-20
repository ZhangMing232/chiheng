/**
 * 只读探索：深谷提速路径 A/B/C 的可行性数据核对。
 * 不写任何 repo/data 文件；结果只落 /tmp。全部为探索性观察，非判决，不触发任何策略动作。
 */
import { readFileSync, readdirSync, writeFileSync } from "node:fs";
import {
  buildDeepValleyBacktestSignals,
  deepValleyDailyTrigger,
} from "@/lib/market/deep-valley";

const KLINE = "/Volumes/colorful/chiheng-snapshots/deep-valley-canonical-2026-12-21/run/data/backtest/kline-canonical";
const BENCH = "/Volumes/colorful/chiheng-snapshots/deep-valley-canonical-2026-12-21/benchmark-canonical/sh000300.json";
const EARLY_END = "2025-12-08";   // 设计窗口前的早期段
const WIN_START = "2025-12-09";
const WIN_END = "2026-12-18";
const HORIZONS = [12, 20, 45];
const iso = (s) => String(s).slice(0, 10);

const benchRows = JSON.parse(readFileSync(BENCH, "utf8")).rows.map((r) => ({ date: iso(r.date), c: r.c }));
const benchClose = new Map(benchRows.map((r) => [r.date, r.c]));
const calendar = benchRows.map((r) => r.date);
const calIndex = new Map(calendar.map((d, i) => [d, i]));
const calAt = (date, h) => {
  const i = calIndex.get(date);
  if (i === undefined || i + h < 0 || i + h >= calendar.length) return null;
  return calendar[i + h];
};

const files = readdirSync(KLINE).filter((f) => f.endsWith(".json") && f !== "manifest.json");
const stocks = [];
for (const f of files) {
  const doc = JSON.parse(readFileSync(`${KLINE}/${f}`, "utf8"));
  const rows = (doc.rows ?? []).map((r) => ({ date: iso(r.date), o: r.o, h: r.h, l: r.l, c: r.c }));
  if (rows.length < 70) continue;
  const hi = doc.metadata?.historicalHigh?.value;
  if (!(Number.isFinite(hi) && hi > 0)) continue; // fail-closed，对齐 v1
  const bars = rows.map((r) => ({ date: r.date, o: r.o, h: r.h, l: r.l, c: r.c }));
  const closeByDate = new Map(rows.map((r) => [r.date, r.c]));
  let earlyRaw = 0, earlyFill = 0, winFill = 0;
  const winEvents = [];
  try {
    const sig = buildDeepValleyBacktestSignals(bars, { priorHigh: hi });
    const seen = new Set();
    for (const [asOf, s] of sig) {
      const vIdx = bars.findIndex((b) => b.date === s.validFor);
      if (vIdx < 0) continue;
      const fillable = !!deepValleyDailyTrigger(bars, vIdx, 1);
      if (asOf <= EARLY_END) {
        earlyRaw += 1;
        if (fillable) earlyFill += 1;
        continue;
      }
      if (asOf < WIN_START || asOf > WIN_END) continue;
      if (seen.has(s.stableDate)) continue; // 一个周线 setup 只消费一次
      if (!fillable) continue;
      seen.add(s.stableDate);
      winFill += 1;
      winEvents.push({ id: f.replace(/\.json$/, ""), asOf, buyDate: s.validFor, stableDate: s.stableDate });
    }
  } catch { /* 单票跳过 */ }
  stocks.push({ id: f.replace(/\.json$/, ""), closeByDate, earlyRaw, earlyFill, winFill, winEvents });
}

// 路径 A：早期段信号/买点统计
const earlyRaw = stocks.reduce((s, x) => s + x.earlyRaw, 0);
const earlyFill = stocks.reduce((s, x) => s + x.earlyFill, 0);
const earlyStocksWithRaw = stocks.filter((x) => x.earlyRaw > 0).length;
const earlyStocksWithFill = stocks.filter((x) => x.earlyFill > 0).length;

// 路径 B/C：已看过的设计窗口内的信号级前瞻（描述性，非判决）
function fwd(id, signalDate, h) {
  const exitDate = calAt(signalDate, h);
  if (!exitDate) return null;
  const e0 = stocksById.get(id)?.closeByDate.get(signalDate);
  const e1 = stocksById.get(id)?.closeByDate.get(exitDate);
  const b0 = benchClose.get(signalDate), b1 = benchClose.get(exitDate);
  if (!(e0 > 0) || !(e1 > 0) || !(b0 > 0) || !(b1 > 0)) return null;
  return { ex: (e1 / e0 - 1) - (b1 / b0 - 1), stockRet: e1 / e0 - 1, benchRet: b1 / b0 - 1 };
}
const stocksById = new Map(stocks.map((s) => [s.id, s]));
const allWinEvents = stocks.flatMap((s) => s.winEvents);
function agg(events, h) {
  const xs = events.map((e) => fwd(e.id, e.buyDate, h)).filter(Boolean).map((r) => r.ex).sort((a, b) => a - b);
  if (!xs.length) return { n: 0 };
  const mean = xs.reduce((a, b) => a + b, 0) / xs.length;
  return { n: xs.length, meanEx: mean, medianEx: xs[Math.floor(xs.length / 2)], winRate: xs.filter((x) => x > 0).length / xs.length };
}
const horizonStats = {};
for (const h of HORIZONS) horizonStats[`h${h}`] = agg(allWinEvents, h);

// 路径 C：设计窗口按信号日切成前后两半（描述性 walk-forward 分段）
const midDate = "2026-06-18"; // 250 交易日中点附近
const seg = { first: allWinEvents.filter((e) => e.buyDate < midDate), second: allWinEvents.filter((e) => e.buyDate >= midDate) };
const segmented = {};
for (const [name, evs] of Object.entries(seg)) {
  segmented[name] = { signals: evs.length };
  for (const h of HORIZONS) segmented[name][`h${h}`] = agg(evs, h);
}

// 早期段按 buyDate 有没有任何 setup 确认（进一步确认 KDJ 预热问题）
const earlyBuyDates = new Set();
for (const s of stocks) for (const e of s.winEvents) if (e.buyDate <= EARLY_END) earlyBuyDates.add(e.buyDate);

const out = {
  meta: {
    note: "全部为探索性观察，非判决；不写 repo/data，不触发任何策略动作",
    earlySegment: [null, EARLY_END], designWindow: [WIN_START, WIN_END],
    stocksLoaded: stocks.length, designWindowFillableSetups: allWinEvents.length,
  },
  pathA: {
    earlyRawSignals: earlyRaw, earlyFillableAsOf: earlyFill,
    stocksWithEarlyRaw: earlyStocksWithRaw, stocksWithEarlyFill: earlyStocksWithFill,
    comment: "earlyRaw/earlyFill 按 asOf<=2025-12-08 计；KDJ 周线需 18 周预热，65 交易日≈13 周，预期为 0",
  },
  pathB_horizonStats: horizonStats,
  pathC_segmented: segmented, midDate,
};
const OUT = process.argv[2];
if (OUT) writeFileSync(OUT, JSON.stringify(out, null, 2));
console.log(JSON.stringify(out, null, 2));
console.log(JSON.stringify(out, null, 2));
