/**
 * 题材热度 + 低位反转 组合信号搜索（用户实盘方法的量化）。
 *
 * 用户实盘赚的票（天脉/长光华芯/新易盛）都在「光通信模块/CPO」题材，
 * 是「低位反转 + 题材启动」的组合。系统此前只有低位反转，缺题材维度。
 *
 * 本脚本补题材维度：从严格K线重建每日题材涨停家数/lift，
 * 与 KDJ/MACD 低位反转信号结合，严格训练/样本外验证。
 *
 * 严格：as-of收盘算信号与题材热度，次日开盘买，持有10日，减沪深300。
 */
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { kdj, macd, type Bar } from "@/lib/market/kdj-macd";

const KLINE_DIR = "/Volumes/colorful/chiheng-snapshots/deep-valley-canonical-2026-12-21/run/data/backtest/kline-canonical";
const BENCH = "/Volumes/colorful/chiheng-snapshots/deep-valley-canonical-2026-12-21/benchmark-canonical/sh000300.json";
const CONCEPTS = "data/backtest/concepts.json";
const CAP = "data/backtest/cap.json";
const SAMPLE = Number(process.env.THeme_SAMPLE ?? 1500);
const HOLD = 10;

const braw = JSON.parse(readFileSync(BENCH, "utf8"));
const br = (Array.isArray(braw) ? braw : braw.rows ?? braw.bars ?? []) as Bar[];
const bc = new Map(br.map((b) => [b.date.slice(0, 10), b.c]));
const bret = (a: string, b: string) => { const x = bc.get(a), y = bc.get(b); return x && y ? y / x - 1 : 0; };
const capFile = JSON.parse(readFileSync(CAP, "utf8")) as Record<string, number>;
const concepts = JSON.parse(readFileSync(CONCEPTS, "utf8"));
const boards = (concepts.boards ?? concepts) as { name: string; members: string[] }[];
// 排除属性标签题材（融资融券/深股通/昨日涨停等）
const BLACKLIST = /涨停|跌停|昨日|连板|融资融券|深股通|沪股通|百元|高市净|高市盈|低市净|低市盈|大盘|小盘|风格|亏损|ST|次新|含一字|高换手|热股|标普|富时|MSCI/i;
const themedBoards = boards.filter((b) => b.members.length >= 20 && b.members.length <= 300 && !BLACKLIST.test(b.name));
// 个股 → 题材列表
const stockThemes = new Map<string, string[]>();
for (const b of themedBoards) {
  for (const m of b.members) {
    if (!/^(sh|sz)\d{6}$/.test(m)) continue;
    if (!stockThemes.has(m)) stockThemes.set(m, []);
    stockThemes.get(m)!.push(b.name);
  }
}

// 第一步：重建每日题材涨停家数（从严格K线）
const files = readdirSync(KLINE_DIR).filter((f) => /^(sh|sz)\d{6}\.json$/.test(f));
const stepF = Math.max(1, Math.floor(files.length / SAMPLE));
const chosen = files.filter((_, i) => i % stepF === 0).slice(0, SAMPLE);
console.log(`重建题材热度：${chosen.length} 只票 × ${themedBoards.length} 个题材…`);

// date -> theme -> 涨停家数
const themeLimitUp = new Map<string, Map<string, number>>();
// 缓存每只票的 bars 与涨跌
const stockData = new Map<string, { date: string; chg: number; limitUp: boolean }[]>();
for (const f of chosen) {
  const id = f.replace(".json", "");
  const raw = JSON.parse(readFileSync(join(KLINE_DIR, f), "utf8")) as any;
  const arr = (Array.isArray(raw) ? raw : raw.rows ?? raw.bars ?? []) as Bar[];
  const bars = arr.filter((b) => b && b.c > 0 && b.h > 0 && b.l > 0).map((b) => ({ ...b, date: b.date.slice(0, 10) }));
  if (bars.length < 120) continue;
  const seq: { date: string; chg: number; limitUp: boolean }[] = [];
  for (let i = 1; i < bars.length; i++) {
    const chg = (bars[i].c / bars[i - 1].c - 1) * 100;
    const lim = id.startsWith("sz30") || id.startsWith("sh68") ? 19 : 9;
    seq.push({ date: bars[i].date, chg, limitUp: chg >= lim });
  }
  stockData.set(id, seq);
}
// 聚合题材涨停家数
for (const [id, seq] of stockData) {
  const themes = stockThemes.get(id) ?? [];
  for (const day of seq) {
    if (!day.limitUp) continue;
    if (!themeLimitUp.has(day.date)) themeLimitUp.set(day.date, new Map());
    const m = themeLimitUp.get(day.date)!;
    for (const t of themes) m.set(t, (m.get(t) ?? 0) + 1);
  }
}

// 第二步：低位反转信号 + 题材热度过滤
type Row = { date: string; ex: number; ret: number; themeHot: boolean; themeHotCnt: number };
const rows: Row[] = [];
for (const [id, seq] of stockData) {
  if ((capFile[id] ?? 0) < 40) continue;
  // 重建 bars for KDJ/MACD
  const raw = JSON.parse(readFileSync(join(KLINE_DIR, `${id}.json`), "utf8")) as any;
  const arr = (Array.isArray(raw) ? raw : raw.rows ?? raw.bars ?? []) as Bar[];
  const bars = arr.filter((b) => b && b.c > 0 && b.h > 0 && b.l > 0).map((b) => ({ ...b, date: b.date.slice(0, 10) }));
  const K = kdj(bars), M = macd(bars);
  const themes = stockThemes.get(id) ?? [];
  for (let i = 30; i < K.length - HOLD; i++) {
    const k = K[i], kp = K[i - 1], m = M[i], mp = M[i - 1];
    if (!k || !kp || !m || !mp) continue;
    // 低位反转信号：J超卖(<30)拐头向上 + MACD柱翻红
    const signal = (kp.j < 30 && k.j > kp.j) || (m.hist > 0 && mp.hist <= 0);
    if (!signal) continue;
    const buyIdx = i + 1;
    const buy = bars[buyIdx].o;
    if (!(buy >= 4)) continue;
    const exitIdx = buyIdx + HOLD - 1;
    if (exitIdx >= bars.length) continue;
    // 题材热度：信号日该股所属题材的最大涨停家数
    const dayTheme = themeLimitUp.get(bars[i].date) ?? new Map();
    const themeHotCnt = themes.reduce((mx, t) => Math.max(mx, dayTheme.get(t) ?? 0), 0);
    const themeHot = themeHotCnt >= 3;
    const ret = bars[exitIdx].c / buy - 1;
    const ex = ret - bret(bars[buyIdx].date, bars[exitIdx].date);
    rows.push({ date: bars[buyIdx].date, ex, ret, themeHot, themeHotCnt });
  }
}

const allDates = [...new Set(rows.map((r) => r.date))].sort();
const split = allDates[Math.floor(allDates.length * 0.6)] ?? "";
function stat(rs: Row[]) {
  if (!rs.length) return { n: 0, ex: 0, t: 0, win: 0 };
  const byday = new Map<string, number[]>();
  for (const r of rs) { if (!byday.has(r.date)) byday.set(r.date, []); byday.get(r.date)!.push(r.ex); }
  const ms = [...byday.values()].map((v) => v.reduce((a, b) => a + b, 0) / v.length);
  const m = ms.reduce((a, b) => a + b, 0) / ms.length;
  const sd = ms.length > 1 ? Math.sqrt(ms.reduce((a, b) => a + (b - m) ** 2, 0) / (ms.length - 1)) : 1;
  return { n: rs.length, ex: rs.reduce((a, b) => a + b.ex, 0) / rs.length * 100, t: sd > 0 ? m / (sd / Math.sqrt(ms.length)) : 0, win: rs.filter((r) => r.ret > 0).length / rs.length * 100 };
}
console.log(`\n切分点 ${split}`);
// 训练期扫题材涨停阈值，找最优（不碰样本外）
let bestTh = 3, bestT = -Infinity;
console.log("训练期题材阈值扫描（用 themeHotCnt）：");
for (const th of [2, 3, 5, 8, 12]) {
  // rows 里补了 themeHotCnt 字段（见上方 push）
  const trs = rows.filter((r) => r.date < split && (r as any).themeHotCnt >= th);
  const tr = stat(trs);
  console.log(`  涨停>=${th}: 训练 n=${tr.n} 超额${tr.ex.toFixed(2)}pp t=${tr.t.toFixed(2)}`);
  if (tr.n >= 50 && tr.t > bestT) { bestT = tr.t; bestTh = th; }
}
console.log(`\n训练期最优阈值 = ${bestTh}（t=${bestT.toFixed(2)}），用它做样本外一次性验证：`);
const oosBest = stat(rows.filter((r) => r.date >= split && (r as any).themeHotCnt >= bestTh));
console.log(`  样本外 n=${oosBest.n} 超额${oosBest.ex.toFixed(2)}pp t=${oosBest.t.toFixed(2)} 胜率${oosBest.win.toFixed(0)}%`);
