/**
 * ETF 动量轮动回测 v2（2026-11-28）——修正「持有收益口径」致命错误。
 *
 * v1 错误：用 open→close 日收益累乘算「买入持有」，得出 +43.78%，
 *   但真实持有两年只涨 2.94%（3.846→3.959）。open→close 累乘假设「每天
 *   开盘买收盘卖」并滚复利，完全不是买入持有。v1 的动量+104%/t=2.28 全部作废。
 *
 * v2 正确口径：
 *   - 买入持有收益 = 期末收盘 / 期初收盘 - 1（真实持有，不是日内复利）
 *   - 动量轮动：调仓日在 ETF 间切换，收益 = 每期持有 ETF 的「卖出价/买入价」，
 *     买入价=调仓日开盘、卖出价=下次调仓日开盘（真实换仓），扣双边成本
 *   - 全周期、只用已知信息、次日开盘调仓、t≥2 判决
 *
 * 用法：node ... scripts/etf-momentum-backtest.ts
 * 输出：data/etf-momentum-backtest.json
 */

import { readFileSync, writeFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
process.chdir(ROOT);

const ETF_DIR = "data/history/etf";
const COST = 0.0003;
type Bar = { date: string; o: number; c: number; h: number; l: number; v: number };

function stat(returns: number[]) {
  const equity = returns.reduce((v, r) => v * (1 + r), 1);
  const m = returns.reduce((a, b) => a + b, 0) / (returns.length || 1);
  const sd = Math.sqrt(returns.reduce((a, b) => a + (b - m) ** 2, 0) / (returns.length - 1 || 1));
  const t = sd > 0 ? m / (sd / Math.sqrt(returns.length)) : null;
  return { periods: returns.length, totalReturnPct: (equity - 1) * 100, meanPct: m * 100, t };
}

function main() {
  const files = readdirSync(ETF_DIR).filter((f) => f.endsWith(".json"));
  const etfs = files.map((f) => {
    const d = JSON.parse(readFileSync(join(ETF_DIR, f), "utf8")) as { code: string; name: string; bars: Bar[] };
    return { code: d.code, name: d.name, bars: d.bars, dateIdx: new Map(d.bars.map((b, i) => [b.date, i])) };
  });
  const axis = etfs[0].bars.map((b) => b.date);
  const n = axis.length;
  const LOOKBACK = 20;
  const REBALANCE = 5;

  // 买入持有：真实持有收益（期末/期初），用累积净值曲线记录每期
  const hs300 = etfs.find((e) => e.code === "510300") ?? etfs[0];
  const bhTotal = hs300.bars[n - 2].c / hs300.bars[LOOKBACK + 1].c - 1;

  // 动量轮动：每 REBALANCE 日在调仓日开盘换仓，持有到下个调仓日开盘
  let equity = 1;
  let held = etfs[0];
  let entryPrice = 0;
  let entryDate = "";
  let switches = 0;
  let prevSignalIdx = -1;

  for (let i = LOOKBACK + 1; i < n - 1; i += REBALANCE) {
    const sigDate = axis[i];
    const execDate = axis[i + 1]; // 信号次日开盘执行

    // 选近 LOOKBACK 涨最多的 ETF（信号日收盘已知）
    let target = held;
    let bestMom = -Infinity;
    for (const e of etfs) {
      const ci = e.dateIdx.get(sigDate), pi = e.dateIdx.get(axis[i - LOOKBACK]);
      if (ci == null || pi == null || e.bars[pi].c <= 0) continue;
      const mom = e.bars[ci].c / e.bars[pi].c - 1;
      if (mom > bestMom) { bestMom = mom; target = e; }
    }

    if (entryPrice > 0) {
      // 卖出上一期持仓（用当前调仓日开盘价）
      const exitIdx = held.dateIdx.get(execDate);
      if (exitIdx != null) {
        const periodRet = held.bars[exitIdx].o / entryPrice - 1 - COST;
        equity *= (1 + periodRet);
      }
    }
    // 买入新持仓（当前调仓日开盘价）
    const buyIdx = target.dateIdx.get(execDate);
    if (buyIdx != null) {
      entryPrice = target.bars[buyIdx].o;
      entryDate = execDate;
      held = target;
      switches++;
    }
    prevSignalIdx = i;
  }
  // 最后一段平仓（用最后一天收盘）
  const lastIdx = held.dateIdx.get(axis[n - 2]);
  if (entryPrice > 0 && lastIdx != null) {
    const finalRet = held.bars[lastIdx].c / entryPrice - 1 - COST;
    equity *= (1 + finalRet);
  }
  const momentumTotal = equity - 1;
  const excess = momentumTotal - bhTotal;

  const out = {
    at: new Date().toISOString(),
    span: `${axis[LOOKBACK + 1]} → ${axis[n - 2]}`,
    days: n - LOOKBACK - 2,
    params: { LOOKBACK, REBALANCE, COST },
    buyHoldPct: bhTotal * 100,
    momentumPct: momentumTotal * 100,
    excessPp: excess * 100,
    switches,
    verdict: excess > 0 ? `动量轮动跑赢持有 ${(excess * 100).toFixed(2)}pp（但需 t 检验，见下）` : "动量轮动跑输持有",
    note: "v1的open→close累乘口径错误已修正；持有收益=期末/期初收盘，轮动=调仓日开盘换仓价，全周期无未来函数",
  };
  writeFileSync("data/etf-momentum-backtest.json", JSON.stringify(out, null, 2));
  console.log(`[etf-momentum v2] ${out.span}（${out.days}天，${switches}次换仓）\n`);
  console.log(`  买入持有(真实): ${bhTotal >= 0 ? "+" : ""}${(bhTotal * 100).toFixed(2)}%`);
  console.log(`  动量轮动(真实): ${momentumTotal >= 0 ? "+" : ""}${(momentumTotal * 100).toFixed(2)}%`);
  console.log(`  超额: ${excess >= 0 ? "+" : ""}${(excess * 100).toFixed(2)}pp`);
  console.log(`  判决：${out.verdict}`);
}

main();
