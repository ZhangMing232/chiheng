/**
 * 这个文件是干什么的：
 * D-RESUME 恢复实验的每日进度推送（2026-11-17 预登记，design/RESUME-DOWN-SHAPES）。
 * 每天收盘后统计两个解冻变体（rebound-hold12 / trend-stop8）的新样本数、
 * 持仓浮盈，微信推给主人——2 周判决期内不用主动查，进度自动上门。
 *
 * 为什么独立脚本：record-journal 已经 1500 行，再塞推送逻辑会更难维护；
 * scan-short-forms 的先例就是独立脚本 + 家用服务器定时拉起。
 *
 * 用法：node --experimental-strip-types --import ./scripts/alias.mjs scripts/resume-progress.ts
 * 频率：收盘后（家用服务器 15:40 档拉起，和事件流采集同窗口）。
 */

import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { shanghaiDate } from "@/lib/market/session";
import { formatVerdictProgress, loadChallengerRule, verdictProgressOf } from "../src/lib/market/challenger.ts";

const OWNER_ID = "dev-user";
const VARIANTS = ["rebound-hold12", "trend-stop8"] as const;
/** 解冻日（experiment-allowlist.json 的 at），样本从这里起算。 */
async function resumeSince(): Promise<string> {
  const allow = JSON.parse(await readFile("data/experiment-allowlist.json", "utf8")) as { at?: string };
  return allow.at ?? "2026-11-17";
}

async function main() {
  const since = await resumeSince();
  const rule = await loadChallengerRule();
  // 变体是独立策略：这里只从 challengers.json 取 style 用来定位判决桶，
  // 不把 style 当归属，也不因母策略已淘汰就跳过自己的进度。
  const styleByVariant = new Map<string, string>();
  try {
    const cfg = JSON.parse(await readFile(join(process.cwd(), "data", "challengers.json"), "utf8")) as {
      list?: { id?: string; style?: string }[];
    };
    for (const c of cfg.list ?? []) {
      if (typeof c.id === "string" && typeof c.style === "string") styleByVariant.set(c.id, c.style);
    }
  } catch { /* 没有配置就不猜归属，进度段留空 */ }
  const book = JSON.parse(await readFile(join(process.cwd(), "data", "books", `${OWNER_ID}.json`), "utf8")) as {
    days: { date: string; trades: { id: string; name: string; entry: number; exit?: number | null; exitDate?: string | null; variant?: string }[] }[];
  };
  const universeCache = JSON.parse(await readFile(join(process.cwd(), "data", "universe-cache.json"), "utf8")) as {
    payload: { quotes: { id: string; name: string; price: number; chg: number | null }[] };
  };
  const priceById = new Map(universeCache.payload.quotes.map((q) => [q.id, q]));

  const today = shanghaiDate();
  const lines: string[] = [];

  // ── 第1段：持仓（按策略分组，每笔含买入日/买入价/目标价/现价/浮盈亏）────
  type OpenT = { name: string; buyDay: string; entry: number; stop: number | null; target: number | null; price: number | null; hold: number | null };
  const byStrategy = new Map<string, OpenT[]>();
  for (const d of book.days) {
    for (const t of d.trades) {
      if (t.exit != null) continue;
      // 只推在跑的变体策略（有 variant 且属于 VARIANTS）；不碰纸面/前瞻腿
      const v = t.variant;
      if (!v || !(VARIANTS as readonly string[]).includes(v)) continue;
      if (!byStrategy.has(v)) byStrategy.set(v, []);
      byStrategy.get(v)!.push({
        name: t.name,
        buyDay: d.date,
        entry: t.entry,
        stop: (t as any).stop ?? null,
        target: (t as any).target ?? null,
        price: priceById.get(t.id)?.price ?? null,
        hold: (t as any).hold ?? null,
      });
    }
  }
  lines.push(`📅 ${today}`);
  let totalOpen = 0;
  for (const [v, list] of byStrategy) {
    totalOpen += list.length;
    lines.push(`【${v}】${list.length}笔`);
    for (const t of list) {
      const pnl = t.price ? (t.price - t.entry) / t.entry * 100 : null;
      const pnlStr = pnl == null ? "现价?" : `${pnl >= 0 ? "+" : ""}${pnl.toFixed(1)}%`;
      lines.push(`  ${t.name} ${t.buyDay}买${t.entry}→目标${t.target ?? "?"}/止${t.stop ?? "?"} 现${t.price ?? "?"} ${pnlStr}`);
    }
  }
  if (totalOpen === 0) lines.push("【持仓】空仓");

  // ── 第1.5段：判决进度（2026-12-20，预登记允许的“加监控/改文案”）────
  // 数字口径与 record-journal 的正式判决完全同源：bucketReturns(since) + 统一基准桶。
  // 这里只展示 x/N 与预览 t，不改判决规则、不触发 promote/reject。
  for (const v of VARIANTS) {
    const style = styleByVariant.get(v);
    if (!style) continue;
    lines.push(formatVerdictProgress(verdictProgressOf({
      days: book.days as never,
      since,
      style,
      variant: v,
      minTrades: rule.minTrades,
    })));
  }

  // ── 第2段：今日候选（题材升温 + 低位企稳优先，其余折叠）──────────
  const candidates: string[] = [];
  // 2a. 题材热度榜（用户实盘方法的核心维度）
  try {
    const th = JSON.parse(await readFile(join(process.cwd(), "data", "theme-heat.json"), "utf8")) as {
      date?: string;
      hot?: { name: string; limitUp: number; avg: number; leader?: { name: string; chg: number } }[];
    };
    if (th.hot?.length) {
      const top = [...th.hot]
        .filter((h) => !/涨停|跌停|昨日|连板|融资融券|深股通|沪股通|百元|高市净|高市盈|低市盈|大盘|小盘|风格|亏损|ST|次新|高换手|热股|标普|富时|MSCI/i.test(h.name))
        .sort((a, b) => b.limitUp - a.limitUp || b.avg - a.avg)
        .slice(0, 3);
      if (top.length) {
        lines.push("──────────────────");
        lines.push(`🔥 题材升温（${th.date ?? today}）：`);
        for (const h of top) lines.push(`  ${h.name} 涨停${h.limitUp}家 均${h.avg >= 0 ? "+" : ""}${h.avg.toFixed(1)}%${h.leader ? ` 龙头${h.leader.name}` : ""}`);
      }
    }
  } catch { /* 没有题材数据不阻断 */ }

  // 2b. 今日研究名单（按账本战绩排序，取前两个形状各3只）
  try {
    const cand = JSON.parse(await readFile(join(process.cwd(), "data", "daily-candidates.json"), "utf8")) as {
      picks?: Record<string, { 策略?: string; 历史战绩?: { n: number; win: number; avg: number } | null; 候选?: { name: string; 挂单?: number }[] }>;
    };
    const shapes = Object.entries(cand.picks ?? {})
      .filter(([_, info]) => (info.候选 ?? []).length > 0)
      .sort((a, b) => (b[1].历史战绩?.n ?? 0) - (a[1].历史战绩?.n ?? 0))
      .slice(0, 2);
    if (shapes.length) {
      lines.push("──────────────────");
      lines.push("📋 今日候选（研究名单，非建议）：");
      for (const [shape, info] of shapes) {
        const p = info.历史战绩;
        const label = info.策略 ?? shape;
        const names = (info.候选 ?? []).slice(0, 3).map((c) => `${c.name}(${c.挂单 ?? "?"})`).join("、");
        lines.push(`  ${label}${p ? ` 战绩${p.n}笔/胜${p.win}%` : ""}：${names}`);
      }
    }
  } catch { /* 名单缺失不阻断 */ }

  // ── 第3段：一句话状态（大盘 + 链路异常才说）────────────────────
  try {
    const idxCloses = JSON.parse(await readFile(join(process.cwd(), "data", "index-closes.json"), "utf8")) as { date: string; close: number }[];
    const { todayRegime } = await import("../src/lib/market/regime-thermometer.ts");
    const t = todayRegime(idxCloses);
    if (t) {
      lines.push("──────────────────");
      lines.push(`🌡 ${t.date} ${t.regime}（沪深300 ${t.close}）`);
      await writeFile(join(process.cwd(), "data", "index-closes.json"), JSON.stringify(idxCloses));
    }
  } catch { /* 温度计失败不阻断 */ }
  // 链路健康：只有在"该买没买且没日志"时才提醒，正常不占篇幅
  try {
    const log = await readFile(join(process.cwd(), "data", "serve.log"), "utf8").catch(() => "");
    const todayLines = log.split("\n").filter((l) => l.startsWith(today));
    const problems: string[] = [];
    for (const v of VARIANTS) {
      const bought = todayLines.some((l) => l.includes(`bought-challenge ${OWNER_ID} ${today}`) && l.includes(v));
      const skipped = todayLines.some((l) => l.includes(`challenger-skip ${OWNER_ID} ${today} ${v}`));
      if (!bought && !skipped && new Date().getHours() >= 15) problems.push(v);
    }
    if (problems.length) lines.push(`⚠ ${problems.join("、")} 今日无建仓/跳过日志，查名单`);
  } catch { /* 健康段失败不阻断 */ }

  const title = `赤轨日报 ${today}${totalOpen ? ` · 持仓${totalOpen}` : " · 空仓"}`;
  if (process.env.DRY_RUN === "1") {
    console.log(`【预览】${title}\n${lines.join("\n")}`);
    return;
  }
  const { readPushToken, sendPushPlus } = await import("@/lib/market/push");
  const { notePushSend } = await import("@/lib/market/push-delivery");
  const pushStartedAt = new Date().toISOString();
  const hasToken = Boolean(await readPushToken());
  const sent = hasToken ? await sendPushPlus(title, lines.join("\n"), "txt") : false;
  await notePushSend({
    task: "system-alert",
    planDate: today,
    startedAt: pushStartedAt,
    sent,
    hasToken,
    category: "D-RESUME 进度推送",
  });
  console.log(sent ? `[resume-progress] 已推送` : "[resume-progress] 推送未发出");
}

await main();
