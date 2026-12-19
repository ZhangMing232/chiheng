/**
 * 全市场扫描：低位企稳反转策略（周线选股 + 日线买点）。
 * 跑出所有历史信号，统计买点后 N 日收益。
 * 只读，不写数据。
 */
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { toWeekly, firstWeeklyStable, findBuyPoint, type Signal } from "@/lib/market/rebound-reversal";
import type { Bar } from "@/lib/market/kdj-macd";

const KLINE_DIR = "data/backtest/kline";
const files = readdirSync(KLINE_DIR).filter((f) => /^(sh|sz)\d{6}\.json$/.test(f));
// 价格深跌阈值（用户确认「低位=价格深跌」，扫描验证 60% 最优）
const DROP_PCT = Number(process.env.DROP_PCT ?? 60);
console.log(`扫描 ${files.length} 只票…（价格深跌阈值 ${DROP_PCT}%）`);

// 可交易过滤数据：总市值快照（cap.json）+ 历史 ST（pe-history/<code>.json）
const capFile = JSON.parse(readFileSync("data/backtest/cap.json", "utf8")) as Record<string, number>;
const stCache = new Map<string, Map<string, boolean>>();
function isSTOn(id: string, date: string): boolean {
  const code = id.replace(/[^0-9]/g, "");
  if (!stCache.has(code)) {
    try {
      const raw = JSON.parse(readFileSync(`data/backtest/pe-history/pe-${code}.json`, "utf8")) as { series?: { date: string; isST?: boolean }[] };
      const m = new Map<string, boolean>();
      for (const r of raw.series ?? []) m.set(r.date, r.isST === true);
      stCache.set(code, m);
    } catch {
      stCache.set(code, new Map());
    }
  }
  return stCache.get(code)!.get(date) ?? false;
}

type Result = {
  id: string;
  sig: Signal;
  ret5: number | null; // 买点后 5 日收益
  ret10: number | null; // 买点后 10 日收益
  ret20: number | null; // 买点后 20 日收益
  tradable: boolean; // 是否通过可交易过滤（股价≥4、总市值≥40亿、非ST）
};

const results: Result[] = [];
const noWeekly = { count: 0 };
const noBuy = { count: 0 };

for (const f of files) {
  const id = f.replace(".json", "");
  const raw = JSON.parse(readFileSync(join(KLINE_DIR, f), "utf8")) as Bar[];
  const arr = (Array.isArray(raw) ? raw : (raw as unknown as { bars?: unknown[] }).bars ?? []) as { date?: string; c?: number; h?: number; l?: number; o?: number }[];
  const bars: Bar[] = arr
    .filter((b) => b && typeof b.c === "number" && b.c > 0 && typeof b.h === "number" && b.h > 0 && typeof b.l === "number" && b.l > 0 && typeof b.date === "string")
    .map((b) => ({ date: b.date!, c: b.c!, h: b.h!, l: b.l!, o: typeof b.o === "number" && b.o > 0 ? b.o : b.c! }));
  if (bars.length < 60) continue; // 历史不足，做不了周线

  const weekly = toWeekly(bars);
  const stable = firstWeeklyStable(weekly, DROP_PCT);
  if (!stable) { noWeekly.count++; continue; }

  const sig = findBuyPoint(bars, stable, 0.03);
  if (!sig) { noBuy.count++; continue; }

  // 算买点后 N 日收益（用收盘价近似，不追求撮合精度）
  const idx = bars.findIndex((b) => b.date === sig.date);
  if (idx < 0) continue;
  const retN = (n: number): number | null => {
    const j = idx + n;
    if (j >= bars.length) return null;
    return (bars[j].c / sig.buy - 1) * 100;
  };
  // 可交易过滤（和项目 tradable 口径一致）：股价≥4、总市值≥40亿（cap 快照）、非ST
  const price = sig.buy;
  const cap = capFile[id];
  const st = isSTOn(id, sig.date);
  const tradable = price >= 4 && (cap == null ? false : cap >= 40) && !st;
  results.push({ id, sig, ret5: retN(5), ret10: retN(10), ret20: retN(20), tradable });
}

const mean = (xs: number[]) => (xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : 0);
const winRate = (xs: number[]) => (xs.length ? xs.filter((x) => x > 0).length / xs.length * 100 : 0);

console.log(`\n=== 结果 ===`);
console.log(`总信号数：${results.length}`);
console.log(`无周线企稳：${noWeekly.count}，周线企稳但无买点：${noBuy.count}`);
const tradableResults = results.filter((r) => r.tradable);
console.log(`可交易（股价≥4、总市值≥40亿、非ST）：${tradableResults.length} / ${results.length}`);

for (const [label, key] of [["买点后5日", "ret5"], ["买点后10日", "ret10"], ["买点后20日", "ret20"]] as const) {
  const all = results.map((r) => r[key]).filter((x): x is number => x != null);
  const tr = tradableResults.map((r) => r[key]).filter((x): x is number => x != null);
  console.log(`  ${label}: 全部 ${all.length} 笔 均 ${mean(all).toFixed(2)}% 胜率 ${winRate(all).toFixed(1)}%   |   可交易 ${tr.length} 笔 均 ${mean(tr).toFixed(2)}% 胜率 ${winRate(tr).toFixed(1)}%`);
}

// 打印可交易信号里的前 20（按 ret10 排序）
console.log(`\n=== 可交易信号样例（按10日收益排序，前20）===`);
const sorted = [...tradableResults].sort((a, b) => (b.ret10 ?? -999) - (a.ret10 ?? -999));
for (const r of sorted.slice(0, 20)) {
  console.log(`  ${r.id} ${r.sig.date} 买${r.sig.buy.toFixed(2)}  5日${r.ret5?.toFixed(1) ?? "—"}%  10日${r.ret10?.toFixed(1) ?? "—"}%  20日${r.ret20?.toFixed(1) ?? "—"}%`);
}
