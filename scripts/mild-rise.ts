/**
 * 「温和上涨」挖掘（2026-11-18）——回应「小涨也是涨，不是一定要涨停」。
 *
 * 用户核心：不看追涨杀跌，只看「买入后能否上涨」，小涨也算赢。
 * 前面测「涨停次日追买」全部负期望（钱在涨停当天被赚走）。
 * 本脚本反着来：测「横盘蓄势 / 缩量回踩」的票，次日开盘买能否小涨。
 *
 * 候选特征（温和、不追高）：
 *   A. 缩量回踩：今日小跌(-3%~0)，量比<0.8（缩量洗盘），且近5日没暴涨(累计<+15%)
 *   B. 横盘蓄势：近5日振幅小(累计涨跌在-3%~+3%)，今日微涨(0~+2%)，量比<1
 *   C. 连阴后首阳：前3日累计小跌(-3%~0)，今日收阳(涨0~+2%)，量比<1.2
 *
 * 每个特征测「次日开盘买 → 再次日开盘卖」净收益（合法T+1）。
 * 对比全市场基准（同窗口随机票的次日收益）。
 *
 * 用法：node --experimental-strip-types --import ./scripts/alias.mjs scripts/mild-rise.ts [抽样数]
 * 输出：data/mild-rise.json
 */

import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { ROUND_TRIP_COST_PCT, type LegalBar } from "../src/lib/market/backtest-legality.ts";

const DATA = join(process.cwd(), "data");
const SAMPLE = Number(process.argv[2] ?? 0); // 0 = 全量

type Bar = LegalBar & { v: number };

async function readBars(id: string): Promise<Bar[]> {
  try {
    const raw = JSON.parse(await readFile(join(DATA, "backtest", "kline", `${id}.json`), "utf8")) as {
      date: string; o: number; h: number; l: number; c: number; v: number;
    }[];
    return raw.filter((b) => b.o > 0 && b.c > 0 && (b.v ?? 0) > 0).map((b) => ({ date: b.date, o: b.o, h: b.h, l: b.l, c: b.c, v: b.v ?? 0 }));
  } catch { return []; }
}

function stat(arr: number[]) {
  if (!arr.length) return null;
  const m = arr.reduce((a, b) => a + b, 0) / arr.length;
  const win = arr.filter((x) => x > 0).length / arr.length;
  const sd = Math.sqrt(arr.reduce((a, b) => a + (b - m) ** 2, 0) / (arr.length - 1));
  const t = sd > 0 ? m / (sd / Math.sqrt(arr.length)) : null;
  return { n: arr.length, meanPct: m, winRatePct: win * 100, t };
}

async function main() {
  // 用 universe 拿股票池
  const uni = JSON.parse(await readFile(join(DATA, "universe-cache.json"), "utf8")) as {
    payload?: { quotes?: { id: string; price: number; amount: number }[] };
  };
  let pool = (uni.payload?.quotes ?? []).filter((q) => q.price > 4 && q.amount > 5000).map((q) => q.id);
  if (SAMPLE > 0) pool = pool.slice(0, SAMPLE);

  console.log(`[mild-rise] 股票池 ${pool.length} 只（price>4, amount>5000万）`);

  const A: number[] = [], B: number[] = [], C: number[] = [];
  const base: number[] = [];
  let processed = 0;

  for (const id of pool) {
    const bars = await readBars(id);
    if (bars.length < 60) continue;

    for (let i = 40; i < bars.length - 2; i++) {
      const b = bars[i], prev = bars[i - 1];
      const chg = prev.c > 0 ? (b.c / prev.c - 1) * 100 : 0;
      // 近5日累计涨幅
      const c5 = bars[i - 5]?.c > 0 ? (b.c / bars[i - 5].c - 1) * 100 : 0;
      // 量比 = 今量 / 前5日均量
      const avg5 = bars.slice(i - 5, i).reduce((a, x) => a + x.v, 0) / 5;
      const vr = avg5 > 0 ? b.v / avg5 : 0;

      // 收益：次日开盘买 → 再次日开盘卖
      const buyBar = bars[i + 1], sellBar = bars[i + 2];
      if (!buyBar?.o || !sellBar?.o) continue;
      const net = (sellBar.o / buyBar.o - 1) * 100 - ROUND_TRIP_COST_PCT;

      // 基准：所有票所有日的次日收益
      base.push(net);

      // A. 缩量回踩
      if (chg > -3 && chg < 0 && vr < 0.8 && c5 < 15) A.push(net);
      // B. 横盘蓄势
      if (c5 > -3 && c5 < 3 && chg > 0 && chg < 2 && vr < 1) B.push(net);
      // C. 连阴后首阳
      const c3 = bars[i - 3]?.c > 0 ? (bars[i - 1].c / bars[i - 3].c - 1) * 100 : 0;
      if (c3 > -3 && c3 < 0 && chg > 0 && chg < 2 && vr < 1.2) C.push(net);
    }
    processed++;
    if (processed % 500 === 0) console.log(`  进度 ${processed}/${pool.length}`);
  }

  const out = {
    at: new Date().toISOString(),
    legality: `T+1开盘买→再次日开盘卖，扣成本${ROUND_TRIP_COST_PCT.toFixed(3)}%`,
    base: stat(base),
    A_缩量回踩: stat(A),
    B_横盘蓄势: stat(B),
    C_连阴后首阳: stat(C),
  };
  await writeFile(join(DATA, "mild-rise.json"), JSON.stringify(out, null, 2));

  console.log("\n[mild-rise] 完成");
  const pr = (k: string, s: ReturnType<typeof stat>) => {
    if (s) console.log(`  ${k}: n=${s.n} 均${s.meanPct >= 0 ? "+" : ""}${s.meanPct.toFixed(2)}% 胜率${s.winRatePct.toFixed(1)}% t=${s.t?.toFixed(2) ?? "-"}`);
  };
  pr("基准(全样本次日)", out.base);
  pr("A_缩量回踩", out.A_缩量回踩);
  pr("B_横盘蓄势", out.B_横盘蓄势);
  pr("C_连阴后首阳", out.C_连阴后首阳);
}

await main();
