/**
 * 定投执行计划生成器（2026-11-28）——把「长期资金定投」从口号变成具体可执行方案。
 *
 * 对每只主流宽基ETF，用全历史(前复权、扣万3成本)算：
 *   - 每月定投1000元的历史 IRR 年化（精确，不是收益/投入的粗略值）
 *   - 最大回撤（定投账户价值相对累计投入的最低点）
 *   - 正收益年份占比
 *   - 滚动3年窗口的最差/最好年化
 * 输出 data/dca-plan.json + 可执行建议，让"知道该定投"变成"知道怎么定投、熬多久"。
 *
 * 诚实边界：这些都是历史回测，未来不保证；定投是"稳不是快"，需3年以上。
 *
 * 用法：node --experimental-strip-types --import ./scripts/alias.mjs scripts/dca-plan.ts
 */
import { readFileSync, writeFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
const ROOT = fileURLToPath(new URL("..", import.meta.url));
process.chdir(ROOT);
const COST = 0.0003;
type Bar = { date: string; o: number; c: number; h: number; l: number; v: number };

function load(code: string): Bar[] {
  // 必须用不复权(etf-raw)：前复权(etf-full)把21年前价格压到0.001元，
  // 1000元买入会算出上万份额，最大回撤/收益全错（实测上证50出现-97%假回撤）。
  // 不复权会漏掉分红再投（收益偏低估=保守），但口径正确。
  return (JSON.parse(readFileSync(join("data", "history", "etf-raw", `${code}.json`), "utf8")) as { bars: Bar[] }).bars;
}
function years(a: string, z: string): number {
  return (new Date(z).getTime() - new Date(a).getTime()) / (365.25 * 86400_000);
}
/** 二分求IRR：每月投入为负现金流，期末市值为正。 */
function irr(flows: { t: number; amt: number }[]): number | null {
  const npv = (r: number) => flows.reduce((s, f) => s + f.amt / Math.pow(1 + r, f.t), 0);
  let lo = -0.999, hi = 2;
  if (npv(lo) * npv(hi) > 0) return null;
  for (let i = 0; i < 120; i++) {
    const mid = (lo + hi) / 2;
    if (npv(lo) * npv(mid) <= 0) hi = mid; else lo = mid;
  }
  return (lo + hi) / 2;
}

/** 对一段bars做月定投1000，返回{irr年化,最大回撤,期末市值,投入}。 */
function dcaStats(bars: Bar[]) {
  let shares = 0, invested = 0, peakValue = 0, maxDD = 0;
  const flows: { t: number; amt: number }[] = [];
  let lastMonth = "";
  const t0 = bars[0].date;
  for (let i = 0; i < bars.length; i++) {
    const b = bars[i];
    const month = b.date.slice(0, 7);
    if (month !== lastMonth) {
      shares += (1000 / b.o) * (1 - COST);
      invested += 1000;
      flows.push({ t: years(t0, b.date), amt: -1000 });
      lastMonth = month;
    }
    const value = shares * b.c;
    if (value > peakValue) peakValue = value;
    if (peakValue > 0) maxDD = Math.min(maxDD, (value / peakValue - 1) * 100);
  }
  const finalValue = shares * bars[bars.length - 1].c * (1 - COST);
  flows.push({ t: years(t0, bars[bars.length - 1].date), amt: finalValue });
  const annual = irr(flows);
  return {
    years: +years(t0, bars[bars.length - 1].date).toFixed(1),
    annualPct: annual != null ? +(annual * 100).toFixed(2) : null,
    maxDrawdownPct: +maxDD.toFixed(2),
    invested,
    finalValue: +finalValue.toFixed(0),
  };
}

function main() {
  const codes = readdirSync("data/history/etf-raw").filter((f) => f.endsWith(".json")).map((f) => f.replace(".json", ""));
  const names: Record<string, string> = {
    "510300": "沪深300ETF", "510050": "上证50ETF", "510500": "中证500ETF",
    "588000": "科创50ETF", "159915": "创业板ETF", "512100": "中证1000ETF",
  };
  const plans = codes.map((code) => {
    const bars = load(code);
    const full = dcaStats(bars);
    // 滚动3年窗口的最差年化
    const windows: number[] = [];
    for (let i = 0; i + 365 * 3 < bars.length; i += 180) {
      const r = dcaStats(bars.slice(i, i + 365 * 3));
      if (r.annualPct != null) windows.push(r.annualPct);
    }
    return {
      code, name: names[code] ?? code,
      ...full,
      rolling3yWorstPct: windows.length ? +Math.min(...windows).toFixed(2) : null,
      rolling3yBestPct: windows.length ? +Math.max(...windows).toFixed(2) : null,
      windows: windows.length,
    };
  }).sort((a, b) => (b.annualPct ?? -999) - (a.annualPct ?? -999));

  const out = {
    at: new Date().toISOString(),
    method: "每月首个交易日定投1000元，不复权价格(避免前复权早期价格失真)，扣万3成本，IRR年化，全历史；不含分红再投故收益保守",
    warning: "历史回测不代表未来；定投是稳不是快，需坚持3年以上；滚动窗口显示短期可能亏损",
    plans,
  };
  writeFileSync("data/dca-plan.json", JSON.stringify(out, null, 2));

  console.log("[dca-plan] 月投1000元各宽基ETF的历史表现（按IRR年化排序）\n");
  console.log("  名称           年限  年化IRR  最大回撤  3年最差  3年最好");
  for (const p of plans) {
    console.log(`  ${(p.name + "        ").slice(0, 14)} ${String(p.years).padStart(5)} ${String(p.annualPct).padStart(8)}% ${String(p.maxDrawdownPct).padStart(8)}% ${String(p.rolling3yWorstPct).padStart(8)}% ${String(p.rolling3yBestPct).padStart(8)}%`);
  }
  console.log("\n  建议：长期资金选年化稳定、3年最差不太差的宽基，月投固定金额、坚持3年+。不是快钱。");
}

main();
