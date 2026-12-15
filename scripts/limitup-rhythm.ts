/**
 * 涨停节奏规律挖掘（2026-11-18）——回答「涨停之后买入还能不能涨」。
 *
 * 用户的核心诉求：不看追涨/抄底的表象，只看「买入后能否上涨」。
 * 市场每天几十个涨停，钱在流动，要挖的是「涨停之后次日买入」的胜率规律。
 *
 * 分析对象：18 天涨停池（data/history/limit-pools/*.json）
 * 每只涨停股，测「次日开盘买入 → 再次日开盘卖出」的净收益（合法 T+1 口径）。
 *
 * 分层维度（先看这几个，谁区分度大就深挖谁）：
 *   1. 连板数 streak：1板 / 2板 / 3板+（首板 vs 高位接力）
 *   2. 炸板次数 breaks：0（一字/封死）vs ≥1（炸过板又回封，弱）
 *   3. 封单资金 sealFund：大封单 vs 小封单（封得牢不牢）
 *   4. 行业 industry：哪个行业的涨停次日有延续性
 *
 * 用法：node --experimental-strip-types --import ./scripts/alias.mjs scripts/limitup-rhythm.ts
 * 输出：data/limitup-rhythm.json
 */

import { readFile, writeFile } from "node:fs/promises";
import { readdirSync } from "node:fs";
import { join } from "node:path";
import { legalReturn, limitUpSealed, ROUND_TRIP_COST_PCT, type LegalBar } from "../src/lib/market/backtest-legality.ts";

const DATA = join(process.cwd(), "data");

type LimitUpRow = {
  id: string;
  name: string;
  price: number;
  pct: number;
  streak: number;
  breaks: number;
  sealFund: number;
  industry: string;
};

type Pool = { date: string; limitUp: LimitUpRow[] };

async function readBars(id: string): Promise<(LegalBar & { v: number })[]> {
  try {
    const raw = JSON.parse(await readFile(join(DATA, "backtest", "kline", `${id}.json`), "utf8")) as {
      date: string; o: number; h: number; l: number; c: number; v: number;
    }[];
    return raw
      .filter((b) => b.o > 0 && b.c > 0 && (b.v ?? 0) > 0)
      .map((b) => ({ date: b.date, o: b.o, h: b.h, l: b.l, c: b.c, v: b.v ?? 0 }));
  } catch {
    return [];
  }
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
    .filter((f) => f.endsWith(".json"))
    .map((f) => f.replace(".json", ""))
    .sort();

  console.log(`[limitup-rhythm] 分析 ${dates.length} 天涨停池：${dates[0]} → ${dates[dates.length - 1]}`);

  // 分桶累积收益
  const buckets: Record<string, number[]> = {};
  const add = (k: string, v: number) => { (buckets[k] ??= []).push(v); };

  let total = 0;
  let skippedSealed = 0;
  let skippedNoKline = 0;

  for (const date of dates) {
    let pool: Pool;
    try {
      pool = JSON.parse(await readFile(join(DATA, "history", "limit-pools", `${date}.json`), "utf8"));
    } catch { continue; }
    if (pool.limitUp.length === 0) continue;

    for (const row of pool.limitUp) {
      const bars = await readBars(row.id);
      if (bars.length < 10) { skippedNoKline++; continue; }
      const r = legalReturn(date, bars, 1, "open");
      if (!("pct" in r) || r.pct == null) { skippedNoKline++; continue; }
      // 次日一字涨停买不进
      const buyIdx = bars.findIndex((b) => b.date === r.buyDate);
      if (buyIdx >= 0 && limitUpSealed(bars[buyIdx], bars[buyIdx - 1]?.c ?? 0, row.id, row.name)) { skippedSealed++; continue; }

      const net = r.pct - ROUND_TRIP_COST_PCT;
      total++;

      // 1) 连板数
      if (row.streak <= 1) add("streak:1板", net);
      else if (row.streak === 2) add("streak:2板", net);
      else add("streak:3板+", net);

      // 2) 炸板次数
      add(row.breaks === 0 ? "breaks:0(封死)" : `breaks:${row.breaks}(炸板)`, net);
      add(row.breaks === 0 ? "breaks:封死" : "breaks:炸过板", net);

      // 3) 封单资金（亿元）
      const sealYi = row.sealFund / 1e8;
      if (sealYi >= 3) add("seal:≥3亿", net);
      else if (sealYi >= 1) add("seal:1-3亿", net);
      else if (sealYi >= 0.3) add("seal:0.3-1亿", net);
      else add("seal:<0.3亿", net);

      // 4) 行业
      if (row.industry) add(`industry:${row.industry}`, net);

      // 5) 综合：封死首板 vs 炸板首板 vs 高位接力
      if (row.streak <= 1 && row.breaks === 0) add("combo:封死首板", net);
      if (row.streak <= 1 && row.breaks > 0) add("combo:炸板首板", net);
      if (row.streak >= 2 && row.breaks === 0) add("combo:封死连板", net);
      if (row.streak >= 2 && row.breaks > 0) add("combo:炸板连板", net);
    }
  }

  console.log(`[limitup-rhythm] 总涨停 ${total} 笔（剔除一字涨停 ${skippedSealed}，无K线 ${skippedNoKline}）`);

  // 输出：按类别整理
  const out: Record<string, ReturnType<typeof stat>> = {};
  for (const [k, v] of Object.entries(buckets)) out[k] = stat(v);

  // 打印核心维度
  const print = (title: string, keys: string[]) => {
    console.log(`\n${title}`);
    for (const k of keys) {
      const s = out[k];
      if (s) console.log(`  ${k}: n=${s.n} 均${s.meanPct >= 0 ? "+" : ""}${s.meanPct.toFixed(2)}% 胜率${s.winRatePct.toFixed(1)}% t=${s.t?.toFixed(2) ?? "-"}`);
    }
  };

  print("① 连板数", ["streak:1板", "streak:2板", "streak:3板+"]);
  print("② 炸板", ["breaks:封死", "breaks:炸过板"]);
  print("③ 封单资金", ["seal:≥3亿", "seal:1-3亿", "seal:0.3-1亿", "seal:<0.3亿"]);
  print("④ 综合形态", ["combo:封死首板", "combo:炸板首板", "combo:封死连板", "combo:炸板连板"]);

  // 行业 top（只打印 n≥5 的，且按胜率排序）
  const industries = Object.entries(out)
    .filter(([k, s]) => k.startsWith("industry:") && s && s.n >= 5)
    .sort((a, b) => (b[1]!.winRatePct) - (a[1]!.winRatePct));
  console.log(`\n⑤ 行业（n≥5，按胜率排序，前10）`);
  for (const [k, s] of industries.slice(0, 10)) {
    console.log(`  ${k.replace("industry:", "")}: n=${s!.n} 均${s!.meanPct >= 0 ? "+" : ""}${s!.meanPct.toFixed(2)}% 胜率${s!.winRatePct.toFixed(1)}%`);
  }
  console.log(`  ...（行业后10 见文件）`);
  const worst = industries.slice(-10).reverse();
  for (const [k, s] of worst) {
    console.log(`  ${k.replace("industry:", "")}: n=${s!.n} 均${s!.meanPct >= 0 ? "+" : ""}${s!.meanPct.toFixed(2)}% 胜率${s!.winRatePct.toFixed(1)}%`);
  }

  await writeFile(join(DATA, "limitup-rhythm.json"), JSON.stringify({
    at: new Date().toISOString(),
    legality: `T+1开盘买→再次日开盘卖，扣成本${ROUND_TRIP_COST_PCT.toFixed(3)}%，一字涨停剔除`,
    datesRange: [dates[0], dates[dates.length - 1]],
    total, skippedSealed, skippedNoKline,
    buckets: out,
  }, null, 2));

  console.log("\n[limitup-rhythm] 完成，结果已落盘 data/limitup-rhythm.json");
}

await main();
