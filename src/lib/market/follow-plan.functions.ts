/**
 * 这个文件是干什么的：
 * 「今日跟单方案」的服务端函数：读账户预算 + 账本未结持仓 + 09:26 竞价审核名单，
 * 算出今天可执行的账户级跟单清单（股数/金额/最大亏损/触发条件/风控规则）。
 *
 * 口径：
 * - 预算来自 data/capital-budget.json（缺省 = 样本工厂模式，不限额，方案里会明说）。
 * - 未结持仓按「跟单口径」数：配了 startedAt 就只数该日及之后建仓的（见 countOpenSince）。
 * - 只取审核通过（verdict=ok）且属于中长线腿（leg≠short）的信号——短线腿已淘汰、只作观察。
 * - 跟单标记复用 follow-advice（只算已落袋战绩，<10 笔只标观察）。
 */

import { createServerFn } from "@tanstack/react-start";
import { readCapitalBudget } from "./capital-budget.ts";
import {
  buildFollowPlan,
  countOpenSince,
  toFollowSignals,
  type FollowPlan,
  type FollowPlanSignal,
  type ReviewedSignal,
} from "./follow-plan.ts";
import { computeClosedStats, type ClosedStat } from "./follow-advice.ts";
import type { EventDay } from "./trade-events.ts";

type BookTrade = {
  code?: string;
  name?: string;
  entry?: number;
  exit?: number | null;
  exitDate?: string | null;
  style?: string;
  variant?: string | null;
};

type BookDay = { date: string; trades: BookTrade[] };

export const getFollowPlan = createServerFn({ method: "GET" }).handler(
  async (): Promise<{ plan: FollowPlan | null; why: string | null }> => {
    const { requireUserId } = await import("@/lib/auth/verify.server");
    let userId: string;
    try {
      userId = await requireUserId();
    } catch {
      return { plan: null, why: "没登录或登录状态过期，读不到跟单账户" };
    }
    const { ensureUserBook, readUserBook } = await import("./book-file.ts");
    let days: BookDay[] = [];
    try {
      await ensureUserBook(userId);
      const book = await readUserBook<BookDay>(userId);
      days = book.days ?? [];
    } catch (error) {
      return {
        plan: null,
        why: `账本读不到：${error instanceof Error ? error.message : String(error)}`,
      };
    }

    const budget = await readCapitalBudget();
    const openPositions = countOpenSince(days, budget?.startedAt ?? null);

    // 跟单标记：只算已落袋战绩（与推送同一口径 follow-advice）
    let stats: Record<string, ClosedStat> = {};
    try {
      stats = computeClosedStats(
        days.map((day) => ({
          date: day.date,
          trades: day.trades.map((t) => ({
            id: t.code ?? "",
            name: t.name ?? "",
            entry: t.entry ?? 0,
            exit: t.exit ?? null,
            exitDate: t.exitDate ?? null,
            style: t.style,
            variant: t.variant ?? undefined,
          })),
        })) as EventDay[],
      );
    } catch {
      /* 战绩读不到就少一列跟单标记，不影响方案本身 */
    }

    // 读 09:26 竞价审核名单（一次读盘，日期与信号同源）
    let signals: FollowPlanSignal[] = [];
    let why: string | null = null;
    let date = "";
    try {
      const { readFile } = await import("node:fs/promises");
      const path = `${process.env.CHIHENG_DATA_DIR ?? `${process.cwd()}/data`}/signals/reviewed.json`;
      const raw = JSON.parse(await readFile(path, "utf8")) as { date?: string; signals?: ReviewedSignal[] };
      date = typeof raw.date === "string" ? raw.date : "";
      signals = toFollowSignals(Array.isArray(raw.signals) ? raw.signals : [], stats);
    } catch {
      why = "09:26 竞价审核名单还没生成（开盘后才有）";
    }
    if (!date) {
      const { shanghaiDate } = await import("./session.ts");
      date = shanghaiDate();
    }

    const plan = buildFollowPlan({ date, budget, openPositions, signals });
    return { plan, why };
  },
);
