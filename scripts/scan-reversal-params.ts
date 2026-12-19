/**
 * 低位企稳反转策略 · 价格深跌阈值扫描。
 *
 * 用户明确：低位 = 价格低位（价格深跌），不是 J 值低位。
 * 本脚本在「正收益版」逻辑（周线J局部低点拐头 + 日线回踩MA5不破）基础上，
 * 给周线企稳加「价格深跌 X%」过滤，扫描哪个深跌阈值能让收益最优。
 *
 * 只读，不写数据。可交易过滤同 scan-rebound-reversal.ts。
 */
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { toWeekly, firstWeeklyStable, findBuyPoint, type Signal } from "@/lib/market/rebound-reversal";
import type { Bar } from "@/lib/market/kdj-macd";

const KLINE_DIR = "data/backtest/kline";
const files = readdirSync(KLINE_DIR).filter((f) => /^(sh|sz)\d{6}\.json$/.test(f));
const capFile = JSON.parse(readFileSync("data/backtest/cap.json", "utf8")) as Record<string, number>;

// 扫描的深跌阈值
const DROP_PCTS = [0, 30, 35, 40, 45, 50, 60];

const mean = (xs: number[]) => (xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : 0);
const winRate = (xs: number[]) => (xs.length ? xs.filter((x) => x > 0).length / xs.length * 100 : 0);

console.log(`扫描 ${files.length} 只票 × ${DROP_PCTS.length} 个深跌阈值…\n`);
const pad = (s: string, n: number) => s.padStart(n);
console.log(pad("深跌阈值", 10) + pad("信号数", 7) + pad("5日均", 9) + pad("10日均", 10) + pad("20日均", 10) + pad("20日胜率", 10));

for (const dropPct of DROP_PCTS) {
  const rets5: number[] = [], rets10: number[] = [], rets20: number[] = [];
  let sigCount = 0;

  for (const f of files) {
    const id = f.replace(".json", "");
    const raw = JSON.parse(readFileSync(join(KLINE_DIR, f), "utf8")) as unknown as { bars?: unknown[] } | unknown[];
    const arr = (Array.isArray(raw) ? raw : (raw as { bars?: unknown[] }).bars ?? []) as { date?: string; c?: number; h?: number; l?: number; o?: number }[];
    const bars: Bar[] = arr
      .filter((b) => b && typeof b.c === "number" && b.c > 0 && typeof b.h === "number" && b.h > 0 && typeof b.l === "number" && b.l > 0 && typeof b.date === "string")
      .map((b) => ({ date: b.date!, c: b.c!, h: b.h!, l: b.l!, o: typeof b.o === "number" && b.o > 0 ? b.o : b.c! }));
    if (bars.length < 60) continue;

    const weekly = toWeekly(bars);
    const stable = firstWeeklyStable(weekly, dropPct);
    if (!stable) continue;

    const sig = findBuyPoint(bars, stable, 0.03);
    if (!sig) continue;

    // 可交易过滤
    const cap = capFile[id];
    if (sig.buy < 4 || cap == null || cap < 40) continue;

    const idx = bars.findIndex((b) => b.date === sig.date);
    if (idx < 0) continue;
    const retN = (n: number) => (idx + n < bars.length ? (bars[idx + n].c / sig.buy - 1) * 100 : null);
    const r5 = retN(5), r10 = retN(10), r20 = retN(20);
    if (r5 != null) rets5.push(r5);
    if (r10 != null) rets10.push(r10);
    if (r20 != null) rets20.push(r20);
    sigCount++;
  }

  const line = pad(dropPct === 0 ? "不限" : dropPct + "%", 10) + pad(String(sigCount), 7) + pad(mean(rets5).toFixed(2) + "%", 9) + pad(mean(rets10).toFixed(2) + "%", 10) + pad(mean(rets20).toFixed(2) + "%", 10) + pad(winRate(rets20).toFixed(1) + "%", 10);
  console.log(line);
}
