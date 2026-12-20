/**
 * 只读探索：按 v3 预登记的 H4 定义，在「已看过的设计窗口」内做分段描述。
 * 这是探索性观察，不是 v3 确认窗口判决；不写 repo/data；H4 未实现为正式版本、未接 live。
 */
import { readFileSync, readdirSync, writeFileSync } from "node:fs";
import {
  findDeepValleySetups,
  deepValleyLimitForNextSession,
} from "@/lib/market/deep-valley";

const KLINE = "/Volumes/colorful/chiheng-snapshots/deep-valley-canonical-2026-12-21/run/data/backtest/kline-canonical";
const BENCH = "/Volumes/colorful/chiheng-snapshots/deep-valley-canonical-2026-12-21/benchmark-canonical/sh000300.json";
const WIN_START = "2025-12-09";
const WIN_END = "2026-12-18";
const MID = "2026-06-18";
const HORIZONS = [12, 20, 45];
const iso = (s) => String(s).slice(0, 10);

const benchRows = JSON.parse(readFileSync(BENCH, "utf8")).rows.map((r) => ({ date: iso(r.date), c: r.c }));
const benchClose = new Map(benchRows.map((r) => [r.date, r.c]));
const calendar = benchRows.map((r) => r.date);
const calIndex = new Map(calendar.map((d, i) => [d, i]));
const calAt = (d, h) => { const i = calIndex.get(d); return i === undefined || i + h < 0 || i + h >= calendar.length ? null : calendar[i + h]; };

const files = readdirSync(KLINE).filter((f) => f.endsWith(".json") && f !== "manifest.json");
const stocks = [];
for (const f of files) {
  const doc = JSON.parse(readFileSync(`${KLINE}/${f}`, "utf8"));
  const rows = (doc.rows ?? []).map((r) => ({ date: iso(r.date), o: r.o, h: r.h, l: r.l, c: r.c }));
  if (rows.length < 70) continue;
  const hi = doc.metadata?.historicalHigh?.value;
  if (!(Number.isFinite(hi) && hi > 0)) continue;
  const bars = rows.map((r) => ({ date: r.date, o: r.o, h: r.h, l: r.l, c: r.c }));
  const closeByDate = new Map(rows.map((r) => [r.date, r.c]));
  const events = [];
  try {
    const setups = findDeepValleySetups(bars, { priorHigh: hi });
    const idxOf = new Map(bars.map((b, i) => [b.date, i]));
    for (const s of setups) {
      const si = idxOf.get(s.stableDate);
      if (si === undefined) continue;
      // H4: 找 s 之后第一个 t，close(t) > mean(close(t-5)..close(t-1))，t 收盘后可知
      let tIdx = -1;
      for (let i = si + 1; i < bars.length; i += 1) {
        if (i < 5) continue;
        const mean5 = bars.slice(i - 5, i).reduce((a, b) => a + b.c, 0) / 5;
        if (bars[i].c > mean5) { tIdx = i; break; }
      }
      if (tIdx < 0) continue;
      const execIdx = tIdx + 1;
      if (execIdx >= bars.length) continue;
      const limit = deepValleyLimitForNextSession(bars, execIdx, 1); // mean(t-4..t)*1.01，不用 t+1 OHLC
      if (!limit) continue;
      const execDate = bars[execIdx].date;
      if (execDate < WIN_START || execDate > WIN_END) continue;
      if (bars[execIdx].l > limit.triggerPrice) continue; // t+1 未成交即作废
      events.push({ id: f.replace(/\.json$/, ""), buyDate: execDate, stableDate: s.stableDate });
    }
  } catch { /* 跳过 */ }
  stocks.push({ id: f.replace(/\.json$/, ""), closeByDate, events });
}
const stocksById = new Map(stocks.map((s) => [s.id, s]));
const all = stocks.flatMap((s) => s.events.map((e) => ({ ...e, id: s.id })));
function fwd(id, d, h) {
  const x = calAt(d, h); if (!x) return null;
  const e0 = stocksById.get(id)?.closeByDate.get(d), e1 = stocksById.get(id)?.closeByDate.get(x);
  const b0 = benchClose.get(d), b1 = benchClose.get(x);
  if (!(e0 > 0) || !(e1 > 0) || !(b0 > 0) || !(b1 > 0)) return null;
  return (e1 / e0 - 1) - (b1 / b0 - 1);
}
function agg(evs, h) {
  const xs = evs.map((e) => fwd(e.id, e.buyDate, h)).filter((x) => x !== null).sort((a, b) => a - b);
  if (!xs.length) return { n: 0 };
  return { n: xs.length, meanEx: xs.reduce((a, b) => a + b, 0) / xs.length,
    medianEx: xs[Math.floor(xs.length / 2)], winRate: xs.filter((x) => x > 0).length / xs.length };
}
const out = { meta: { note: "探索性观察非判决；已看过的设计窗口内按 H4 定义做分段；未跑确认窗口、未写 data", stocksLoaded: stocks.length, h4FillEvents: all.length }, horizons: {} };
for (const h of HORIZONS) out.horizons[`h${h}`] = agg(all, h);
out.segments = {
  first: { signals: all.filter((e) => e.buyDate < MID).length },
  second: { signals: all.filter((e) => e.buyDate >= MID).length },
};
for (const h of HORIZONS) {
  out.segments.first[`h${h}`] = agg(all.filter((e) => e.buyDate < MID), h);
  out.segments.second[`h${h}`] = agg(all.filter((e) => e.buyDate >= MID), h);
}
const OUT = process.argv[2];
if (OUT) writeFileSync(OUT, JSON.stringify(out, null, 2));
console.log(JSON.stringify(out, null, 2));
console.log(JSON.stringify(out, null, 2));
