/**
 * 可转债 T+0 策略回测 v2（2026-11-28）——修正未来函数。
 *
 * v1 的 S1(用当日全天成交量)、S4(用当日收盘>开盘) 都是未来函数：
 * 决策时拿不到的信息却当入场条件，S4 更是「收盘>开盘→开盘买」同义反复，
 * 才有 99.6% 胜率的荒唐结果。全部作废。
 *
 * v2 只用「决策时真正能拿到」的信息：
 *   - 开盘时已知：今开跳空(openGap)、昨日及之前的量价 → 开盘买、收盘卖
 *   - 盘中可挂条件单：价格突破昨日最高价（触价成交，真实可复现）→ 收盘卖
 *   - 盘中可挂条件单：价格跌破昨日最低价 → 收盘卖
 *
 * 判决：|t|≥2 且均值>0（铁律）。T+0 合法（当日买卖）。
 * 成本：往返 0.024%（无印花税，佣金万2双边+滑点万10双边）。
 */

import { readFileSync, writeFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
process.chdir(ROOT);

const KL_DIR = "data/history/convertible/kline";
const COST = 0.00024;

type Bar = { date: string; o: number; c: number; h: number; l: number; v: number };

function stat(arr: number[]) {
  if (!arr.length) return null;
  const m = arr.reduce((a, b) => a + b, 0) / arr.length;
  const win = arr.filter((x) => x > 0).length / arr.length;
  const sd = Math.sqrt(arr.reduce((a, b) => a + (b - m) ** 2, 0) / (arr.length - 1));
  const t = sd > 0 ? m / (sd / Math.sqrt(arr.length)) : null;
  return { n: arr.length, meanPct: m, winRatePct: win * 100, t };
}

function main() {
  const files = readdirSync(KL_DIR).filter((f) => f.endsWith(".json"));
  const B: Record<string, number[]> = {
    BASE_全样本: [],
    A_低开抄底: [],       // 开盘跌≤-2% → 开盘买收盘卖
    B_追高开: [],         // 开盘涨≥+3% → 开盘买收盘卖
    C_昨放量今平开: [],   // 昨量>前5日均量1.5倍 且 今开|跳空|<1% → 开盘买收盘卖
    D_突破昨高挂单: [],   // 盘中触及昨高(挂条件单成交) → 收盘卖
    E_跌破昨低挂单: [],   // 盘中触及昨低(挂条件单成交) → 收盘卖
  };

  for (const f of files) {
    const d = JSON.parse(readFileSync(join(KL_DIR, f), "utf8")) as { bars: Bar[] };
    const bars = d.bars;
    for (let i = 6; i < bars.length; i++) {
      const prev = bars[i - 1], cur = bars[i];
      if (!(prev.c > 0 && cur.o > 0 && cur.c > 0 && prev.h > 0)) continue;

      const openGap = (cur.o / prev.c - 1) * 100;
      // 昨日量比（昨日/前5日均量）——今日开盘前已知
      const avg5v = bars.slice(i - 6, i - 1).reduce((a, b) => a + b.v, 0) / 5;
      const yVolRatio = avg5v > 0 ? prev.v / avg5v : 0;

      const retOpenToClose = (cur.c / cur.o - 1) * 100 - COST * 100;
      B.BASE_全样本.push(retOpenToClose);

      // A/B/C：开盘信息决策，开盘价买
      if (openGap <= -2) B.A_低开抄底.push(retOpenToClose);
      if (openGap >= 3) B.B_追高开.push(retOpenToClose);
      if (yVolRatio > 1.5 && Math.abs(openGap) < 1) B.C_昨放量今平开.push(retOpenToClose);

      // D/E：盘中条件单，触发价买入 → 收盘卖。
      // 昨高买入：若今高≥昨高，说明触发过（昨高≥开盘价时才可能以昨高成交）
      if (cur.h >= prev.h && prev.h >= cur.o) {
        const ret = (cur.c / prev.h - 1) * 100 - COST * 100;
        B.D_突破昨高挂单.push(ret);
      }
      // 昨低买入：若今低≤昨低，触发（昨低≤开盘价时才可能）
      if (cur.l <= prev.l && prev.l <= cur.o) {
        const ret = (cur.c / prev.l - 1) * 100 - COST * 100;
        B.E_跌破昨低挂单.push(ret);
      }
    }
  }

  const out: Record<string, ReturnType<typeof stat>> = {};
  for (const [k, v] of Object.entries(B)) out[k] = stat(v);

  console.log(`[cb-t0 v2] ${files.length} 只 × 日K（只用开盘已知信息/可挂条件单，无未来函数）\n`);
  for (const [k, s] of Object.entries(out)) {
    if (!s) { console.log(`  ${k}: 无样本`); continue; }
    const flag = s.t != null && s.t >= 2 && s.meanPct > 0 ? "✅过判决" : s.meanPct < 0 ? "❌负期望" : "⚠不显著";
    console.log(`  ${k}: n=${s.n} 均${s.meanPct >= 0 ? "+" : ""}${s.meanPct.toFixed(3)}% 胜率${s.winRatePct.toFixed(1)}% t=${s.t?.toFixed(2) ?? "-"} ${flag}`);
  }

  const passed = Object.entries(out).filter(([, s]) => s && s.t != null && s.t >= 2 && s.meanPct > 0).map(([k]) => k);
  const verdict = passed.length
    ? `过判决的 T+0 策略：${passed.join("、")}`
    : "无 T+0 策略过判决——修正未来函数后，可转债也没有稳定快钱";

  writeFileSync("data/cb-t0-backtest.json", JSON.stringify({
    at: new Date().toISOString(),
    version: 2,
    files: files.length,
    cost: COST,
    note: "v1 的 S1/S4 用当日全天量/收盘价做入场条件是未来函数，已作废；v2 只用开盘已知信息或可挂条件单",
    buckets: out,
    passed,
    verdict,
  }, null, 2));
  console.log(`\n判决：${verdict}`);
}

main();
