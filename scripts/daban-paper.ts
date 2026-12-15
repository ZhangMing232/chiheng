/**
 * 打板前向模拟盘（2026-11-18）——真钱进场前的第一道闸门。
 *
 * 用户核心担忧：「只能赚不能亏，别亏完了说对不起」。
 * 诚实回答：没有任何信号能保证每笔赚。能防「亏完」的机制是：
 *   **先模拟盘验证赚不赚，赚了才上真钱；不赚，真钱一分不进场。**
 *
 * 本脚本做「前向模拟」：按信号规则（封死无炸板 + 封单≥0.3亿），
 * 从历史某天起逐日模拟「当天打板 → 次日开盘卖」，滚出累计净值。
 * 关键：只回看「当天能看到的信息」，绝不用未来价（次日开盘价是卖出，天然合法）。
 *
 * 判决（写死）：
 *   模拟盘跑满 20 笔：
 *     累计收益 > 0 且 胜率 ≥ 55% → 允许广发上真钱（每次≤1800元）
 *     否则 → 信号不通过，真钱不进场，继续观察
 *
 * 用法：node --experimental-strip-types --import ./scripts/alias.mjs scripts/daban-paper.ts [起始日期]
 * 输出：data/daban-paper.json
 */

import { readFile, writeFile } from "node:fs/promises";
import { readdirSync } from "node:fs";
import { join } from "node:path";
import { ROUND_TRIP_COST_PCT, type LegalBar } from "../src/lib/market/backtest-legality.ts";
import { judgePaper, type PaperTrade } from "./lib/daban-paper.ts";

const DATA = join(process.cwd(), "data");

type LimitUpRow = { id: string; name: string; code: string; streak: number; breaks: number; sealFund: number; industry: string };
type Pool = { date: string; limitUp: LimitUpRow[] };

async function readBars(id: string): Promise<(LegalBar & { v: number })[]> {
  try {
    const raw = JSON.parse(await readFile(join(DATA, "backtest", "kline", `${id}.json`), "utf8")) as {
      date: string; o: number; h: number; l: number; c: number; v: number;
    }[];
    return raw.filter((b) => b.o > 0 && b.c > 0).map((b) => ({ date: b.date, o: b.o, h: b.h, l: b.l, c: b.c, v: b.v ?? 0 }));
  } catch { return []; }
}

async function main() {
  const startDate = process.argv[2] ?? "2026-10-23";
  const dates = readdirSync(join(DATA, "history", "limit-pools"))
    .filter((f) => f.endsWith(".json")).map((f) => f.replace(".json", "")).sort()
    .filter((d) => d >= startDate);

  console.log(`[daban-paper] 前向模拟盘：${dates.length} 个交易日，从 ${dates[0]} 起`);

  const trades: PaperTrade[] = [];
  const nav = 100_000; // 模拟本金 10 万（标准化，只看收益率）
  let equity = 100_000;

  for (const date of dates) {
    let pool: Pool;
    try { pool = JSON.parse(await readFile(join(DATA, "history", "limit-pools", `${date}.json`), "utf8")); }
    catch { continue; }

    // 当天信号：封死无炸板 + 封单≥0.3亿（与 daban-scan.ts 同口径）
    const signals = pool.limitUp
      .filter((r) => r.breaks === 0 && r.sealFund >= 0.3e8)
      .sort((a, b) => b.sealFund - a.sealFund);

    if (signals.length === 0) continue;

    // 每天只打 1 只（最强封单），单笔 20% 仓位
    const pick = signals[0];
    const bars = await readBars(pick.id);
    const i = bars.findIndex((b) => b.date === date);
    if (i < 0 || !bars[i + 1]?.o) continue;

    const buy = bars[i].c;            // 涨停日收盘价（打板价）
    const sell = bars[i + 1].o;       // 次日开盘价（卖出）
    if (buy <= 0 || sell <= 0) continue;

    const gross = (sell / buy - 1) * 100;
    const net = gross - ROUND_TRIP_COST_PCT;

    // 单笔 20% 仓位，净值按此滚动
    const positionPct = 0.20;
    const pnl = equity * positionPct * (net / 100);
    equity += pnl;

    trades.push({ date, name: pick.name, code: pick.code, buy: +buy.toFixed(2), sell: +sell.toFixed(2), net: +net.toFixed(2) });
  }

  // 判决：样本够 + 累计为正 + 胜率达标（纯函数 judgePaper）
  const verdict = judgePaper(trades, equity);

  const out = {
    at: new Date().toISOString(),
    mode: "前向模拟盘（当天封死无炸板+封单≥0.3亿打1只，次日开盘卖，单笔20%仓位）",
    legality: `T+1合法，扣成本${ROUND_TRIP_COST_PCT.toFixed(3)}%，无未来函数`,
    startDate,
    trades: verdict.trades,
    wins: verdict.wins,
    losses: verdict.trades - verdict.wins,
    winRate: +verdict.winRate.toFixed(1),
    totalNetPct: +verdict.totalNetPct.toFixed(2),
    finalEquity: +equity.toFixed(0),
    passed: verdict.passed,
    verdict: verdict.passed
      ? "通过：模拟盘赚钱且胜率≥55%，可上真钱（单笔≤1800元）"
      : `未通过：${verdict.reason}`,
    trades: trades.slice(-20),
  };
  await writeFile(join(DATA, "daban-paper.json"), JSON.stringify(out, null, 2));

  console.log("\n[daban-paper] 前向模拟盘结果：");
  console.log(`  交易 ${verdict.trades} 笔，胜 ${verdict.wins} 负 ${verdict.trades - verdict.wins}`);
  console.log(`  胜率 ${verdict.winRate.toFixed(1)}%，累计 ${verdict.totalNetPct >= 0 ? "+" : ""}${verdict.totalNetPct.toFixed(2)}%`);
  console.log(`  模拟净值 100000 → ${equity.toFixed(0)}`);
  console.log(`  判决：${verdict.passed ? "✅ 通过，可上真钱" : "❌ 未通过，真钱不进场（" + verdict.reason + "）"}`);
  console.log("\n最近 10 笔：");
  for (const t of trades.slice(-10)) {
    console.log(`  ${t.date} ${t.name} 买${t.buy}→卖${t.sell} ${t.net >= 0 ? "+" : ""}${t.net.toFixed(2)}%`);
  }
}

await main();
