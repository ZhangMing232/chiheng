/**
 * 涨停次日「开盘分歧」挖掘（2026-11-18）——验证「买在分歧、卖在一致」。
 *
 * 上一轮 limitup-rhythm.ts 已经证明：涨停次日追买整体负期望（胜率36%）。
 * 但用户反复强调的核心是「买在分歧、卖在一致」——涨停次日「高开=一致追涨」
 * 大概率接盘，「低开=分歧」反而可能是机会。本脚本按次日开盘涨幅分层验证。
 *
 * 维度：次日开盘涨幅 = (次日开盘 / 涨停日收盘 - 1)
 *   - 低开 <-2%：强分歧（有人恐慌砸盘）
 *   - 低开 -2%~0：分歧
 *   - 平开 0~+2%：中性
 *   - 高开 +2%~+5%：一致
 *   - 大幅高开 >+5%：强一致（追高）
 *
 * 用法：node --experimental-strip-types --import ./scripts/alias.mjs scripts/limitup-divergence.ts
 * 输出：data/limitup-divergence.json
 */

import { readFile, writeFile } from "node:fs/promises";
import { readdirSync } from "node:fs";
import { join } from "node:path";
import { ROUND_TRIP_COST_PCT, type LegalBar } from "../src/lib/market/backtest-legality.ts";

const DATA = join(process.cwd(), "data");

type LimitUpRow = { id: string; name: string; streak: number; breaks: number; sealFund: number; industry: string };
type Pool = { date: string; limitUp: LimitUpRow[] };

async function readBars(id: string): Promise<(LegalBar & { v: number })[]> {
  try {
    const raw = JSON.parse(await readFile(join(DATA, "backtest", "kline", `${id}.json`), "utf8")) as {
      date: string; o: number; h: number; l: number; c: number; v: number;
    }[];
    return raw.filter((b) => b.o > 0 && b.c > 0).map((b) => ({ date: b.date, o: b.o, h: b.h, l: b.l, c: b.c, v: b.v ?? 0 }));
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
  const dates = readdirSync(join(DATA, "history", "limit-pools"))
    .filter((f) => f.endsWith(".json")).map((f) => f.replace(".json", "")).sort();

  const buckets: Record<string, number[]> = {};
  const add = (k: string, v: number) => { (buckets[k] ??= []).push(v); };
  let total = 0;

  for (const date of dates) {
    let pool: Pool;
    try { pool = JSON.parse(await readFile(join(DATA, "history", "limit-pools", `${date}.json`), "utf8")); }
    catch { continue; }

    for (const row of pool.limitUp) {
      const bars = await readBars(row.id);
      if (bars.length < 10) continue;
      const sigIdx = bars.findIndex((b) => b.date === date);
      if (sigIdx < 0) continue;
      const sigBar = bars[sigIdx];        // 涨停日
      const buyBar = bars[sigIdx + 1];    // 次日（买入日）
      const sellBar = bars[sigIdx + 2];   // 再次日（卖出日）
      if (!buyBar || !sellBar) continue;
      if (!(buyBar.o > 0) || !(sellBar.o > 0) || !(sigBar.c > 0)) continue;

      // 次日开盘涨幅（相对涨停日收盘）
      const openGap = (buyBar.o / sigBar.c - 1) * 100;

      // 收益：次日开盘买 → 再次日开盘卖
      const gross = (sellBar.o / buyBar.o - 1) * 100;
      const net = gross - ROUND_TRIP_COST_PCT;
      total++;

      // 开盘涨幅分层
      if (openGap < -2) add("gap:低开<-2%", net);
      else if (openGap < 0) add("gap:低开-2~0%", net);
      else if (openGap < 2) add("gap:平开0~2%", net);
      else if (openGap < 5) add("gap:高开2~5%", net);
      else add("gap:高开>5%", net);

      // 合并：分歧（低开）vs 一致（高开）
      if (openGap < 0) add("分歧:低开", net);
      else add("一致:高开", net);

      // 首板的分歧 vs 一致（首板样本最大，最值得看）
      if (row.streak <= 1) {
        if (openGap < 0) add("首板:低开分歧", net);
        else add("首板:高开一致", net);
      }
    }
  }

  console.log(`[limitup-divergence] 涨停次日开盘分歧分析：${total} 笔\n`);
  const out: Record<string, ReturnType<typeof stat>> = {};
  for (const [k, v] of Object.entries(buckets)) out[k] = stat(v);

  const print = (k: string) => {
    const s = out[k];
    if (s) console.log(`  ${k}: n=${s.n} 均${s.meanPct >= 0 ? "+" : ""}${s.meanPct.toFixed(2)}% 胜率${s.winRatePct.toFixed(1)}% t=${s.t?.toFixed(2) ?? "-"}`);
  };

  console.log("① 次日开盘涨幅分层：");
  ["gap:低开<-2%", "gap:低开-2~0%", "gap:平开0~2%", "gap:高开2~5%", "gap:高开>5%"].forEach(print);
  console.log("② 分歧 vs 一致：");
  ["分歧:低开", "一致:高开"].forEach(print);
  console.log("③ 首板的分歧 vs 一致：");
  ["首板:低开分歧", "首板:高开一致"].forEach(print);

  await writeFile(join(DATA, "limitup-divergence.json"), JSON.stringify({
    at: new Date().toISOString(),
    legality: `T+1开盘买→再次日开盘卖，扣成本${ROUND_TRIP_COST_PCT.toFixed(3)}%`,
    datesRange: [dates[0], dates[dates.length - 1]],
    total, buckets: out,
  }, null, 2));
  console.log("\n[limitup-divergence] 完成，落盘 data/limitup-divergence.json");
}

await main();
