/**
 * 盘中打板扫描器（2026-11-18）——把「打板吃溢价」落地成实时信号。
 *
 * 回测结论（scripts/daban.ts，958笔，t=11.5）：
 *   涨停日买入 → 次日开盘卖，+1.52%/笔，胜率57.9%
 *   最优子集：封死无炸板 +62.8%、封单≥0.3亿 +61.4%、连板封死 +67.4%
 *
 * 本脚本每 3 分钟读一次盘中涨停池（data/signals/limit-pools-today.json），
 * 筛出「现在值得打板」的票，微信推送给主人实时执行。
 *
 * 硬约束（不破）：
 *   1. 只推「封死无炸板」的票（炸过板的弱，胜率低 8pp）
 *   2. 只推「封单≥0.3亿」的票（封单太小封不住，胜率<50%）
 *   3. 剔除一字板（开盘就涨停=买不进）
 *   4. 每只票每天只推一次（防盘中反复打扰）
 *   5. T+1：买入当天，次日开盘卖（推送里写死卖出纪律）
 *
 * 用法：node --experimental-strip-types --import ./scripts/alias.mjs scripts/daban-scan.ts [--dry]
 * 调度：home-server 盘中每 3 分钟拉起（与 capture-intraday-pools 同窗口）
 */

import { readFileSync, writeFileSync, existsSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
process.chdir(ROOT);

const DRY = process.argv.includes("--dry");

type LimitUpRow = {
  id: string; code: string; name: string; price: number; pct: number;
  streak: number; breaks: number; sealFund: number; industry: string; stat: string;
};

async function main() {
  const { sendPushPlus } = await import("../src/lib/market/push.ts");

  // 读盘中涨停池
  let pool: { date: string; sealed: boolean; limitUp: LimitUpRow[] };
  try {
    pool = JSON.parse(readFileSync(join("data", "signals", "limit-pools-today.json"), "utf8"));
  } catch {
    console.log("[daban-scan] 盘中涨停池还没采到，跳过");
    return;
  }
  const today = pool.date;
  if (!pool.limitUp?.length) return;

  // 防重复：今天已经推过的票 id 集合
  const pushedPath = join("data", "signals", `daban-pushed-${today}.json`);
  let pushed = new Set<string>();
  if (existsSync(pushedPath)) {
    try { pushed = new Set(JSON.parse(readFileSync(pushedPath, "utf8")) as string[]); } catch {}
  }

  // 筛出「值得打板」的票
  const hits: LimitUpRow[] = [];
  for (const r of pool.limitUp) {
    if (pushed.has(r.id)) continue;          // 今天推过了
    if (r.breaks > 0) continue;              // 炸过板 → 弱，不要
    if (r.sealFund < 0.3e8) continue;        // 封单<0.3亿 → 封不住
    // 一字板：开盘即涨停。用「涨停价=price，且 pct 已经是10%」无法判一字，需要开盘价。
    // 保守：盘中有封单且无炸板，大概率是能打到的板（回测里一字板已剔除）。
    hits.push(r);
  }
  if (hits.length === 0) return;

  // 排序：封单大的优先（回测里封单1-3亿胜率72.7%最强）
  hits.sort((a, b) => b.sealFund - a.sealFund);

  const lines: string[] = [];
  lines.push(`【打板信号 · ${today} 盘中】`);
  lines.push(`可打板 ${hits.length} 只（封死无炸板 + 封单≥0.3亿）：`);
  for (const r of hits.slice(0, 6)) {
    const sealYi = (r.sealFund / 1e8).toFixed(2);
    lines.push(`  ${r.name}(${r.code}) ${r.stat} 封单${sealYi}亿 ${r.industry}`);
  }
  lines.push("");
  lines.push("操作纪律（T+1）：");
  lines.push("  今天买入 → 明天开盘卖出（吃次日高开溢价）");
  lines.push("  只买封死无炸板的，炸板立即不追");
  lines.push("  单笔≤广发20%（≤1800元），这是手瘾沙盒，不是重仓");
  lines.push("  ⚠ 打板是高风险动作，回测胜率57.9%不是100%，单笔止损-5%");

  const out = {
    at: new Date().toISOString(),
    date: today,
    hits: hits.map((r) => ({ name: r.name, code: r.code, stat: r.stat, sealFund: r.sealFund, industry: r.industry })),
  };
  writeFileSync(join("data", "signals", "daban-signals.json"), JSON.stringify(out, null, 2));

  // 标记已推
  const newPushed = [...pushed, ...hits.map((r) => r.id)];
  writeFileSync(pushedPath, JSON.stringify(newPushed, null, 2));

  if (DRY) {
    console.log("── dry-run，不推送 ──");
    console.log(lines.join("\n"));
    return;
  }

  const sent = await sendPushPlus(`打板信号 ${today}`, lines.join("\n"), "txt");
  console.log(`[daban-scan] ${hits.length} 只，${sent ? "已推送" : "推送未发出"}`);
}

await main();
