/**
 * KDJ/MACD 信号严格搜索（预登记版，见 design/KDJ-MACD-信号搜索-预登记.md）。
 * 严格无前视：信号只用 as-of 收盘及之前；次日开盘买入；训练/样本外切分。
 * 只读严格 K 线缓存 + 基准，输出各信号在训练期/样本外期的超额与聚类 t。
 */
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { kdj, macd, type Bar, type KdjPoint, type MacdPoint } from "@/lib/market/kdj-macd";

const KLINE_DIR = "/Volumes/colorful/chiheng-snapshots/deep-valley-canonical-2026-12-21/run/data/backtest/kline-canonical";
const BENCH_PATH = "/Volumes/colorful/chiheng-snapshots/deep-valley-canonical-2026-12-21/benchmark-canonical/sh000300.json";
const CAP_PATH = "data/backtest/cap.json";
const SAMPLE = Number(process.env.SIG_SAMPLE ?? 800);
const HOLDS = [5, 10, 20];

const benchRaw = JSON.parse(readFileSync(BENCH_PATH, "utf8"));
const benchRows = (Array.isArray(benchRaw) ? benchRaw : benchRaw.bars ?? benchRaw.rows ?? []) as Bar[];
const benchClose = new Map(benchRows.map((b) => [b.date.slice(0, 10), b.c]));
const benchDates = [...benchClose.keys()].sort();
const capFile = JSON.parse(readFileSync(CAP_PATH, "utf8")) as Record<string, number>;

function benchRet(from: string, to: string): number {
  const c0 = benchClose.get(from), c1 = benchClose.get(to);
  return c0 && c1 ? c1 / c0 - 1 : 0;
}

type SignalName = "kdj_cross" | "j_oversold_turn" | "dif_cross" | "hist_first_red" | "double_cross" | "jturn_histRed";
type Trade = { date: string; ret: number; ex: number; hold: number };
const trades: Record<SignalName, Trade[]> = {
  kdj_cross: [], j_oversold_turn: [], dif_cross: [], hist_first_red: [], double_cross: [], jturn_histRed: [],
};

function jCross(k: KdjPoint, p: KdjPoint) { return k.j >= k.k && k.j >= k.d && p.j < p.k && p.j < p.d; }
function difCross(m: MacdPoint, p: MacdPoint) { return m.dif >= m.dea && p.dif < p.dea && m.hist > 0 && p.hist <= 0; }

const files = readdirSync(KLINE_DIR).filter((f) => /^(sh|sz)\d{6}\.json$/.test(f));
const step = Math.max(1, Math.floor(files.length / SAMPLE));
const chosen = files.filter((_, i) => i % step === 0).slice(0, SAMPLE);
console.log(`扫描 ${chosen.length} 只票（完整池 ${files.length}）…`);

for (const f of chosen) {
  const id = f.replace(".json", "");
  if ((capFile[id] ?? 0) < 40) continue;
  const raw = JSON.parse(readFileSync(join(KLINE_DIR, f), "utf8")) as Bar[] | { bars?: Bar[]; rows?: Bar[] };
  const arr = (Array.isArray(raw) ? raw : raw.bars ?? raw.rows ?? []) as Bar[];
  const bars = arr.filter((b) => b && b.c > 0 && b.h > 0 && b.l > 0).map((b) => ({ ...b, date: b.date.slice(0, 10) }));
  if (bars.length < 120) continue;
  const K = kdj(bars), M = macd(bars);
  const crossIdx: Record<SignalName, number[]> = {
    kdj_cross: [], j_oversold_turn: [], dif_cross: [], hist_first_red: [], double_cross: [], jturn_histRed: [],
  };
  for (let i = 30; i < bars.length - 1; i++) {
    const k = K[i], kp = K[i - 1], m = M[i], mp = M[i - 1];
    if (!k || !kp || !m || !mp) continue;
    if (jCross(k, kp)) crossIdx.kdj_cross.push(i);
    if (kp.j < 20 && k.j > kp.j) crossIdx.j_oversold_turn.push(i);
    if (difCross(m, mp)) crossIdx.dif_cross.push(i);
    // 柱连续5日绿后首次翻红
    if (m.hist > 0 && mp.hist <= 0) {
      let green = 0;
      for (let j = i - 1; j >= 0 && M[j]; j--) { if (M[j]!.hist <= 0) green++; else break; }
      if (green >= 5) crossIdx.hist_first_red.push(i);
    }
    // 共振：同日或邻近2日内 KDJ金叉+MACD金叉
    const kdRecent = crossIdx.kdj_cross.slice(-1)[0] === i || (i >= 2 && crossIdx.kdj_cross.includes(i - 1));
    const difRecent = crossIdx.dif_cross.slice(-1)[0] === i || (i >= 2 && crossIdx.dif_cross.includes(i - 1));
    if (kdRecent && difRecent) crossIdx.double_cross.push(i);
    if (kp.j < 20 && k.j > kp.j && m.hist > 0 && mp.hist <= 0) crossIdx.jturn_histRed.push(i);
  }
  // 各种信号：次日开盘买，持有 HOLDS
  for (const name of Object.keys(crossIdx) as SignalName[]) {
    for (const i of crossIdx[name]) {
      const buyIdx = i + 1;
      if (buyIdx >= bars.length) continue;
      const buy = bars[buyIdx].o;
      if (!(buy >= 4)) continue;
      for (const hold of HOLDS) {
        const exitIdx = buyIdx + hold - 1;
        if (exitIdx >= bars.length) continue;
        const exDate = bars[exitIdx].date;
        const ret = bars[exitIdx].c / buy - 1;
        const ex = ret - benchRet(bars[buyIdx].date, exDate);
        trades[name].push({ date: bars[buyIdx].date, ret, ex, hold });
      }
    }
  }
}

// 统计：训练期（前60%日期）vs 样本外（后40%）
const allDates = [...new Set(Object.values(trades).flat().map((t) => t.date))].sort();
const splitDate = allDates[Math.floor(allDates.length * 0.6)] ?? "";
console.log(`切分点 ${splitDate}（训练<${splitDate}，样本外>=${splitDate}）\n`);

function stats(rows: Trade[]): { n: number; avg: number; ex: number; t: number; win: number } {
  if (!rows.length) return { n: 0, avg: 0, ex: 0, t: 0, win: 0 };
  const byday = new Map<string, number[]>();
  for (const r of rows) { if (!byday.has(r.date)) byday.set(r.date, []); byday.get(r.date)!.push(r.ex); }
  const dayMeans = [...byday.values()].map((v) => v.reduce((a, b) => a + b, 0) / v.length);
  const mean = dayMeans.reduce((a, b) => a + b, 0) / dayMeans.length;
  const sd = dayMeans.length > 1 ? Math.sqrt(dayMeans.reduce((a, b) => a + (b - mean) ** 2, 0) / (dayMeans.length - 1)) : 1;
  return {
    n: rows.length,
    avg: rows.reduce((a, b) => a + b.ret, 0) / rows.length * 100,
    ex: rows.reduce((a, b) => a + b.ex, 0) / rows.length * 100,
    t: sd > 0 ? mean / (sd / Math.sqrt(dayMeans.length)) : 0,
    win: rows.filter((r) => r.ret > 0).length / rows.length * 100,
  };
}

for (const hold of HOLDS) {
  console.log(`\n=== 持有 ${hold} 日 ===`);
  console.log("信号".padEnd(18) + "训练n/超额/t".padEnd(24) + "样本外n/超额/t/胜率");
  for (const name of Object.keys(trades) as SignalName[]) {
    const rows = trades[name].filter((t) => t.hold === hold);
    const tr = stats(rows.filter((t) => t.date < splitDate));
    const oos = stats(rows.filter((t) => t.date >= splitDate));
    console.log(
      name.padEnd(18) +
      `${tr.n}/${tr.ex.toFixed(2)}pp/${tr.t.toFixed(2)}`.padEnd(24) +
      `${oos.n}/${oos.ex.toFixed(2)}pp/${oos.t.toFixed(2)}/${oos.win.toFixed(0)}%`,
    );
  }
}
