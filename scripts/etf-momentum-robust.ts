/**
 * ETF 动量轮动·稳健性检验（2026-11-28）——识破假信号的最后一道。
 *
 * 单一参数组合跑出正超额不算数（可能是过拟合）。本脚本扫多组参数：
 *   LOOKBACK ∈ {10,20,30,60}, REBALANCE ∈ {5,10,20}
 * 看：
 *   1. 多少组参数为正（全正才可信，多数为正才勉强）
 *   2. 前后半是否同向（前半赚后半亏 = 不稳定）
 *   3. 扣成本后是否仍正
 *
 * 用法：node ... scripts/etf-momentum-robust.ts
 * 输出：data/etf-momentum-robust.json
 */

import { readFileSync, writeFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
process.chdir(ROOT);
const ETF_DIR = "data/history/etf";
const COST = 0.0003;
type Bar = { date: string; o: number; c: number; h: number; l: number; v: number };

const files = readdirSync(ETF_DIR).filter((f) => f.endsWith(".json"));
const etfs = files.map((f) => {
  const d = JSON.parse(readFileSync(join(ETF_DIR, f), "utf8")) as { code: string; bars: Bar[] };
  return { code: d.code, bars: d.bars, dateIdx: new Map(d.bars.map((b, i) => [b.date, i])) };
});
const axis = etfs[0].bars.map((b) => b.date);
const n = axis.length;
const hs300 = etfs.find((e) => e.code === "510300") ?? etfs[0];

/** 给定参数，返回 [前半超额pp, 后半超额pp, 总超额pp]。 */
function run(LOOKBACK: number, REBALANCE: number): [number, number, number] {
  let equity = 1;
  let held = etfs[0];
  let entryPrice = 0;
  const bhTotal = hs300.bars[n - 2].c / hs300.bars[LOOKBACK + 1].c - 1;
  const periods: { date: string; ret: number }[] = [];

  for (let i = LOOKBACK + 1; i < n - 1; i += REBALANCE) {
    const sigDate = axis[i];
    const execDate = axis[i + 1];
    let target = held, bestMom = -Infinity;
    for (const e of etfs) {
      const ci = e.dateIdx.get(sigDate), pi = e.dateIdx.get(axis[i - LOOKBACK]);
      if (ci == null || pi == null || e.bars[pi].c <= 0) continue;
      const mom = e.bars[ci].c / e.bars[pi].c - 1;
      if (mom > bestMom) { bestMom = mom; target = e; }
    }
    if (entryPrice > 0) {
      const exitIdx = held.dateIdx.get(execDate);
      if (exitIdx != null) {
        const r = held.bars[exitIdx].o / entryPrice - 1 - COST;
        equity *= (1 + r);
        periods.push({ date: execDate, ret: r });
      }
    }
    const buyIdx = target.dateIdx.get(execDate);
    if (buyIdx != null) { entryPrice = target.bars[buyIdx].o; held = target; }
  }
  const lastIdx = held.dateIdx.get(axis[n - 2]);
  if (entryPrice > 0 && lastIdx != null) {
    const r = held.bars[lastIdx].c / entryPrice - 1 - COST;
    equity *= (1 + r);
    periods.push({ date: axis[n - 2], ret: r });
  }

  // 前/后半：按时间分
  const mid = Math.floor(periods.length / 2);
  const first = periods.slice(0, mid).reduce((v, p) => v * (1 + p.ret), 1) - 1;
  const second = periods.slice(mid).reduce((v, p) => v * (1 + p.ret), 1) - 1;
  const total = equity - 1;
  const bhHalf = bhTotal / 2; // 粗略基准半段
  return [+(first - bhHalf).toFixed(4) * 100, +(second - bhHalf).toFixed(4) * 100, +((total - bhTotal) * 100).toFixed(2)];
}

const results: { lookback: number; rebalance: number; firstHalfPp: number; secondHalfPp: number; totalPp: number }[] = [];
for (const lb of [10, 20, 30, 60]) {
  for (const rb of [5, 10, 20]) {
    const [f, s, t] = run(lb, rb);
    results.push({ lookback: lb, rebalance: rb, firstHalfPp: f, secondHalfPp: s, totalPp: t });
  }
}

const positive = results.filter((r) => r.totalPp > 0).length;
const bothHalvesPositive = results.filter((r) => r.firstHalfPp > 0 && r.secondHalfPp > 0).length;
const verdict = positive >= 10 && bothHalvesPositive >= 8
  ? "动量轮动稳健为正（多数参数+前后半同向）——可进一步验证"
  : `动量轮动不稳健（${positive}/12组为正，${bothHalvesPositive}/12前后半同向）——视为过拟合，不采用`;

const out = { at: new Date().toISOString(), results, positive, bothHalvesPositive, verdict };
writeFileSync("data/etf-momentum-robust.json", JSON.stringify(out, null, 2));
console.log(`[etf-momentum-robust] ${results.length} 组参数：${positive}组总超额为正，${bothHalvesPositive}组前后半同向\n`);
for (const r of results) {
  console.log(`  LB${r.lookback}/RB${r.rebalance}: 前半${r.firstHalfPp >= 0 ? "+" : ""}${r.firstHalfPp.toFixed(1)}pp 后半${r.secondHalfPp >= 0 ? "+" : ""}${r.secondHalfPp.toFixed(1)}pp 总${r.totalPp >= 0 ? "+" : ""}${r.totalPp.toFixed(1)}pp`);
}
console.log(`\n判决：${verdict}`);
