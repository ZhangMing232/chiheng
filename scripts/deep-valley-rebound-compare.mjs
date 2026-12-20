/**
 * 只读研究：深谷 v1 买点 vs rebound（as-of d60 最惨那批）信号重叠度 + 分层前瞻超额。
 * 不写任何 repo/data/strategies 文件；只用严格 K 线缓存与 deep-valley.ts 的实现。
 * 口径全部在报告里披露；本脚本只产出 JSON 到 stdout（默认）/ 指定路径。
 */
import { readFileSync, readdirSync, writeFileSync } from "node:fs";
import {
  buildDeepValleyBacktestSignals,
  deepValleyDailyTrigger,
} from "@/lib/market/deep-valley";

const KLINE_DIR = "/Volumes/colorful/chiheng-snapshots/deep-valley-canonical-2026-12-21/run/data/backtest/kline-canonical";
const BENCH = "/Volumes/colorful/chiheng-snapshots/deep-valley-canonical-2026-12-21/benchmark-canonical/sh000300.json";
const START = "2025-12-09";
const END = "2026-12-18";
const K_MAIN = 10;   // 复刻回测每日买入上限 MAX_POSITIONS=10
const K_SENS = 30;   // 敏感性：更宽的「最惨一批」
const HORIZONS = [12, 45];

const iso = (s) => String(s).slice(0, 10);

// ---- benchmark / calendar ----
const benchRaw = JSON.parse(readFileSync(BENCH, "utf8"));
const benchRows = benchRaw.rows.map((r) => ({ date: iso(r.date), c: r.c }));
const benchClose = new Map(benchRows.map((r) => [r.date, r.c]));
const calendar = benchRows.map((r) => r.date); // 全量交易日（升序）
const calIndex = new Map(calendar.map((d, i) => [d, i]));
const windowDates = calendar.filter((d) => d >= START && d <= END);
const calAt = (date, h) => {
  const i = calIndex.get(date);
  if (i === undefined || i + h >= calendar.length) return null;
  return calendar[i + h];
};

// ---- load stocks ----
const files = readdirSync(KLINE_DIR).filter((f) => f.endsWith(".json") && f !== "manifest.json");
const stocks = [];
let skipped = 0;
for (const f of files) {
  const doc = JSON.parse(readFileSync(`${KLINE_DIR}/${f}`, "utf8"));
  const rows = (doc.rows ?? []).map((r) => ({
    date: iso(r.date), o: r.o, h: r.h, l: r.l, c: r.c, amountYuan: r.amountYuan,
  }));
  if (rows.length < 70) { skipped += 1; continue; }
  const id = f.replace(/\.json$/, "");
  const bars = rows.map((r) => ({ date: r.date, o: r.o, h: r.h, l: r.l, c: r.c }));
  const hi = doc.metadata?.historicalHigh?.value;
  const hasPriorHigh = Number.isFinite(hi) && hi > 0;
  const closeByDate = new Map(rows.map((r) => [r.date, r.c]));
  // as-of d60 与可交易过滤（复刻 backtest.ts rebound 的价格/成交额门槛）
  const d60ByDate = new Map();
  const eligibleByDate = new Map();
  for (let i = 60; i < rows.length; i += 1) {
    const prev = rows[i - 60].c;
    if (!(prev > 0)) continue;
    const d60 = rows[i].c / prev - 1;
    d60ByDate.set(rows[i].date, d60);
    const amountWan = (rows[i].amountYuan ?? 0) / 10000;
    eligibleByDate.set(rows[i].date, rows[i].c >= 4 && amountWan >= 3000);
  }
  // 深谷 v1：用真实实现；缺可证明历史高点则 fail-closed 跳过（对齐 v1 复跑）
  let dv = [];
  if (hasPriorHigh) {
    try {
      const sig = buildDeepValleyBacktestSignals(bars, { priorHigh: hi });
      // 一个周线确认点(stableDate)只能消费一次——对齐 backtest.ts 的
      // consumedDeepValleySetups(`${id}:${setupDate}`)：取该 setup 首个可成交触发日。
      const seenSetup = new Set();
      for (const [asOf, s] of sig) {
        if (seenSetup.has(s.stableDate)) continue;
        const vIdx = bars.findIndex((b) => b.date === s.validFor);
        if (vIdx < 0) continue;
        // 触发日最低价到达限价 => 这才是「买点」，不是仅挂单
        if (deepValleyDailyTrigger(bars, vIdx, 1)) {
          seenSetup.add(s.stableDate);
          dv.push({ asOf, buyDate: s.validFor, stableDate: s.stableDate });
        }
      }
    } catch { /* 单票异常跳过，不影响整体 */ }
  }
  stocks.push({ id, rows, bars, closeByDate, d60ByDate, eligibleByDate, dv, hasPriorHigh });
}

// ---- daily rebound cohort (worst K by as-of d60 among eligible) ----
function buildReboundSet(K) {
  const candidates = new Map(); // date -> [{id,d60}]
  for (const s of stocks) {
    for (const [date, d60] of s.d60ByDate) {
      if (date < START || date > END) continue;
      if (!s.eligibleByDate.get(date)) continue;
      let arr = candidates.get(date);
      if (!arr) { arr = []; candidates.set(date, arr); }
      arr.push({ id: s.id, d60 });
    }
  }
  const set = new Map();
  for (const [date, arr] of candidates) {
    arr.sort((a, b) => a.d60 - b.d60); // 最惨（最负）在前
    set.set(date, new Set(arr.slice(0, K).map((x) => x.id)));
  }
  return set;
}
const reboundMain = buildReboundSet(K_MAIN);
const reboundSens = buildReboundSet(K_SENS);

// ---- deep valley buy-point set per day ----
const dvSet = new Map();
let dvRawCount = 0;
for (const s of stocks) {
  for (const ev of s.dv) {
    if (ev.buyDate < START || ev.buyDate > END) continue;
    let set = dvSet.get(ev.buyDate);
    if (!set) { set = new Set(); dvSet.set(ev.buyDate, set); }
    set.add(s.id);
    dvRawCount += 1;
  }
}

// ---- overlap metrics ----
function overlapStats(rebSet) {
  let r = 0, d = 0, both = 0;
  for (const date of windowDates) {
    const R = rebSet.get(date) ?? new Set();
    const D = dvSet.get(date) ?? new Set();
    r += R.size; d += D.size;
    for (const id of D) if (R.has(id)) both += 1;
  }
  const union = r + d - both;
  return {
    reboundEvents: r, deepEvents: d, both,
    pctDeepAlsoRebound: d ? both / d : null,
    pctReboundAlsoDeep: r ? both / r : null,
    jaccard: union ? both / union : null,
  };
}
const overlapMain = overlapStats(reboundMain);
const overlapSens = overlapStats(reboundSens);

// ±3 交易日窗口内，深谷买点票是否也出现在 rebound 名单
function overlapWindowTolerance(rebSet, tol) {
  let hit = 0, total = 0;
  const dates = windowDates;
  const idx = new Map(dates.map((d, i) => [d, i]));
  for (const [date, D] of dvSet) {
    const i = idx.get(date);
    if (i === undefined) continue;
    for (const id of D) {
      total += 1;
      let found = false;
      for (let j = Math.max(0, i - tol); j <= Math.min(dates.length - 1, i + tol); j += 1) {
        if (rebSet.get(dates[j])?.has(id)) { found = true; break; }
      }
      if (found) hit += 1;
    }
  }
  return { total, hit, pct: total ? hit / total : null };
}
const tol3 = overlapWindowTolerance(reboundMain, 3);

// 深谷买点票在信号前一日的 d60 分位（越低越超跌）；分位=当日 eligible 中 d60<=该票的比例
function deepOversoldPercentile() {
  // 预先按日排序 d60
  const sortedByDate = new Map();
  for (const s of stocks) {
    for (const [date, d60] of s.d60ByDate) {
      if (!s.eligibleByDate.get(date)) continue;
      let arr = sortedByDate.get(date);
      if (!arr) { arr = []; sortedByDate.set(date, arr); }
      arr.push(d60);
    }
  }
  for (const arr of sortedByDate.values()) arr.sort((a, b) => a - b);
  const pcts = [];
  for (const s of stocks) {
    for (const ev of s.dv) {
      if (ev.buyDate < START || ev.buyDate > END) continue;
      const prior = calAt(ev.buyDate, -1);
      const d60 = prior ? s.d60ByDate.get(prior) : undefined;
      if (d60 === undefined) continue;
      const arr = sortedByDate.get(prior);
      if (!arr || !arr.length) continue;
      let lo = 0, hi = arr.length;
      while (lo < hi) { const mid = (lo + hi) >> 1; if (arr[mid] <= d60) lo = mid + 1; else hi = mid; }
      pcts.push(lo / arr.length);
    }
  }
  pcts.sort((a, b) => a - b);
  const q = (p) => pcts.length ? pcts[Math.min(pcts.length - 1, Math.floor(p * pcts.length))] : null;
  return { n: pcts.length, p10: q(0.10), median: q(0.5), p90: q(0.9) };
}
const dvPct = deepOversoldPercentile();

// ---- layered forward excess ----
const closeAt = (id, date) => stocksById.get(id)?.closeByDate.get(date);
const stocksById = new Map(stocks.map((s) => [s.id, s]));

function fwdExcess(id, signalDate, h) {
  const exitDate = calAt(signalDate, h);
  if (!exitDate) return null;
  const e0 = closeAt(id, signalDate), e1 = closeAt(id, exitDate);
  const b0 = benchClose.get(signalDate), b1 = benchClose.get(exitDate);
  if (!(e0 > 0) || !(e1 > 0) || !(b0 > 0) || !(b1 > 0)) return null;
  const stockRet = e1 / e0 - 1;
  const benchRet = b1 / b0 - 1;
  return { ex: stockRet - benchRet, stockRet, benchRet, exitDate };
}

function aggregate(ids, h) {
  const xs = [];
  for (const { id, date } of ids) {
    const r = fwdExcess(id, date, h);
    if (r) xs.push(r);
  }
  if (!xs.length) return { n: 0 };
  const exs = xs.map((x) => x.ex).sort((a, b) => a - b);
  const mean = (a) => a.reduce((x, y) => x + y, 0) / a.length;
  const med = exs[Math.floor(exs.length / 2)];
  return {
    n: xs.length,
    meanEx: mean(exs),
    medianEx: med,
    winRate: exs.filter((x) => x > 0).length / exs.length,
    meanStockRet: mean(xs.map((x) => x.stockRet)),
    meanBenchRet: mean(xs.map((x) => x.benchRet)),
  };
}

function buildGroups(rebSet) {
  const g = { both: [], reboundOnly: [], deepOnly: [] };
  for (const date of windowDates) {
    const R = rebSet.get(date) ?? new Set();
    const D = dvSet.get(date) ?? new Set();
    for (const id of R) {
      if (D.has(id)) g.both.push({ id, date });
      else g.reboundOnly.push({ id, date });
    }
    for (const id of D) if (!R.has(id)) g.deepOnly.push({ id, date });
  }
  return g;
}
function layeredOf(groups) {
  const layered = {};
  for (const [g, ids] of Object.entries(groups)) {
    layered[g] = { signalEvents: ids.length };
    for (const h of HORIZONS) layered[g][`h${h}`] = aggregate(ids, h);
  }
  return layered;
}
const groups = buildGroups(reboundMain);
const layered = layeredOf(groups);
const layeredSens = layeredOf(buildGroups(reboundSens));

const out = {
  meta: {
    window: [START, END], windowTradingDays: windowDates.length,
    klineDir: KLINE_DIR, benchmark: "sh000300 (baostock, back-adjusted)",
    stocksLoaded: stocks.length, stocksSkippedShort: skipped,
    stocksWithPriorHigh: stocks.filter((s) => s.hasPriorHigh).length,
    totalDvBuySignalsInWindow: dvRawCount,
    reboundKMain: K_MAIN, reboundKSens: K_SENS,
    horizons: HORIZONS,
    rules: {
      deepValley: "deep-valley.ts buildDeepValleyBacktestSignals 默认 v1 参数(dropPct=65,jLow=40,turn,MA5*1.01)，priorHigh=metadata.historicalHigh.value；仅在触发日 low<=限价才计买点",
      rebound: "as-of d60=c[t]/c[t-60]-1（当日收盘可知）；eligible: c>=4 且 amount>=3000万；按 d60 升序取最惨 K 只",
      forward: "entry=信号日收盘(后复权)，exit=+h 交易日收盘；excess=个股收益-沪深300同期收益；缺任一价格则跳过该样本",
    },
  },
  overlapMain, overlapSens, tol3, dvPct, layered, layeredSens,
};
const OUT = process.argv[2];
if (OUT) writeFileSync(OUT, JSON.stringify(out, null, 2));
console.log(JSON.stringify(out, null, 2));
