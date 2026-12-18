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
import type { FollowPlan } from "./follow-plan.ts";
import { computeClosedStats, type ClosedStat } from "./follow-advice.ts";
import type { EventDay } from "./trade-events.ts";

type BookTrade = {
  code?: string;
  id?: string;
  name?: string;
  entry?: number;
  exit?: number | null;
  exitDate?: string | null;
  style?: string;
  variant?: string | null;
  strategyId?: string | null;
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

    const executionDate = (await import("./session.ts")).shanghaiDate();
    const dataRoot = process.env.CHIHENG_DATA_DIR ?? `${process.cwd()}/data`;
    if (userId === (await import("./book-file.ts")).OWNER_ID) {
      const { readFollowPlanSnapshot } = await import("./follow-plan-snapshot.ts");
      const frozen = await readFollowPlanSnapshot(executionDate, { root: dataRoot });
      if (frozen.ok) {
        return frozen.snapshot.status === "frozen"
          ? { plan: frozen.snapshot.plan, why: null }
          : { plan: null, why: frozen.snapshot.why };
      }
      if (frozen.kind !== "missing") {
        return { plan: null, why: `今日跟单方案快照${frozen.kind === "corrupt" ? "损坏" : "读不到"}：${frozen.error}` };
      }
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

    // 读今日竞价审核名单；无冻结快照时仍按与推送相同的 canonical builder 现算。
    let raw: unknown;
    try {
      const { readFile } = await import("node:fs/promises");
      const path = `${dataRoot}/signals/reviewed.json`;
      raw = JSON.parse(await readFile(path, "utf8")) as unknown;
    } catch (error) {
      const detail = error instanceof Error && "code" in error && error.code === "ENOENT"
        ? "09:26 竞价审核名单还没生成（开盘后才有）"
        : `09:26 竞价审核名单读不到：${error instanceof Error ? error.message : String(error)}`;
      return { plan: null, why: detail };
    }
    if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
      return { plan: null, why: "09:26 竞价审核名单格式无效，拒绝生成跟单方案。" };
    }
    const { buildCanonicalFollowPlanSnapshot } = await import("./follow-plan-snapshot.ts");
    const preview = buildCanonicalFollowPlanSnapshot({
      executionDate,
      frozenAt: new Date().toISOString(),
      frozenBy: "getFollowPlan-preview",
      reviewed: raw as { date?: unknown; selectionDate?: unknown; signals?: unknown },
      budget,
      bookDays: days.map((day) => ({ date: day.date, trades: day.trades })),
      stats,
    });
    return { plan: preview.plan, why: preview.why };
  },
);
