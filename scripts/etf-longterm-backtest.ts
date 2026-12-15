/**
 * 长期持有 ETF 策略对比回测（2026-11-28）——用全历史(14-21年)回答「怎么长期持有最赚钱」。
 *
 * 此前2年样本恰好震荡，得不出结论。本脚本用510300(14年)/510050(21年)全历史，
 * 严谨对比四种方式（都扣万3单边成本）：
 *   S1 一次性买入并持有
 *   S2 每月定投固定金额
 *   S3 每月定投 + 逢跌10%加仓一倍
 *   S4 每年再平衡（本脚本只有单ETF，退化为持有，仅作对照）
 *
 * 口径严谨性：
 *   - 定投用「投入资金的时间加权」算年化（IRR近似），不能只看总份额收益（会高估）
 *   - 前复权 fqt=1（分红再投），符合真实持有
 *   ⚠️ 口径过时·待复核（2026-12-15 任务书 005）：本脚本全历史收益用前复权 etf-full，
 *      与 ADJUSTMENT_RULE.backtestUse="fqt=0" 冲突；前复权等差口径会扭曲早期价格与收益率，
 *      历史结论不得冒充有效，须用 etf-raw（fqt=0）复核后再引用。
 *   - 全周期，无选择性区间
 *
 * 用法：node ... scripts/etf-longterm-backtest.ts
 * 输出：data/etf-longterm-backtest.json
 */
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
const ROOT = fileURLToPath(new URL("..", import.meta.url));
process.chdir(ROOT);
const COST = 0.0003;
type Bar = { date: string; o: number; c: number; h: number; l: number; v: number };

function load(code: string): Bar[] {
  return (JSON.parse(readFileSync(join("data", "history", "etf-full", `${code}.json`), "utf8")) as { bars: Bar[] }).bars;
}

/** 二分法求年化IRR（现金流：每期投入为负，期末市值为正）。 */
function irr(cashflows: { t: number; amount: number }[]): number | null {
  const npv = (r: number) => cashflows.reduce((s, cf) => s + cf.amount / Math.pow(1 + r, cf.t), 0);
  let lo = -0.99, hi = 1.0;
  if (npv(lo) * npv(hi) > 0) return null;
  for (let i = 0; i < 100; i++) {
    const mid = (lo + hi) / 2;
    if (npv(lo) * npv(mid) <= 0) hi = mid; else lo = mid;
  }
  return (lo + hi) / 2;
}

function backtest(bars: Bar[]) {
  const n = bars.length;
  const years = (new Date(bars[n - 1].date).getTime() - new Date(bars[0].date).getTime()) / (365.25 * 86400_000);

  // S1 一次性买入：首日开盘买，末日收盘卖
  const entry = bars[0].o * (1 + COST);
  const exit = bars[n - 1].c * (1 - COST);
  const lumpProfitPct = (exit / entry - 1) * 100;
  const lumpAnnual = (Math.pow(exit / entry, 1 / years) - 1) * 100;

  // S2/S3 按月定投：每月首个交易日买固定 1000 元
  function dca(withDipBuying: boolean) {
    let shares = 0, invested = 0;
    const flows: { t: number; amount: number }[] = [];
    let lastMonth = "";
    let peak = 0;
    let lastDipIdx = -100;
    for (let i = 0; i < n; i++) {
      const b = bars[i];
      const month = b.date.slice(0, 7);
      const t = (new Date(b.date).getTime() - new Date(bars[0].date).getTime()) / (365.25 * 86400_000);
      if (b.c > peak) peak = b.c;
      const firstOfMonth = month !== lastMonth;
      // 逢跌加仓：每月最多一次，且需距上次加仓≥20交易日、较峰值跌≥10%——
      // 防止跌势中每天触发导致投入暴增（此前bug：21年投入939万）。
      const dip = withDipBuying && b.c / peak - 1 <= -0.10 && (i - lastDipIdx) >= 20;
      if (firstOfMonth || dip) {
        const amount = dip ? 2000 : 1000; // 逢跌加仓一倍
        const bought = (amount / b.o) * (1 - COST);
        shares += bought;
        invested += amount;
        flows.push({ t, amount: -amount });
        if (firstOfMonth) lastMonth = month;
        if (dip) lastDipIdx = i;
      }
    }
    const finalValue = shares * bars[n - 1].c * (1 - COST);
    flows.push({ t: years, amount: finalValue });
    const annual = irr(flows);
    return { invested, finalValue, profitPct: (finalValue / invested - 1) * 100, annualPct: annual != null ? annual * 100 : null };
  }
  const dcaPlain = dca(false);
  const dcaDip = dca(true);

  return {
    years: +years.toFixed(1),
    S1_lumpSum: { profitPct: +lumpProfitPct.toFixed(2), annualPct: +lumpAnnual.toFixed(2) },
    S2_dcaMonthly: { invested: dcaPlain.invested, profitPct: +dcaPlain.profitPct.toFixed(2), annualPct: dcaPlain.annualPct != null ? +dcaPlain.annualPct.toFixed(2) : null },
    S3_dcaWithDip: { invested: dcaDip.invested, profitPct: +dcaDip.profitPct.toFixed(2), annualPct: dcaDip.annualPct != null ? +dcaDip.annualPct.toFixed(2) : null },
  };
}

const results: Record<string, ReturnType<typeof backtest>> = {};
for (const code of ["510300", "510050"]) {
  results[code] = backtest(load(code));
}
const out = {
  at: new Date().toISOString(),
  note: "口径过时·待复核：前复权数据，与 ADJUSTMENT_RULE(fqt=0) 冲突；扣万3单边、IRR、无选择性区间部分保留",
  results,
};
writeFileSync("data/etf-longterm-backtest.json", JSON.stringify(out, null, 2));
console.log("[etf-longterm] 长期持有方式对比（全历史，IRR年化）\n");
for (const [code, r] of Object.entries(results)) {
  console.log(`${code}（${r.years}年）:`);
  console.log(`  一次性买入: 总${r.S1_lumpSum.profitPct}% 年化${r.S1_lumpSum.annualPct}%`);
  console.log(`  月定投:     投入${r.S2_dcaMonthly.invested} 总${r.S2_dcaMonthly.profitPct}% 年化${r.S2_dcaMonthly.annualPct}%`);
  console.log(`  定投+逢跌:  投入${r.S3_dcaWithDip.invested} 总${r.S3_dcaWithDip.profitPct}% 年化${r.S3_dcaWithDip.annualPct}%`);
}
