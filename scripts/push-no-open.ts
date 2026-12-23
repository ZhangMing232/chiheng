/**
 * 盘中无新仓说明推送（任务书 003，2026-12-15）。
 *
 * 交易时段到 10:30（北京时间）仍无新仓时推一条微信，说清挂单状态：
 * 今日挂单几只、几只在等触价、几只被持仓挡、几只被闸拦，结论是"正常等待"不是"系统坏了"。
 * 每日一条，stamp data/no-open-push-${userId}.json 键=tradingDate，
 * 真发出才写、失败下轮重试。当天晚些真开仓了，赤轨开仓照常发（两条不冲突）。
 *
 * 用法：node --experimental-strip-types --import ./scripts/alias.mjs scripts/push-no-open.ts
 * 调度：home-server.mjs 每 60 秒拉起，脚本内部卡 10:30~11:30 窗口 + stamp 去重。
 */
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { shanghaiDate, shanghaiMinutes } from "@/lib/market/session";
import { readPushToken, sendPushPlus } from "@/lib/market/push";
import { notePushDelivery, notePushSend, notePushSkip } from "@/lib/market/push-delivery";
import { OWNER_ID, readUserBook } from "@/lib/market/book-file";
import {
  classifyOpenStatus,
  withFilled,
  formatNoOpenNotice,
  type ReviewedSignal,
  type GateBlockLite,
} from "../src/lib/market/open-status.ts";

const DATA_ROOT = process.env.CHIHENG_DATA_DIR ?? join(process.cwd(), "data");



type Stamp = { sent?: boolean; tradingDate?: string; at?: string; attempts?: number };
type NoOpenBookDay = {
  date: string;
  trades?: {
    code?: string;
    id?: string;
    exit?: number | null;
    strategyId?: string | null;
    variant?: string | null;
    entry?: number;
  }[];
};

function stampPath(userId: string): string {
  return join(DATA_ROOT, `no-open-push-${userId}.json`);
}

async function readStamp(userId: string): Promise<Stamp> {
  try {
    return JSON.parse(await readFile(stampPath(userId), "utf8")) as Stamp;
  } catch {
    return {};
  }
}

async function main(): Promise<void> {
  const userId = OWNER_ID;
  // owner 闸：与 pushNewOpens 一致，只给主人账本推。
  if (userId !== OWNER_ID) return;

  const now = shanghaiMinutes(); // 上海时间 0~1439 分钟
  // 只在 10:30~11:30 的窗口推（上午收盘后不再补，免得跟日终混）。
  const begin = 10 * 60 + 30;
  const end = 11 * 60 + 30;
  if (!FORCE && (now < begin || now >= end)) return;

  const day = shanghaiDate();
  const stamp = await readStamp(userId);
  // 调度器每分钟拉起；这里只记录真实走到发送决策的事实，stamp / 重试口径不变。
  if (!FORCE && stamp.sent && stamp.tradingDate === day) {
    await notePushSkip({ task: "market-scan", planDate: day, reason: "无新仓说明：今日已推送，去重跳过" });
  }
  // 2026-12-16 修：stamp 原来没有日期键——昨天 sent:true 会把今天整条挡掉，
  // 无新仓说明永远不会再推。按任务书 003「键=tradingDate」，同一天发过才跳过。
  if (!FORCE && stamp.sent && stamp.tradingDate === day) return;

  // 数据三路：reviewed.json（今日挂单）、账本未结持仓（已持仓挡）、gate-blocks（被闸）。
  let reviewed: { date?: string; signals?: ReviewedSignal[] };
  try {
    reviewed = JSON.parse(await readFile(join(DATA_ROOT, "signals", "reviewed.json"), "utf8"));
  } catch {
    console.log("[push-no-open] reviewed.json 读不到，跳过");
    await notePushDelivery({ task: "market-scan", planDate: day, result: "unknown", reason: "审核名单读不到，未走到发送" });
    return;
  }
  if (reviewed.date !== day) {
    console.log(`[push-no-open] reviewed.json 是 ${reviewed.date}，不是今天 ${day}，跳过`);
    await notePushSkip({ task: "market-scan", planDate: day, reason: "审核名单不是今天，去重跳过" });
    return;
  }
  const { countFollowTrades, countOpenSince, heldFollowCodes } = await import("../src/lib/market/follow-plan.ts");
  let book: { days?: NoOpenBookDay[] };
  try {
    book = await readUserBook<NoOpenBookDay>(userId);
  } catch (error) {
    // 不能把账本损坏或权限错误当成「0 笔成交/没有新仓」继续发结论。
    console.error(`[push-no-open] 账本读不到，跳过本次推送并留给调度器重试: ${error instanceof Error ? error.message : String(error)}`);
    await notePushDelivery({ task: "market-scan", planDate: day, result: "unknown", reason: "账本读不到，未走到发送" });
    process.exitCode = 1;
    return;
  }
  const held = heldFollowCodes(book.days ?? []);
  let gates: GateBlockLite[] = [];
  try {
    const rows = (await readFile(join(DATA_ROOT, "gate-blocks.jsonl"), "utf8")).split("\n").filter(Boolean);
    gates = rows.flatMap((line) => {
      try {
        return [JSON.parse(line) as GateBlockLite];
      } catch {
        return [];
      }
    });
  } catch {
    /* 没有 gate 日志 = 没被闸 */
  }

  const status = classifyOpenStatus(reviewed.signals ?? [], held, gates, day);

  // 触价成交数：只数当日正式跟单账户已结交易；缺账本时上面已 fail closed。
  const filled = countFollowTrades(book.days ?? [], day, "closed");
  // 2026-12-16 修：任务书 003 是「到 10:30 仍无新仓时」才推。今天已经有新仓的
  // 一律不推——原来只看 stamp/reviewed.date，24 笔新仓照样推「无新仓」。
  const todayOpened = countFollowTrades(book.days ?? [], day, "any");
  if (!FORCE && todayOpened > 0) {
    console.log(`[push-no-open] ${day} 已有 ${todayOpened} 笔新仓，不推无新仓说明`);
    await notePushSkip({ task: "market-scan", planDate: day, reason: "今天已有新仓，不推无新仓说明" });
    return;
  }

  const finalStatus = withFilled(status, filled);

  // 预算闸状态（任务书 009）：预算满时在无新仓说明里单列「今日有票不买」。
  // 未配预算文件 = 不限额 → formatBudgetNotice 返回 null，文案不变。
  let budgetLine: string | null = null;
  try {
    const { readCapitalBudget, budgetStatusOf, formatBudgetNotice } = await import("../src/lib/market/capital-budget.ts");
    const b = await readCapitalBudget();
    const openPositions = countOpenSince(
      (book.days ?? []).map((d) => ({ date: d.date, trades: d.trades ?? [] })),
      b?.startedAt ?? null,
    );
    budgetLine = formatBudgetNotice(budgetStatusOf(b, openPositions));
  } catch {
    /* 预算读不到不影响无新仓说明主体 */
  }

  const hhmm = `${String(Math.floor(now / 60)).padStart(2, "0")}:${String(now % 60).padStart(2, "0")}`;
  const msg = formatNoOpenNotice(finalStatus, hhmm, day, budgetLine);
  const pushStartedAt = new Date().toISOString();
  const hasToken = Boolean(await readPushToken());
  const sent = hasToken ? await sendPushPlus(msg.title, msg.body).catch((e) => {
    console.error("[push-no-open] 推送异常（不影响主流程）:", e);
    return false;
  }) : false;
  await notePushSend({
    task: "market-scan",
    planDate: day,
    startedAt: pushStartedAt,
    sent,
    hasToken,
    category: "无新仓说明",
  });

  // stamp 真发出才写；失败留空下一分钟重试。
  if (sent) {
    await writeFile(stampPath(userId), JSON.stringify({ sent: true, tradingDate: day, at: new Date().toISOString(), attempts: (stamp.attempts ?? 0) + 1 }, null, 2));
  } else {
    await writeFile(stampPath(userId), JSON.stringify({ sent: false, tradingDate: day, at: new Date().toISOString(), attempts: (stamp.attempts ?? 0) + 1 }, null, 2));
  }
  console.log(`[push-no-open] ${day} ${sent ? "已推送" : "推送失败，下轮重试"} · 挂单 ${finalStatus.orders} 等待 ${finalStatus.waiting} 持仓挡 ${finalStatus.heldBlocked} 被闸 ${finalStatus.gateBlocked}`);
}

await main();
