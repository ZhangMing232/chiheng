/**
 * 跟单计划的记账接线层。
 *
 * 这里只负责把已有的纯函数接到 data/ 文件：
 * - 读取当天 reviewed.json、预算和主人账本快照；
 * - 09:26 后按 executionDate 冻结一次 canonical follow plan；
 * - 收盘按冻结计划与当天账本生成独立对账文件。
 *
 * 所有写入都是 best effort。调用方（record-journal）不能因为可选的跟单
 * 观测文件失败而中断正式账本。
 */
import { link, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { readCapitalBudget } from "../../src/lib/market/capital-budget.ts";
import { computeClosedStats } from "../../src/lib/market/follow-advice.ts";
import {
  buildCanonicalFollowPlanSnapshot,
  freezeFollowPlanOnce,
  readFollowPlanSnapshot,
  shouldFreezeFollowPlan,
  type ReviewedFollowPlanEnvelope,
} from "../../src/lib/market/follow-plan-snapshot.ts";
import { reconcileFollowPlan, type ReconcileBookDay } from "../../src/lib/market/follow-plan-reconcile.ts";

export type FollowPlanJournalBookDay = {
  date: string;
  trades: readonly {
    code?: string | null;
    id?: string | null;
    name?: string | null;
    entry?: number | null;
    exit?: number | null;
    exitDate?: string | null;
    exitReason?: string | null;
    exitKind?: string | null;
    style?: string | null;
    variant?: string | null;
    hold?: number | null;
    strategyId?: string | null;
    stop?: number | null;
    target?: number | null;
  }[];
};

export type FreezeFollowPlanJournalInput = {
  executionDate: string;
  frozenAt?: string;
  frozenBy?: string;
  dataRoot: string;
  bookDays: readonly FollowPlanJournalBookDay[];
  /** 盘中缺名单时等待审核恢复；收盘可显式允许落 unavailable。 */
  allowUnavailable?: boolean;
};

export type FreezeFollowPlanJournalResult =
  | { ok: true; created: boolean; reason: string | null }
  | { ok: false; error: string };

export type ReconcileFollowPlanJournalInput = {
  executionDate: string;
  reconciledAt?: string;
  dataRoot: string;
  bookDays: readonly FollowPlanJournalBookDay[] | null;
};

export type ReconcileFollowPlanJournalResult =
  | { ok: true; path: string; planStatus: string; written: boolean }
  | { ok: false; error: string };

export function followPlanReconcilePath(executionDate: string, dataRoot: string): string {
  return join(dataRoot, "plans", `follow-plan-reconcile-${executionDate}.json`);
}

/** Freeze the canonical plan once for an execution date. */
export async function freezeFollowPlanJournal(
  input: FreezeFollowPlanJournalInput,
): Promise<FreezeFollowPlanJournalResult> {
  try {
    const frozenAt = input.frozenAt ?? new Date().toISOString();
    const reviewed = await readReviewed(input.dataRoot);
    const budget = await readCapitalBudget(input.dataRoot);
    const eventDays = input.bookDays.map((day) => ({
      date: day.date,
      trades: day.trades.filter((trade) => !trade.strategyId && trade.variant !== "foresight").map((trade) => ({
        id: trade.code ?? trade.id ?? "",
        code: trade.code ?? undefined,
        name: trade.name ?? trade.code ?? trade.id ?? "",
        entry: trade.entry ?? 0,
        exit: trade.exit ?? null,
        exitDate: trade.exitDate ?? null,
        style: trade.style ?? undefined,
        variant: trade.variant ?? undefined,
      })),
    }));
    const canonicalBookDays = input.bookDays.map((day) => ({
      date: day.date,
      trades: day.trades.map((trade) => ({
        code: trade.code ?? undefined,
        id: trade.id ?? undefined,
        exit: trade.exit ?? null,
        strategyId: trade.strategyId ?? null,
        variant: trade.variant ?? null,
      })),
    }));
    const stats = computeClosedStats(eventDays);
    const snapshot = buildCanonicalFollowPlanSnapshot({
      executionDate: input.executionDate,
      frozenAt,
      frozenBy: input.frozenBy ?? "record-journal",
      reviewed,
      budget,
      bookDays: canonicalBookDays,
      stats,
    });
    if (!shouldFreezeFollowPlan(snapshot, input.allowUnavailable === true)) {
      return { ok: true, created: false, reason: "审核名单暂不可用，等待恢复后再冻结" };
    }
    const result = await freezeFollowPlanOnce(snapshot, { root: input.dataRoot });
    return {
      ok: true,
      created: result.created,
      reason: result.created ? null : result.existing.ok ? "已有冻结快照" : `已有快照${result.existing.kind}`,
    };
  } catch (error) {
    return { ok: false, error: errorMessage(error) };
  }
}

/** Reconcile the immutable plan against one execution day's ledger. */
export async function reconcileFollowPlanJournal(
  input: ReconcileFollowPlanJournalInput,
): Promise<ReconcileFollowPlanJournalResult> {
  try {
    const frozen = await readFollowPlanSnapshot(input.executionDate, { root: input.dataRoot });
    const now = input.reconciledAt ?? new Date().toISOString();
    const planStatus = frozen.ok ? frozen.snapshot.status : frozen.kind === "missing" ? "missing" : "invalid";
    const snapshot = frozen.ok ? frozen.snapshot : null;
    const result = reconcileFollowPlan({
      executionDate: input.executionDate,
      reviewedDate: snapshot?.source.reviewedDate ?? null,
      selectionDate: snapshot?.selectionDate ?? null,
      reconciledAt: now,
      planFrozenAt: snapshot?.frozenAt ?? null,
      planStatus,
      plan: snapshot?.plan ?? null,
      bookDays: input.bookDays as readonly ReconcileBookDay[] | null,
      missing: frozen.ok ? [] : [`跟单计划快照${frozen.kind === "missing" ? "不存在" : frozen.kind === "corrupt" ? "损坏" : "读不到"}`],
    });
    const path = followPlanReconcilePath(input.executionDate, input.dataRoot);
    // 按 executionDate 一日一份，先写完整临时文件再硬链接发布；
    // EEXIST 即当天已有对账，直接保留先到者，避免并发进程互相覆盖。
    const written = await createOnceJson(path, result);
    return { ok: true, path, planStatus, written };
  } catch (error) {
    return { ok: false, error: errorMessage(error) };
  }
}

async function readReviewed(dataRoot: string): Promise<ReviewedFollowPlanEnvelope | null> {
  try {
    const parsed = JSON.parse(await readFile(join(dataRoot, "signals", "reviewed.json"), "utf8")) as unknown;
    if (!isRecord(parsed)) return null;
    return parsed as ReviewedFollowPlanEnvelope;
  } catch {
    return null;
  }
}

async function createOnceJson(path: string, value: unknown): Promise<boolean> {
  const dir = path.slice(0, path.lastIndexOf("/")) || ".";
  await mkdir(dir, { recursive: true });
  const staged = `${path}.${process.pid}.${Math.random().toString(36).slice(2, 10)}.tmp`;
  try {
    await writeFile(staged, `${JSON.stringify(value, null, 2)}\n`, "utf8");
    try {
      await link(staged, path);
      return true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "EEXIST") return false;
      throw error;
    }
  } finally {
    await rm(staged, { force: true }).catch(() => undefined);
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
