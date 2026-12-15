/**
 * 打板吃溢价回测（2026-11-18）——直接回答「要赚钱，不要少亏」。
 *
 * 之前测的是「涨停次日开盘买入→再次日卖」= 接力，负期望（钱在涨停当天被赚走）。
 * 这次测的是 A 股短线真正赚钱的路：**涨停当天打板买入 → 次日开盘卖出**，吃次日高开溢价。
 *
 * 关键区别：
 *   - 打板 = 涨停当天（收盘价≈涨停价）买入，吃「次日高开」的溢价
 *   - 接力 = 次日开盘才买，吃「再次日」的溢价（已经晚了一拍，成了接盘侠）
 *
 * 合法性：
 *   - 涨停日买入 → 次日卖出，天然满足 T+1（隔一日）
 *   - 无未来函数：涨停当天盘中就知道它涨停了、能打板，次日开盘卖
 *   - 剔除一字板（开盘价≈涨停价=买不进），只有「盘中涨停」能打板
 *
 * 数据：data/history/limit-pools（18天涨停池）+ data/backtest/kline（日K）
 *
 * 用法：node --experimental-strip-types --import ./scripts/alias.mjs scripts/daban.ts
 * 输出：data/daban.json
 */

import { readFile, writeFile } from "node:fs/promises";
import { readdirSync } from "node:fs";
import { join } from "node:path";
import { ROUND_TRIP_COST_PCT, type LegalBar } from "../src/lib/market/backtest-legality.ts";

const DATA = join(process.cwd(), "data");

type LimitUpRow = { id: string; name: string; price: number; streak: number; breaks: number; sealFund: number; industry: string };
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
  let total = 0, skippedYizi = 0;

  for (const date of dates) {
    let pool: Pool;
    try { pool = JSON.parse(await readFile(join(DATA, "history", "limit-pools", `${date}.json`), "utf8")); }
    catch { continue; }

    for (const row of pool.limitUp) {
      const bars = await readBars(row.id);
      if (bars.length < 10) continue;
      const i = bars.findIndex((b) => b.date === date);
      if (i < 0) continue;
      const limitBar = bars[i];     // 涨停日
      const nextBar = bars[i + 1];  // 次日
      if (!nextBar || !(nextBar.o > 0) || !(limitBar.c > 0)) continue;

      // 一字板：开盘价 ≈ 涨停价（收盘价），盘中没机会买进 → 剔除
      const openVsLimit = (limitBar.o / limitBar.c - 1) * 100;
      if (openVsLimit > -0.5) { skippedYizi++; continue; } // 开盘就在涨停（一字/秒板），买不进

      // 打板：涨停日以收盘价（≈涨停价）买入，次日开盘卖出
      const gross = (nextBar.o / limitBar.c - 1) * 100;
      const net = gross - ROUND_TRIP_COST_PCT;
      total++;

      add("全部打板", net);

      // 连板分层
      if (row.streak <= 1) add("首板", net);
      else if (row.streak === 2) add("2板", net);
      else add("3板+", net);

      // 炸板次数
      add(row.breaks === 0 ? "封死(无炸板)" : "炸过板", net);

      // 封单资金
      const sealYi = row.sealFund / 1e8;
      if (sealYi >= 3) add("封单≥3亿", net);
      else if (sealYi >= 1) add("封单1-3亿", net);
      else if (sealYi >= 0.3) add("封单0.3-1亿", net);
      else add("封单<0.3亿", net);

      // 盘中涨停时间（用开盘涨幅近似：开盘越低=封板越晚）
      // 开盘涨幅 = (涨停日开盘/昨收-1)。昨收 = 前一日收盘
      const prevBar = bars[i - 1];
      if (prevBar?.c) {
        const openChg = (limitBar.o / prevBar.c - 1) * 100;
        if (openChg < 2) add("开盘低开/平开", net);
        else if (openChg < 5) add("开盘+2~5%", net);
        else add("开盘+5%以上", net);
      }

      // 首板且封死
      if (row.streak <= 1 && row.breaks === 0) add("首板+封死", net);
      if (row.streak >= 2 && row.breaks === 0) add("连板+封死", net);
    }
  }

  console.log(`[daban] 打板吃溢价：${total} 笔（剔除一字板 ${skippedYizi} 笔）\n`);
  const out: Record<string, ReturnType<typeof stat>> = {};
  for (const [k, v] of Object.entries(buckets)) out[k] = stat(v);

  const print = (title: string, keys: string[]) => {
    console.log(title);
    for (const k of keys) {
      const s = out[k];
      if (s) console.log(`  ${k}: n=${s.n} 均${s.meanPct >= 0 ? "+" : ""}${s.meanPct.toFixed(2)}% 胜率${s.winRatePct.toFixed(1)}% t=${s.t?.toFixed(2) ?? "-"}`);
    }
  };

  print("① 全部打板", ["全部打板"]);
  print("② 连板分层", ["首板", "2板", "3板+"]);
  print("③ 炸板", ["封死(无炸板)", "炸过板"]);
  print("④ 封单资金", ["封单≥3亿", "封单1-3亿", "封单0.3-1亿", "封单<0.3亿"]);
  print("⑤ 开盘涨幅(封板早晚)", ["开盘低开/平开", "开盘+2~5%", "开盘+5%以上"]);
  print("⑥ 组合", ["首板+封死", "连板+封死"]);

  await writeFile(join(DATA, "daban.json"), JSON.stringify({
    at: new Date().toISOString(),
    legality: `涨停日收盘价买入(打板)→次日开盘卖，扣成本${ROUND_TRIP_COST_PCT.toFixed(3)}%，剔除一字板`,
    datesRange: [dates[0], dates[dates.length - 1]],
    total, skippedYizi, buckets: out,
  }, null, 2));
  console.log("\n[daban] 完成，落盘 data/daban.json");
}

await main();
