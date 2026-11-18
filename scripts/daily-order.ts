/**
 * 这个文件是干什么的：
 * 每日执行单生成器（2026-11-19 起）。把「研究」变成「可执行、可回查、可对账」的
 * 明日下单指令，收盘后推微信给主人执行。
 *
 * 数据流：
 *   收盘 → theme-heat → 主线抄底扫描(15:10) → data/mainline-dip.json
 *   → 本脚本(15:10+，依赖候选) → data/daily-order.json + 微信推送
 *   → 次日开盘主人执行 → 回报成交价 → 更新 positions.json → 次日收盘跟踪 → 判决
 *
 * 两条硬约束（不能破）：
 *   1. T+1：主线抄底信号是「次日开盘买 → 再次日开盘卖」，天然隔一个交易日，合法。
 *   2. 无未来函数：只用收盘后已经落盘的候选（mainline-dip.json），买入在次日开盘。
 *
 * 三关硬校验（复用已测纯函数，不新造逻辑）：
 *   权限关 boardOf/tradableAccounts（688 票只有国泰能买）
 *   仓位关 sizeOf（单笔 ≤ 20%，买不下一手返回 0 = 跳过）
 *   纪律关 canSubmit + 弃买规则（一字跌停 / 低开 > -3% / 停牌）
 *
 * 用法：node --experimental-strip-types --import ./scripts/alias.mjs scripts/daily-order.ts
 * 参数：--dry       只生成 JSON + 打印，不推送（默认就推送）
 *       --date=YYYY-MM-DD  指定「明日」日期（默认今天+1 交易日）
 */

import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { buildSellLines, pickBuys, type Candidate, type Ledger } from "./lib/daily-order.ts";

// cwd 陷阱：一律按脚本位置锚定到项目根，别信调用方的 process.cwd()。
const ROOT = fileURLToPath(new URL("..", import.meta.url));
process.chdir(ROOT);

const DRY = process.argv.includes("--dry");
const dateArg = process.argv.find((a) => a.startsWith("--date="))?.slice(7) ?? null;

/** 买入信号试点账户。东莞 6.8 万在信号实盘转正前不动；国泰满仓不新增。 */
const BUY_ACCOUNT = "广发证券";

async function main() {
  const { boardOf, tradableAccounts } = await import("../src/lib/market/account-rules.ts");
  const { sizeOf, canSubmit } = await import("../src/lib/market/sizing.ts");
  const { sendPushPlus } = await import("../src/lib/market/push.ts");

  // ── 读账本（坏文件 = 不覆盖，宁可停也不制造假账）──────────────────────────
  let ledger: Ledger;
  try {
    ledger = JSON.parse(await readFile(join("data", "positions.json"), "utf8"));
  } catch (err) {
    console.error(`[daily-order] 读 positions.json 失败，停止生成买入段：${err instanceof Error ? err.message : String(err)}`);
    return;
  }

  // ── 读收盘候选（可空：无候选只推卖出段）──────────────────────────────────
  let candidates: Candidate[] = [];
  let backtest: { samples?: number; avgPct?: number; winRate?: number; afterCostPct?: number; t?: number } = {};
  let signalPassed = false;
  try {
    const md = JSON.parse(await readFile(join("data", "mainline-dip.json"), "utf8")) as {
      rows?: Candidate[];
      backtest?: typeof backtest;
      passed?: boolean;
      date?: string;
    };
    candidates = md.rows ?? [];
    backtest = md.backtest ?? {};
    // 判决闸门：信号必须通过判决（t≥2）才允许生成买单。passed 缺失时保守判否。
    signalPassed = md.passed === true && (backtest.t ?? 0) >= 2;
  } catch {
    candidates = [];
  }

  const buyAccount = ledger.accounts[BUY_ACCOUNT];
  const deps = { boardOf, tradableAccounts, sizeOf, canSubmit };

  // ── 卖出段（只读 toSell 标记，默认开盘全卖）───────────────────────────────
  const sellLines = buildSellLines(ledger);
  // ── 买入段（三关过滤，只出可执行单）；信号未通过判决时强制空单 ──────────────
  const { buys: buyLines, skipped } = buyAccount && signalPassed
    ? pickBuys(candidates, BUY_ACCOUNT, buyAccount, deps)
    : { buys: [], skipped: [] };

  // ── 生成明日日期（交易日近似：今天+1；实际执行前看盘时以券商交易日为准）────
  const tomorrow = dateArg ?? nextTradingDate(new Date());
  const now = new Date().toLocaleDateString("sv-SE");

  const lines: string[] = [];
  lines.push(`【明日执行单 · ${tomorrow}】`);
  lines.push("");
  if (sellLines.length) {
    lines.push("卖（开盘全卖，不等反弹）：");
    for (const s of sellLines) lines.push(`  ${s}`);
    lines.push("");
  } else {
    lines.push("卖：今日无待清仓止血票。");
    lines.push("");
  }
  if (buyLines.length) {
    lines.push(`买（主线抄底 · ${BUY_ACCOUNT}小额试信号 · 单笔≤20%）：`);
    lines.push(`  回测 ${backtest.samples ?? "?"}笔 均+${backtest.avgPct ?? "?"}% 胜率${backtest.winRate ?? "?"}% 扣成本+${backtest.afterCostPct ?? "?"}%`);
    for (const b of buyLines) lines.push(`  ${b}`);
    lines.push("  弃买条件：开盘一字跌停 / 低开>-3% / 停牌 → 放弃");
    lines.push("  卖出：再次日开盘全卖（信号天然持有1天，T+1 合法）");
  } else if (!signalPassed) {
    lines.push(`买：信号未通过判决（t=${backtest.t?.toFixed(2) ?? "?"}<2），不下注。`);
    lines.push("  当前熊市 + 短线次日买入基准胜率 42.8%，追进去大概率亏，空仓等信号转强。");
  } else {
    lines.push("买：今日无候选（或全部被三关过滤）。");
    if (skipped.length) {
      lines.push("  被过滤：");
      for (const s of skipped.slice(0, 6)) lines.push(`    ${s}`);
    }
  }
  lines.push("");
  lines.push("执行后回报成交价，我记账对账。");

  const out = {
    at: new Date().toISOString(),
    forDate: tomorrow,
    generatedOn: now,
    sells: sellLines,
    buys: buyLines,
    skipped,
    buyAccount: BUY_ACCOUNT,
  };
  await writeFile(join("data", "daily-order.json"), JSON.stringify(out, null, 2));
  console.log(`[daily-order] 生成执行单（${tomorrow}）：卖 ${sellLines.length} 条，买 ${buyLines.length} 条，过滤 ${skipped.length} 条`);

  if (DRY) {
    console.log("── dry-run，不推送 ──");
    console.log(lines.join("\n"));
    return;
  }

  const sent = await sendPushPlus(`明日执行单 ${tomorrow}`, lines.join("\n"), "txt");
  console.log(sent ? "[daily-order] 已推送" : "[daily-order] 推送未发出");
}

/** 下一个交易日（粗略：跳周末；法定节假日由券商日历覆盖，此处仅防周末误报）。 */
function nextTradingDate(from: Date): string {
  const d = new Date(from);
  d.setDate(d.getDate() + 1);
  while (d.getDay() === 0 || d.getDay() === 6) d.setDate(d.getDate() + 1);
  return d.toLocaleDateString("sv-SE");
}

await main();
