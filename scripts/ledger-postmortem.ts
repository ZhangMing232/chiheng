/**
 * 全账本复盘：每一笔为什么开仓、为什么卖出、为什么赚/亏，
 * 以及盈利单与亏损单在市场环境上的共性。
 *
 * 数据来源（都不编）：
 *  - 账本 data/books/dev-user.json（开仓价/止损/目标/出场原因/持有期）
 *  - 大盘 data/index-closes.json（沪深300，按日期算开仓/出场时的市场环境）
 *  - 行业 data/backtest/industry.json（板块归属，用来算行业集中度）
 *  - 个股 K 线 data/backtest/kline/<id>.json（买入前的位置：距高点/跌幅/波动）
 *
 * 只读，不写任何数据文件。
 */
import { readFileSync, existsSync } from "node:fs";

type Trade = {
  id: string; code: string; name: string;
  entry: number; stop: number; target: number;
  style?: string; variant?: string; strategyId?: string;
  hold?: number; exit: number | null; exitDate?: string | null;
  exitReason?: string; exitKind?: string;
};
type Day = { date: string; trades: Trade[] };

const book = JSON.parse(readFileSync("data/books/dev-user.json", "utf8")) as { days: Day[] };
const index = JSON.parse(readFileSync("data/index-closes.json", "utf8")) as { date: string; close: number }[];
const industry = JSON.parse(readFileSync("data/backtest/industry.json", "utf8")) as {
  bySymbol: Record<string, { code: string; name: string }[]>;
};

// ── 工具 ────────────────────────────────────────────────────────
const klineCache = new Map<string, { date: string; o: number; h: number; l: number; c: number; v: number }[]>();
function kline(id: string) {
  if (klineCache.has(id)) return klineCache.get(id)!;
  const p = `data/backtest/kline/${id}.json`;
  let bars: typeof klineCache extends Map<string, infer V> ? V : never = [];
  if (existsSync(p)) {
    const raw = JSON.parse(readFileSync(p, "utf8"));
    bars = Array.isArray(raw) ? raw : raw.bars ?? [];
  }
  klineCache.set(id, bars);
  return bars;
}
const idxAt = (date: string): number | null => {
  const hit = index.find((r) => r.date === date);
  return hit ? hit.close : null;
};
/** 某个日期在指数序列里的位置（往前找最近的交易日）。 */
function indexPos(date: string): number {
  let best = -1;
  for (let i = 0; i < index.length; i++) if (index[i].date <= date) best = i;
  return best;
}
/** 市场环境：开仓日相对前 20 个交易日的涨跌（正=顺势，负=逆势）。 */
function regimeAt(date: string): number | null {
  const p = indexPos(date);
  if (p < 20) return null;
  return (index[p].close / index[p - 20].close - 1) * 100;
}
const sectorOf = (id: string): string => {
  const rows = industry.bySymbol[id] ?? industry.bySymbol[id.slice(2)] ?? [];
  return rows[0]?.name ?? "未知";
};

// ── 逐笔特征 ────────────────────────────────────────────────────
type Row = {
  day: string; name: string; id: string; key: string;
  ret: number; win: boolean; holdDays: number | null; reason: string;
  stopDist: number; targetDist: number; // 开仓时止损/目标离买价多远
  d60: number | null; d20: number | null; // 买入前 60/20 日涨跌幅
  nearHigh: number | null; // 买入时距 250 日高点多远（%）
  regime20: number | null; // 开仓时大盘 20 日涨跌
  exitRegime: number | null; // 出场时大盘 20 日涨跌
  sector: string;
};

const rows: Row[] = [];
for (const d of book.days) {
  for (const t of d.trades) {
    if (t.exit == null || !(t.entry > 0)) continue; // 只看已平仓
    const bars = kline(t.id);
    const byDate = new Map(bars.map((b, i) => [b.date, i] as const));
    const k = byDate.get(d.date);
    let d60: number | null = null, d20: number | null = null, nearHigh: number | null = null;
    if (k != null && k >= 60) {
      d60 = (bars[k].c / bars[k - 60].c - 1) * 100;
      d20 = (bars[k].c / bars[k - 20].c - 1) * 100;
      const hi = Math.max(...bars.slice(Math.max(0, k - 249), k + 1).map((b) => b.h));
      nearHigh = (bars[k].c / hi - 1) * 100;
    }
    const exitDate = t.exitDate ?? d.date;
    const holdDays = k != null && byDate.get(exitDate) != null ? byDate.get(exitDate)! - k : null;
    rows.push({
      day: d.date, name: t.name, id: t.id,
      key: (t.style ?? "?") + (t.variant ? `/${t.variant}` : t.strategyId ? `[${t.strategyId}]` : ""),
      ret: (t.exit / t.entry - 1) * 100,
      win: t.exit > t.entry,
      holdDays,
      reason: t.exitReason ?? "未记",
      stopDist: (1 - t.stop / t.entry) * 100,
      targetDist: (t.target / t.entry - 1) * 100,
      d60, d20, nearHigh,
      regime20: regimeAt(d.date),
      exitRegime: regimeAt(exitDate),
      sector: sectorOf(t.id),
    });
  }
}

const mean = (xs: number[]) => (xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : NaN);
const med = (xs: number[]) => {
  if (!xs.length) return NaN;
  const s = [...xs].sort((a, b) => a - b);
  return s[Math.floor(s.length / 2)]!;
};
const fmt = (x: number | null, d = 2) => (x == null || Number.isNaN(x) ? "—" : x.toFixed(d));

// ── 1. 总体 ─────────────────────────────────────────────────────
console.log("═".repeat(70));
console.log("一、总体");
console.log("═".repeat(70));
const wins = rows.filter((r) => r.win), losses = rows.filter((r) => !r.win);
console.log(`已平仓 ${rows.length} 笔：赚 ${wins.length} 笔（${(wins.length / rows.length * 100).toFixed(0)}%），亏 ${losses.length} 笔`);
console.log(`平均收益 ${fmt(mean(rows.map((r) => r.ret)))}%  中位数 ${fmt(med(rows.map((r) => r.ret)))}%`);
console.log(`赚的笔均 ${fmt(mean(wins.map((r) => r.ret)))}%  亏的笔均 ${fmt(mean(losses.map((r) => r.ret)))}%`);
console.log(`合计 ${fmt(rows.reduce((a, r) => a + r.ret, 0))}%（等权累加，非复利）`);

// ── 2. 出场原因 ─────────────────────────────────────────────────
console.log("\n" + "═".repeat(70));
console.log("二、为什么卖出（出场原因分布）");
console.log("═".repeat(70));
const byReason = new Map<string, Row[]>();
for (const r of rows) (byReason.get(r.reason) ?? byReason.set(r.reason, []).get(r.reason)!).push(r);
for (const [reason, rs] of [...byReason].sort((a, b) => b[1].length - a[1].length)) {
  console.log(
    `${reason.padEnd(8)} ${String(rs.length).padStart(4)} 笔  均 ${fmt(mean(rs.map((r) => r.ret))).padStart(7)}%  ` +
      `胜率 ${(rs.filter((r) => r.win).length / rs.length * 100).toFixed(0).padStart(3)}%`,
  );
}
console.log("\n解读：止损出场的笔数最多，说明多数单子是被止损砍掉的，不是走完持有期。");

// ── 3. 赚钱的共性 ───────────────────────────────────────────────
console.log("\n" + "═".repeat(70));
console.log("三、赚钱的笔有什么共性");
console.log("═".repeat(70));
function profile(label: string, rs: Row[]) {
  const withRegime = rs.filter((r) => r.regime20 != null);
  const withD60 = rs.filter((r) => r.d60 != null);
  const withHold = rs.filter((r) => r.holdDays != null);
  console.log(`\n【${label}】${rs.length} 笔`);
  console.log(`  开仓时大盘20日   均 ${fmt(mean(withRegime.map((r) => r.regime20!)))}%  中位 ${fmt(med(withRegime.map((r) => r.regime20!)))}%`);
  console.log(`  买入前个股60日   均 ${fmt(mean(withD60.map((r) => r.d60!)))}%  中位 ${fmt(med(withD60.map((r) => r.d60!)))}%`);
  console.log(`  买入时距250日高  均 ${fmt(mean(withD60.map((r) => r.nearHigh ?? NaN).filter((x) => !Number.isNaN(x))))}%`);
  console.log(`  实际持有天数     均 ${fmt(mean(withHold.map((r) => r.holdDays!)), 1)} 天  中位 ${fmt(med(withHold.map((r) => r.holdDays!)), 0)} 天`);
  const secs = new Map<string, number>();
  for (const r of rs) secs.set(r.sector, (secs.get(r.sector) ?? 0) + 1);
  const top = [...secs].sort((a, b) => b[1] - a[1]).slice(0, 5);
  console.log(`  行业 Top5        ${top.map(([s, n]) => `${s}(${n})`).join("  ")}`);
  console.log(`  行业集中度       Top1 ${(top[0]![1] / rs.length * 100).toFixed(0)}%  Top3 ${(top.slice(0, 3).reduce((a, x) => a + x[1], 0) / rs.length * 100).toFixed(0)}%`);
}
profile("赚钱的笔", wins);
profile("亏钱的笔", losses);

// ── 4. 按市场环境分组 ───────────────────────────────────────────
console.log("\n" + "═".repeat(70));
console.log("四、市场环境对盈亏的影响（开仓时大盘20日涨跌分档）");
console.log("═".repeat(70));
const bands = [
  { label: "大盘强势（>+3%）", f: (r: Row) => r.regime20 != null && r.regime20 > 3 },
  { label: "大盘温和（0~+3%）", f: (r: Row) => r.regime20 != null && r.regime20 >= 0 && r.regime20 <= 3 },
  { label: "大盘弱势（<0%）", f: (r: Row) => r.regime20 != null && r.regime20 < 0 },
];
for (const b of bands) {
  const rs = rows.filter(b.f);
  if (!rs.length) continue;
  console.log(
    `${b.label.padEnd(20)} ${String(rs.length).padStart(4)} 笔  均 ${fmt(mean(rs.map((r) => r.ret))).padStart(7)}%  ` +
      `胜率 ${(rs.filter((r) => r.win).length / rs.length * 100).toFixed(0).padStart(3)}%  ` +
      `合计 ${fmt(rs.reduce((a, r) => a + r.ret, 0))}%`,
  );
}

// ── 5. 按策略拆解 ───────────────────────────────────────────────
console.log("\n" + "═".repeat(70));
console.log("五、按策略：为什么赚、为什么不赚");
console.log("═".repeat(70));
const byKey = new Map<string, Row[]>();
for (const r of rows) (byKey.get(r.key) ?? byKey.set(r.key, []).get(r.key)!).push(r);
for (const [key, rs] of [...byKey].sort((a, b) => b[1].length - a[1].length)) {
  if (rs.length < 5) continue;
  const w = rs.filter((r) => r.win);
  const reasonDist = new Map<string, number>();
  for (const r of rs) reasonDist.set(r.reason, (reasonDist.get(r.reason) ?? 0) + 1);
  console.log(
    `\n${key.padEnd(26)} ${String(rs.length).padStart(4)} 笔  均 ${fmt(mean(rs.map((r) => r.ret))).padStart(7)}%  ` +
      `胜率 ${(w.length / rs.length * 100).toFixed(0).padStart(3)}%  合计 ${fmt(rs.reduce((a, r) => a + r.ret, 0))}%`,
  );
  console.log(`  出场：${[...reasonDist].map(([k, v]) => `${k} ${v}`).join("  ")}`);
  console.log(`  买入前60日 中位 ${fmt(med(rs.filter((r) => r.d60 != null).map((r) => r.d60!)))}%  ` +
    `开仓大盘20日 中位 ${fmt(med(rs.filter((r) => r.regime20 != null).map((r) => r.regime20!)))}%  ` +
    `持有 中位 ${fmt(med(rs.filter((r) => r.holdDays != null).map((r) => r.holdDays!)), 0)} 天`);
}

// ── 6. 止损距离 ─────────────────────────────────────────────────
console.log("\n" + "═".repeat(70));
console.log("六、止损/目标距离（开仓时设置）");
console.log("═".repeat(70));
console.log(`止损距离 均 ${fmt(mean(rows.map((r) => r.stopDist)))}%  范围 ${fmt(Math.min(...rows.map((r) => r.stopDist)))}% ~ ${fmt(Math.max(...rows.map((r) => r.stopDist)))}%`);
console.log(`目标距离 均 ${fmt(mean(rows.map((r) => r.targetDist)))}%  范围 ${fmt(Math.min(...rows.map((r) => r.targetDist)))}% ~ ${fmt(Math.max(...rows.map((r) => r.targetDist)))}%`);
const stopped = rows.filter((r) => r.reason === "stop");
console.log(`\n被止损的 ${stopped.length} 笔：均 ${fmt(mean(stopped.map((r) => r.ret)))}%`);
console.log(`  其中止损距离 <8% 的 ${stopped.filter((r) => r.stopDist < 8).length} 笔（止损太紧，容易被噪音打掉）`);
const targeted = rows.filter((r) => r.reason === "target");
console.log(`碰目标的 ${targeted.length} 笔：均 ${fmt(mean(targeted.map((r) => r.ret)))}%  持有中位 ${fmt(med(targeted.filter((r) => r.holdDays != null).map((r) => r.holdDays!)), 0)} 天`);
const timed = rows.filter((r) => r.reason === "time");
console.log(`到期的   ${timed.length} 笔：均 ${fmt(mean(timed.map((r) => r.ret)))}%  胜率 ${(timed.filter((r) => r.win).length / timed.length * 100).toFixed(0)}%`);

// ── 7. 行业集中度 ───────────────────────────────────────────────
console.log("\n" + "═".repeat(70));
console.log("七、全账本行业集中度");
console.log("═".repeat(70));
const allSec = new Map<string, Row[]>();
for (const r of rows) (allSec.get(r.sector) ?? allSec.set(r.sector, []).get(r.sector)!).push(r);
for (const [sec, rs] of [...allSec].sort((a, b) => b[1].length - a[1].length).slice(0, 12)) {
  console.log(
    `${sec.padEnd(14)} ${String(rs.length).padStart(4)} 笔  均 ${fmt(mean(rs.map((r) => r.ret))).padStart(7)}%  ` +
      `胜率 ${(rs.filter((r) => r.win).length / rs.length * 100).toFixed(0).padStart(3)}%  合计 ${fmt(rs.reduce((a, r) => a + r.ret, 0))}%`,
  );
}
