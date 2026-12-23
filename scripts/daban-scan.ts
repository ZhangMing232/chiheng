/**
 * 盘中打板扫描器 v2（2026-11-19）——修「推一堆」和「涨停后才推」两个问题。
 *
 * 用户反馈：① 推 16 只 = 没推，要只给唯一答案；② 要「涨停前」就提醒，别封板了才说。
 *
 * v2 改两件事：
 *   1. 只推「最强的那 1 只」（封单最大），一次扫描最多 1 条推送。
 *   2. 提前到「冲板阶段」：用 universe 实时涨幅，涨幅≥7%（接近涨停、正在冲板）
 *      就提醒，而不是等涨停池里封死才推。
 *
 * 数据源（双源，都实时）：
 *   - universe-cache.json：实时涨幅 chg（3分钟TTL，盘中持续刷新）→ 抓「正在冲板」
 *   - limit-pools-today.json：涨停池（封死/炸板/封单）→ 确认「封死无炸板+封单够大」
 *
 * 回测依据（scripts/daban.ts，958笔，t=11.5）：
 *   涨停日买入→次日开盘卖 +1.52%/笔 胜率57.9%；封死无炸板 +2.07% 胜率62.8%。
 *
 * 用法：node --experimental-strip-types --import ./scripts/alias.mjs scripts/daban-scan.ts [--dry]
 */

import { readFileSync, writeFileSync, existsSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
process.chdir(ROOT);

const DRY = process.argv.includes("--dry");

type Quote = {
  id: string; code?: string; name?: string; price: number; chg: number | null;
  volRatio?: number | null; cap?: number; amount?: number; st?: boolean; board?: string;
};
type LimitUpRow = {
  id: string; code: string; name: string; price: number; pct: number;
  streak: number; breaks: number; sealFund: number; industry: string; stat: string;
};

/** 冲板阈值：涨幅≥7% 视为「接近涨停、正在冲板」，提前提醒。 */
const RUSH_PCT = 7;

async function main() {
  const { readPushToken, sendPushPlus } = await import("../src/lib/market/push.ts");
  const { notePushSend, notePushSkip } = await import("../src/lib/market/push-delivery.ts");
  const today = new Date(Date.now() + 8 * 3_600_000).toISOString().slice(0, 10);

  // 一天只推一条：推过就当天不再推（用户要的是「一个答案」，不是全天轰炸）。
  const sentFlag = join("data", "signals", `daban-sent-${today}.flag`);
  if (existsSync(sentFlag)) {
    console.log("[daban-scan] 今天已推过打板信号，跳过（一天一条）");
    await notePushSkip({ task: "market-scan", planDate: today, reason: "打板扫描：今日已推送，去重跳过" });
    return;
  }

  // 源1：涨停池（封死无炸板 + 封单≥0.3亿）→ 已经封板的，最可靠
  let sealed: LimitUpRow[] = [];
  try {
    const pool = JSON.parse(readFileSync(join("data", "signals", "limit-pools-today.json"), "utf8")) as {
      limitUp: LimitUpRow[];
    };
    sealed = (pool.limitUp ?? []).filter((r) => r.breaks === 0 && r.sealFund >= 0.3e8);
  } catch {
    /* 涨停池缓存读不到：sealed 留空，只走冲板腿 */
  }

  // 源2：universe 实时涨幅≥7% 且 未封板（还没在涨停池里）→ 冲板中，提前提醒
  let rushing: Quote[] = [];
  try {
    const uni = JSON.parse(readFileSync(join("data", "universe-cache.json"), "utf8")) as {
      payload?: { quotes?: Quote[] };
    };
    const sealedIds = new Set(sealed.map((r) => r.id));
    rushing = (uni.payload?.quotes ?? [])
      .filter((q) => !q.st && q.chg != null && q.chg >= RUSH_PCT && q.chg < 9.5 && !sealedIds.has(q.id))
      .sort((a, b) => (b.volRatio ?? 0) - (a.volRatio ?? 0));
  } catch {
    /* 行情快照读不到：rushing 留空，无候选可推 */
  }

  // 合并候选：封板的优先（确定性最高），冲板中的次之（提前提醒）
  // 但最终只推 1 只：封板里封单最大的优先；没有封板才推冲板中最强的。
  let pick: LimitUpRow | Quote | null = null;
  let pickKind: "封板" | "冲板" = "冲板";

  if (sealed.length) {
    sealed.sort((a, b) => b.sealFund - a.sealFund);
    pick = sealed[0];
    pickKind = "封板";
  }
  if (!pick && rushing.length) {
    pick = rushing[0];
    pickKind = "冲板";
  }
  if (!pick) {
    await notePushSkip({ task: "market-scan", planDate: today, reason: "打板扫描：没有符合条件的封板/冲板候选" });
    return;
  }

  const isSealed = pickKind === "封板";
  const name = pick.name ?? "?";
  const code = isSealed ? (pick as LimitUpRow).code : (pick as Quote).id?.slice(2) ?? "";
  const price = pick.price;
  const sealYi = isSealed ? ((pick as LimitUpRow).sealFund / 1e8).toFixed(2) : null;
  const chg = isSealed ? (pick as LimitUpRow).pct : (pick as Quote).chg;
  const stat = isSealed ? (pick as LimitUpRow).stat : `冲板中 +${chg?.toFixed(1)}%`;
  const industry = isSealed ? (pick as LimitUpRow).industry : "";

  const lines: string[] = [];
  lines.push(`【打板观察 · ${today} ${new Date().toLocaleTimeString("zh-CN", { hour12: false })}】`);
  lines.push(`${name}（${code}）`);
  lines.push(`  状态：${stat}${sealYi ? ` · 封单 ${sealYi} 亿` : ""}`);
  lines.push(`  ${pickKind === "封板" ? "涨停价" : "现价"}：${price}${industry ? ` · 行业：${industry}` : ""}`);
  lines.push("  这是一条盘面观察，不构成买入、卖出、止损或仓位建议。");
  lines.push("");
  lines.push(pickKind === "封板" ? "已封板：封单与炸板状态仅作事实记录。" : "正在冲板（未封死）：涨幅状态可能快速变化。 ");
  lines.push("本时段仅记录这一条观察对象，不代表执行许可。");

  writeFileSync(join("data", "signals", "daban-signals.json"), JSON.stringify({
    at: new Date().toISOString(),
    date: today,
    kind: pickKind,
    pick: { name, code, price, stat, sealFund: isSealed ? (pick as LimitUpRow).sealFund : null, industry },
  }, null, 2));

  if (DRY) {
    console.log("── dry-run，不推送，不写去重状态 ──");
    console.log(lines.join("\n"));
    return;
  }

  const pushStartedAt = new Date().toISOString();
  const hasToken = Boolean(await readPushToken());
  const sent = hasToken ? await sendPushPlus(`打板观察 ${name}`, lines.join("\n"), "txt") : false;
  await notePushSend({
    task: "market-scan",
    planDate: today,
    startedAt: pushStartedAt,
    sent,
    hasToken,
    category: "打板观察",
  });
  // 推送成功才写当天标记——一天就这一条，绝不轰炸
  if (sent) writeFileSync(sentFlag, new Date().toISOString());
  console.log(`[daban-scan] 推唯一 ${name}(${pickKind})，${sent ? "已推送" : "推送未发出"}`);
}

await main();
