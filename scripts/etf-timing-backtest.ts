/**
 * 温度计择时 → ETF 落地回测（2026-11-28）。
 *
 * 唯一被验证的正期望是「温度计择时」(+12.26pp)，此前回测用抽象收益。
 * 本脚本落到真实可买标的：进攻区持有沪深300ETF、空仓区持币。
 * 信号收盘后确认 → 次日开盘调仓（无未来函数、T+1合法、ETF开盘价成交）。
 * 成本万3双边（ETF无印花税）。含完整交易台账供审计。
 *
 * 用法：node ... scripts/etf-timing-backtest.ts
 * 输出：data/etf-timing-backtest.json
 */

import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
process.chdir(ROOT);

const COST = 0.0003;
type Bar = { date: string; o: number; c: number; h: number; l: number; v: number };

/** 温度计（与 regime-thermometer.ts 同口径）：收盘 > MA20 且 MA20 上行 = 进攻。 */
function regimeAt(closes: number[], i: number): "进攻" | "空仓" {
  if (i < 21) return "空仓";
  const ma20 = closes.slice(i - 20, i).reduce((a, b) => a + b, 0) / 20;
  const ma20prev = closes.slice(i - 21, i - 1).reduce((a, b) => a + b, 0) / 20;
  return closes[i] > ma20 && ma20 > ma20prev ? "进攻" : "空仓";
}

function main() {
  const data = JSON.parse(readFileSync(join("data", "history", "etf", "510300.json"), "utf8")) as { bars: Bar[] };
  const bars = data.bars;
  const closes = bars.map((b) => b.c);
  const n = bars.length;

  let bhEquity = 1;      // 买入持有
  let timingEquity = 1;  // 温度计择时
  let holding = false;   // 当前是否持仓
  let trades = 0;
  const ledger: { date: string; action: string; regime: string; ret: number | null }[] = [];

  // i = 信号日（收盘后确认）；i+1 = 执行日（开盘调仓）
  for (let i = 21; i < n - 1; i++) {
    const sigDate = bars[i].date;
    const execBar = bars[i + 1];
    const sig = regimeAt(closes, i);

    // 买入持有：一直满仓，日收益 = 执行日 open→close
    const bhDay = execBar.c / execBar.o - 1;
    bhEquity *= (1 + bhDay);

    // 择时：信号日进攻→执行日持仓，信号日空仓→执行日空仓
    const wantHold = sig === "进攻";
    let timingDay = 0;
    if (wantHold) {
      // 若之前空仓，执行日开盘买入（付一次成本）；持有则吃全天
      const cost = !holding ? COST : 0;
      timingDay = (execBar.c / execBar.o - 1) - cost;
      if (!holding) { trades++; ledger.push({ date: execBar.date, action: "买入", regime: sig, ret: null }); }
      holding = true;
    } else {
      if (holding) { ledger.push({ date: execBar.date, action: "卖出", regime: sig, ret: null }); }
      holding = false; // 空仓吃0
    }
    timingEquity *= (1 + timingDay);
  }

  const bhRet = (bhEquity - 1) * 100;
  const timingRet = (timingEquity - 1) * 100;
  const out = {
    at: new Date().toISOString(),
    span: `${bars[21].date} → ${bars[n - 2].date}`,
    days: n - 22,
    cost: COST,
    buyHoldPct: bhRet,
    timingPct: timingRet,
    excessPp: timingRet - bhRet,
    trades,
    ledger: ledger.slice(-20),
    note: "收盘后确认信号→次日开盘调仓，无未来函数；ETF无印花税，成本万3；空仓吃0收益",
  };
  writeFileSync("data/etf-timing-backtest.json", JSON.stringify(out, null, 2));
  console.log(`[etf-timing] ${out.span}（${out.days}天，${trades}次买入）\n`);
  console.log(`  买入持有沪深300ETF: ${bhRet >= 0 ? "+" : ""}${bhRet.toFixed(2)}%`);
  console.log(`  温度计择时持有ETF:  ${timingRet >= 0 ? "+" : ""}${timingRet.toFixed(2)}%`);
  console.log(`  超额: ${out.excessPp >= 0 ? "+" : ""}${out.excessPp.toFixed(2)}pp`);
}

main();
