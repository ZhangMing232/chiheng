/**
 * Freeze one day's follow plan under the execution calendar date.
 *
 * This is an IO edge only: it does not read the account book or choose signals.
 * Callers build the plan, then use `freezeFollowPlanOnce` so every reader sees
 * the same immutable daily snapshot.
 */
import type { FollowPlan } from "./follow-plan.ts";
import {
  buildFollowPlan,
  countOpenSince,
  isFollowAccountTrade,
  reviewedDateIssue,
  toFollowSignals,
  type FollowPlanSignal,
  type ReviewedSignal,
} from "./follow-plan.ts";
import { validateBuySignals } from "./a-share-rules.ts";
import type { CapitalBudget } from "./capital-budget.ts";
import type { ClosedStat } from "./follow-advice.ts";

export type FollowPlanSnapshot = {
  schemaVersion: 1;
  status: "frozen" | "unavailable";
  /** Shanghai execution day; this is the snapshot's idempotency key. */
  executionDate: string;
  /** Signal/review day. Usually `plan.date`, which can differ from executionDate. */
  signalDate: string | null;
  /** Day on which the candidate list was selected, when the review envelope records it. */
  selectionDate: string | null;
  frozenAt: string;
  frozenBy: string;
  why: string | null;
  /** Only budget-mode plans can be shown as account executable. */
  executable: boolean;
  plan: FollowPlan | null;
  source: {
    reviewedDate: string | null;
    reviewedSignalCount: number | null;
    budgetConfigured: boolean;
  };
  lateFreeze: boolean;
};

export type SnapshotReadResult =
  | { ok: true; snapshot: FollowPlanSnapshot }
  | { ok: false; kind: "missing" }
  | { ok: false; kind: "corrupt"; error: string }
  | { ok: false; kind: "io"; error: string };

export type FreezeSnapshotResult =
  | { created: true; snapshot: FollowPlanSnapshot }
  | { created: false; existing: SnapshotReadResult };

/**
 * 盘中（09:26 后审核文件可能暂时缺失）不允许把 unavailable 冻结成当天唯一快照；
 * 只有收盘补冻或显式允许时才落 unavailable。
 */
export function shouldFreezeFollowPlan(
  snapshot: Pick<FollowPlanSnapshot, "status">,
  allowUnavailable: boolean,
): boolean {
  return snapshot.status === "frozen" || allowUnavailable;
}

export type CreateSnapshotInput = {
  executionDate: string;
  selectionDate?: string | null;
  frozenAt: string;
  frozenBy: string;
  plan: FollowPlan | null;
  why: string | null;
  source: FollowPlanSnapshot["source"];
};

/** Construct a consistent snapshot and derive its status/executable fields. */
export function createFollowPlanSnapshot(input: CreateSnapshotInput): FollowPlanSnapshot {
  const { executionDate, frozenAt, frozenBy, plan, why, source } = input;
  if (!isCalendarDate(executionDate)) throw new Error("executionDate must be a real YYYY-MM-DD date");
  if (input.selectionDate != null && !isCalendarDate(input.selectionDate)) throw new Error("selectionDate must be a real YYYY-MM-DD date or null");
  const frozenAtMs = Date.parse(frozenAt);
  if (!Number.isFinite(frozenAtMs)) throw new Error("frozenAt must be a valid ISO timestamp");
  if (!frozenBy.trim()) throw new Error("frozenBy is required");
  if (plan && why != null) throw new Error("a frozen plan cannot have an unavailable reason");
  if (!plan && !(typeof why === "string" && why.trim())) {
    throw new Error("an unavailable snapshot requires a reason");
  }
  if (source.reviewedSignalCount != null && (!Number.isInteger(source.reviewedSignalCount) || source.reviewedSignalCount < 0)) {
    throw new Error("reviewedSignalCount must be a non-negative integer or null");
  }
  if (source.reviewedDate != null && !isCalendarDate(source.reviewedDate)) {
    throw new Error("reviewedDate must be a real YYYY-MM-DD date or null");
  }
  const shanghaiDate = shanghaiDateOf(frozenAtMs);
  if (shanghaiDate !== executionDate) {
    throw new Error(`frozenAt Shanghai date ${shanghaiDate} does not match executionDate ${executionDate}`);
  }

  const status = plan ? "frozen" : "unavailable";
  return {
    schemaVersion: 1,
    status,
    executionDate,
    signalDate: plan?.date ?? source.reviewedDate,
    selectionDate: input.selectionDate ?? null,
    frozenAt: new Date(frozenAtMs).toISOString(),
    frozenBy: frozenBy.trim(),
    why: plan ? null : why,
    executable: status === "frozen" && plan?.mode === "budget",
    plan,
    source: { ...source },
    lateFreeze: frozenAtMs > Date.parse(`${executionDate}T09:30:00+08:00`),
  };
}

export type FollowPlanBookTrade = {
  code?: string;
  id?: string;
  exit?: number | null;
  strategyId?: string | null;
  variant?: string | null;
};

export type FollowPlanBookDay = {
  date: string;
  trades: readonly FollowPlanBookTrade[];
};

export type ReviewedFollowPlanEnvelope = {
  date?: unknown;
  selectionDate?: unknown;
  signals?: unknown;
};

export type BuildCanonicalFollowPlanInput = {
  executionDate: string;
  frozenAt: string;
  frozenBy: string;
  reviewed: ReviewedFollowPlanEnvelope | null;
  budget: CapitalBudget | null;
  bookDays: readonly FollowPlanBookDay[];
  heldCodes?: ReadonlySet<string>;
  stats?: Record<string, ClosedStat>;
};

/**
 * Single plan builder for `/today` and pushes. It applies the same A-share
 * order validation and already-held filter before sizing a plan.
 */
export function buildCanonicalFollowPlanSnapshot(input: BuildCanonicalFollowPlanInput): FollowPlanSnapshot {
  const { executionDate, frozenAt, frozenBy, reviewed, budget, bookDays } = input;
  if (!isCalendarDate(executionDate)) throw new Error("executionDate must be a real YYYY-MM-DD date");

  const reviewedDate = reviewed && isCalendarDate(reviewed.date) ? reviewed.date : null;
  const selectionDate = reviewed && isCalendarDate(reviewed.selectionDate) ? reviewed.selectionDate : null;
  const signalCount = reviewed && Array.isArray(reviewed.signals) ? reviewed.signals.length : null;
  const source = { reviewedDate, reviewedSignalCount: signalCount, budgetConfigured: budget != null };
  const unavailable = (why: string) => createFollowPlanSnapshot({
    executionDate,
    selectionDate,
    frozenAt,
    frozenBy,
    plan: null,
    why,
    source,
  });

  if (!reviewed) return unavailable("竞价审核名单尚未生成，方案待补数据。");
  const dateIssue = reviewedDateIssue(reviewed.date, executionDate);
  if (dateIssue) return unavailable(dateIssue);
  if (reviewed.selectionDate != null && selectionDate == null) {
    return unavailable("候选选股日期格式无效，无法确认计划对应的选股日。");
  }
  if (!Array.isArray(reviewed.signals)) return unavailable("竞价审核名单缺少有效信号列表，方案待补数据。");
  if (!reviewed.signals.every(isReviewedSignal)) return unavailable("竞价审核名单包含格式无效的信号，方案待补数据。");

  const now = new Date(frozenAt);
  if (!Number.isFinite(now.getTime())) return unavailable("方案冻结时间无效，方案待补数据。");
  const rawSignals = reviewed.signals as (ReviewedSignal & { id: string })[];
  const candidates = rawSignals
    .map((signal) => ({ ...signal, leg: resolvedLeg(signal) }))
    .filter((signal) => signal.verdict === "ok" && signal.leg === "long")
    .filter((signal) => signal.auctionPrice != null && signal.auctionPrice > 0)
    .map((signal) => ({ ...signal, id: signal.id, price: signal.auctionPrice! }));
  const { valid } = validateBuySignals(
    candidates,
    now,
    (signal) => signal.buyPrice != null && signal.buyPrice > 0 ? signal.buyPrice : null,
    { skipTimeCheck: true },
  );

  const held = input.heldCodes
    ? new Set([...input.heldCodes].map(normalizeStockCode))
    : deriveHeldCodes(bookDays, budget?.startedAt ?? null);
  const followable = valid.filter((signal) => !held.has(normalizeStockCode(signal.code)));
  const signals: FollowPlanSignal[] = toFollowSignals(followable, input.stats);
  const openPositions = countOpenSince(bookDays, budget?.startedAt ?? null);
  const plan = buildFollowPlan({ date: reviewedDate!, budget, openPositions, signals });
  return createFollowPlanSnapshot({
    executionDate,
    selectionDate,
    frozenAt,
    frozenBy,
    plan,
    why: null,
    source,
  });
}

function isReviewedSignal(value: unknown): value is ReviewedSignal & { id: string } {
  if (!isRecord(value)) return false;
  if (
    !nonEmptyString(value.id) ||
    !nonEmptyString(value.code) ||
    !nonEmptyString(value.name) ||
    !nonEmptyString(value.strategy) ||
    typeof value.verdict !== "string"
  ) return false;
  if (value.leg != null && value.leg !== "long" && value.leg !== "short") return false;
  for (const field of ["buyPrice", "auctionPrice", "stop", "target", "score"] as const) {
    const item = value[field];
    if (item != null && (typeof item !== "number" || !Number.isFinite(item))) return false;
  }
  if (value.holdDays != null && (!Number.isInteger(value.holdDays) || Number(value.holdDays) <= 0)) return false;
  return true;
}

function resolvedLeg(signal: ReviewedSignal): "long" | "short" {
  if (signal.leg === "short" || signal.leg === "long") return signal.leg;
  return (signal.strategy ?? "").startsWith("热点") ? "short" : "long";
}

function deriveHeldCodes(bookDays: readonly FollowPlanBookDay[], startedAt: string | null): Set<string> {
  const out = new Set<string>();
  for (const day of bookDays) {
    if (startedAt && day.date < startedAt) continue;
    for (const trade of day.trades) {
      if (trade.exit != null || !isFollowAccountTrade(trade)) continue;
      const code = normalizeStockCode(trade.code ?? trade.id ?? "");
      if (code) out.add(code);
    }
  }
  return out;
}

function normalizeStockCode(code: string): string {
  return code.replace(/^(sh|sz|bj)/i, "");
}

function nonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

/** Key snapshots by the Shanghai execution date, never by `plan.date`. */
export function followPlanSnapshotPath(executionDate: string, root = "data"): string {
  if (!isCalendarDate(executionDate)) throw new Error("executionDate must be a real YYYY-MM-DD date");
  return `${trimTrailingSlash(root)}/plans/follow-plan-${executionDate}.json`;
}

/** Read a valid snapshot or preserve the distinction between absent, corrupt, and unreadable. */
export async function readFollowPlanSnapshot(
  executionDate: string,
  options: { root?: string } = {},
): Promise<SnapshotReadResult> {
  const path = followPlanSnapshotPath(executionDate, options.root);
  const { readFile } = await import("node:fs/promises");
  let raw: string;
  try {
    raw = await readFile(path, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return { ok: false, kind: "missing" };
    return { ok: false, kind: "io", error: errorMessage(error) };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw) as unknown;
  } catch (error) {
    return { ok: false, kind: "corrupt", error: errorMessage(error) };
  }
  if (!isValidSnapshot(parsed, executionDate)) {
    return { ok: false, kind: "corrupt", error: "snapshot schema or executionDate is invalid" };
  }
  return { ok: true, snapshot: parsed };
}

/**
 * Atomically create a snapshot only when the execution-date key is absent.
 * A hard link publishes the fully written same-directory temp file without
 * replacing an existing key, including when two processes race to freeze it.
 */
export async function freezeFollowPlanOnce(
  snapshot: FollowPlanSnapshot,
  options: { root?: string } = {},
): Promise<FreezeSnapshotResult> {
  if (!isValidSnapshot(snapshot, snapshot.executionDate)) throw new Error("refusing to write an invalid follow-plan snapshot");
  const path = followPlanSnapshotPath(snapshot.executionDate, options.root);
  const { link, mkdir, open, rm } = await import("node:fs/promises");
  const dir = path.slice(0, path.lastIndexOf("/")) || ".";
  await mkdir(dir, { recursive: true });
  const staged = `${path}.${process.pid}.${Math.random().toString(36).slice(2, 10)}.tmp`;
  const handle = await open(staged, "wx");
  try {
    await handle.writeFile(JSON.stringify(snapshot, null, 2), "utf8");
    await handle.sync();
  } catch (error) {
    await handle.close().catch(() => undefined);
    await rm(staged, { force: true }).catch(() => undefined);
    throw error;
  }
  await handle.close();
  try {
    await link(staged, path);
    return { created: true, snapshot };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    return { created: false, existing: await readFollowPlanSnapshot(snapshot.executionDate, options) };
  } finally {
    await rm(staged, { force: true });
  }
}

function isValidSnapshot(value: unknown, executionDate: string): value is FollowPlanSnapshot {
  if (!isRecord(value)) return false;
  if (
    value.schemaVersion !== 1 ||
    (value.status !== "frozen" && value.status !== "unavailable") ||
    value.executionDate !== executionDate ||
    !isCalendarDate(value.executionDate) ||
    !(value.selectionDate === null || isCalendarDate(value.selectionDate)) ||
    (value.signalDate !== null && !isCalendarDate(value.signalDate)) ||
    typeof value.frozenAt !== "string" || !Number.isFinite(Date.parse(value.frozenAt)) ||
    typeof value.frozenBy !== "string" || !value.frozenBy.trim() ||
    typeof value.executable !== "boolean" ||
    typeof value.lateFreeze !== "boolean" ||
    !isRecord(value.source) ||
    !(value.source.reviewedDate === null || isCalendarDate(value.source.reviewedDate)) ||
    !(value.source.reviewedSignalCount === null || (
      typeof value.source.reviewedSignalCount === "number" &&
      Number.isInteger(value.source.reviewedSignalCount) &&
      value.source.reviewedSignalCount >= 0
    )) ||
    typeof value.source.budgetConfigured !== "boolean"
  ) return false;

  if (value.status === "unavailable") {
    return (
      value.plan === null &&
      !value.executable &&
      value.signalDate === value.source.reviewedDate &&
      typeof value.why === "string" && value.why.trim().length > 0
    );
  }
  if (value.why !== null || !isRecord(value.plan)) return false;
  const plan = value.plan;
  return (
    plan.date === value.signalDate &&
    isCalendarDate(plan.date) &&
    (plan.mode === "budget" || plan.mode === "sample-factory") &&
    Array.isArray(plan.orders) &&
    Number.isInteger(plan.executableCount) &&
    Number.isInteger(plan.blockedCount) &&
    value.executable === (plan.mode === "budget") &&
    value.signalDate === (value.source.reviewedDate ?? plan.date)
  );
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isCalendarDate(value: unknown): value is string {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const parsed = new Date(`${value}T00:00:00.000Z`);
  return Number.isFinite(parsed.getTime()) && parsed.toISOString().slice(0, 10) === value;
}

function shanghaiDateOf(timestamp: number): string {
  return new Intl.DateTimeFormat("sv-SE", {
    timeZone: "Asia/Shanghai",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(timestamp);
}

function trimTrailingSlash(value: string): string {
  return value.replace(/\/+$/, "") || ".";
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
