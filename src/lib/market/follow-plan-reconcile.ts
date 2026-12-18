/**
 * Pure reconciliation between one frozen follow plan and one execution day's
 * user ledger. The ledger does not store shares or amounts, so this module
 * keeps those differences unknown instead of deriving them from defaults.
 */
import type { FollowPlan, FollowPlanOrder } from "./follow-plan.ts";

export type FollowPlanSnapshotStatus = "frozen" | "unavailable" | "missing" | "invalid";

export type ReconcileBookTrade = {
  id: string;
  code?: string | null;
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
};

export type ReconcileBookDay = {
  date: string;
  trades: readonly ReconcileBookTrade[];
};

export type FollowPlanReconcileRowStatus =
  | "matched"
  | "matchedWithDeviation"
  | "planOnly"
  | "bookOnly"
  | "blocked"
  | "blockedButBought"
  | "nonExecutablePlan"
  | "nonExecutableButBought"
  | "ambiguousPlan";

export type FollowPlanReconcileRow = {
  code: string;
  name: string;
  strategy: string | null;
  leg: "long" | "short" | null;
  tag: string | null;
  plan: {
    allowed: boolean;
    blockReason: string | null;
    entry: number;
    orderPrice: number | null;
    stop: number | null;
    target: number | null;
    holdDays: number | null;
    shares: number;
    amount: number;
    maxLoss: number | null;
    targetProfit: number | null;
    trigger: string | null;
  } | null;
  actual: {
    tradeId: string;
    entry: number | null;
    exit: number | null;
    exitDate: string | null;
    exitReason: string | null;
    exitKind: string | null;
    style: string | null;
    variant: string | null;
    hold: number | null;
  } | null;
  status: FollowPlanReconcileRowStatus;
  entryDiff: number | null;
  entryDiffPct: number | null;
  /** The journal has no execution share count or amount, so these remain unknown. */
  sharesDiff: null;
  amountDiff: null;
  maxLossDiff: null;
  exitVsPlan: string | null;
  notes: string[];
};

export type FollowPlanReconcileSummary = {
  plannedTotal: number | null;
  plannedAllowed: number | null;
  plannedBlocked: number | null;
  matched: number | null;
  planOnly: number | null;
  bookOnly: number | null;
  blockedButBought: number | null;
  nonExecutablePlan: number | null;
  nonExecutableButBought: number | null;
  ambiguousPlan: number | null;
  excludedPaperOrForesight: number | null;
  entryDeviationCount: number | null;
  totalPlannedAmount: number | null;
  /** Null because actual shares and amounts are not recorded in the journal. */
  totalActualAmount: null;
  totalPlannedMaxLoss: number | null;
};

export type FollowPlanReconcile = {
  schemaVersion: 1;
  executionDate: string;
  /** Date on reviewed.json and FollowPlan.date (the execution-day review record). */
  reviewedDate: string | null;
  /** Actual candidate-generation date, if it was preserved by the snapshot source. */
  selectionDate: string | null;
  reconciledAt: string;
  planFrozenAt: string | null;
  planStatus: FollowPlanSnapshotStatus;
  planMode: FollowPlan["mode"] | null;
  planExecutable: boolean | null;
  summary: FollowPlanReconcileSummary;
  rows: FollowPlanReconcileRow[];
  missing: string[];
};

export type ReconcileFollowPlanInput = {
  executionDate: string;
  reviewedDate: string | null;
  selectionDate: string | null;
  reconciledAt: string;
  planFrozenAt: string | null;
  planStatus: FollowPlanSnapshotStatus;
  plan: FollowPlan | null;
  /** Null means the ledger could not be read; an empty array means it was read and had no days. */
  bookDays: readonly ReconcileBookDay[] | null;
  missing?: readonly string[];
  priceDeviationPct?: number;
  priceDeviationAmount?: number;
};

const DEFAULT_DEVIATION_PCT = 0.5;
const DEFAULT_DEVIATION_AMOUNT = 0.01;
const UNKNOWN_AMOUNT_NOTE = "账本未记录股数/金额；相关偏差未知";

/**
 * Reconcile by execution date and normalized six digit stock code.
 * Unknown inputs stay null; a missing plan or unreadable ledger never turns
 * into a false zero-trade result.
 */
export function reconcileFollowPlan(input: ReconcileFollowPlanInput): FollowPlanReconcile {
  const missing = [...(input.missing ?? [])];
  const plan = input.planStatus === "frozen" ? input.plan : null;
  const planAvailable = plan != null;
  const ledgerAvailable = input.bookDays != null;

  if (input.planStatus === "frozen" && !plan) missing.push("冻结快照没有有效方案，无法对账");
  if (!planAvailable && missing.length === 0) missing.push("当天没有可用的冻结跟单方案");
  if (!ledgerAvailable && !missing.some((item) => item.includes("账本"))) {
    missing.push("当天账本读不到，实际成交未知");
  }

  const plannedOrders = plan?.orders ?? [];
  const plannedByCode = groupByCode(plannedOrders, (order) => order.code);
  const accountTrades = ledgerAvailable
    ? (input.bookDays ?? [])
        .filter((day) => day.date === input.executionDate)
        .flatMap((day) => day.trades)
    : [];
  const excludedPaperOrForesight = ledgerAvailable
    ? accountTrades.filter(isResearchTrade).length
    : null;
  const bookByCode = groupByCode(
    accountTrades.filter((trade) => !isResearchTrade(trade)),
    (trade) => trade.code ?? trade.id,
  );

  // If either side is unknown, return no comparison rows. This prevents a
  // missing ledger from making every plan look unfilled (or vice versa).
  const canCompare = planAvailable && ledgerAvailable;
  const rows: FollowPlanReconcileRow[] = [];
  if (canCompare) {
    const codes = [...new Set([...plannedByCode.keys(), ...bookByCode.keys()])].sort();
    for (const code of codes) {
      const planned = plannedByCode.get(code) ?? [];
      const trades = bookByCode.get(code) ?? [];
      const order = planned[0] ?? null;
      const trade = trades[0] ?? null;
      const notes: string[] = [UNKNOWN_AMOUNT_NOTE];
      if (planned.length > 1) notes.push(`ambiguousPlanOrders:${planned.length}`);
      if (trades.length > 1) notes.push(`duplicateBookTrades:${trades.length}`);
      if (trade && !isFinitePositive(trade.entry)) notes.push("invalidTrade:entry 缺失或非正数");
      const executablePlan = Boolean(plan && plan.mode === "budget" && order?.allowed);
      if (order && plan?.mode === "sample-factory") notes.push("sampleFactory:计划仅示意，不作为应成交方案");

      const planRow = order ? toPlanRow(order) : null;
      const entryDiff =
        planned.length <= 1 && executablePlan && order && trade && isFinitePositive(trade.entry) && isFinitePositive(order.entry)
          ? roundMoney(trade.entry - order.entry)
          : null;
      const entryDiffPct =
        entryDiff != null && order && isFinitePositive(order.entry)
          ? roundPercent((entryDiff / order.entry) * 100)
          : null;
      const deviation =
        entryDiff != null && entryDiffPct != null &&
        (Math.abs(entryDiffPct) > (input.priceDeviationPct ?? DEFAULT_DEVIATION_PCT) ||
          Math.abs(entryDiff) > (input.priceDeviationAmount ?? DEFAULT_DEVIATION_AMOUNT));
      if (deviation) notes.push("entryPriceDeviation");

      let status: FollowPlanReconcileRowStatus;
      if (planned.length > 1) status = "ambiguousPlan";
      else if (!order && trade) status = "bookOnly";
      else if (order && plan?.mode === "sample-factory") status = trade ? "nonExecutableButBought" : "nonExecutablePlan";
      else if (order && !trade) status = order.allowed ? "planOnly" : "blocked";
      else if (order && trade && !order.allowed) status = "blockedButBought";
      else if (order && trade && deviation) status = "matchedWithDeviation";
      else status = "matched";

      rows.push({
        code,
        name: order?.name ?? trade?.name ?? code,
        strategy: order?.strategy ?? null,
        leg: order?.leg ?? null,
        tag: order?.tag ?? null,
        plan: order ? planRow : null,
        actual: trade ? toActualRow(trade) : null,
        status,
        entryDiff,
        entryDiffPct,
        sharesDiff: null,
        amountDiff: null,
        maxLossDiff: null,
        exitVsPlan: order && trade ? exitVsPlan(order, trade) : null,
        notes,
      });
    }
  }

  const summary = summarize(plan, rows, excludedPaperOrForesight, ledgerAvailable && planAvailable);
  return {
    schemaVersion: 1,
    executionDate: input.executionDate,
    reviewedDate: input.reviewedDate,
    selectionDate: input.selectionDate,
    reconciledAt: input.reconciledAt,
    planFrozenAt: input.planFrozenAt,
    planStatus: input.planStatus,
    planMode: plan?.mode ?? null,
    planExecutable: plan ? plan.mode === "budget" : null,
    summary,
    rows,
    missing,
  };
}

function summarize(
  plan: FollowPlan | null,
  rows: readonly FollowPlanReconcileRow[],
  excludedPaperOrForesight: number | null,
  canCompare: boolean,
): FollowPlanReconcileSummary {
  const matched = rows.filter((row) => row.status === "matched" || row.status === "matchedWithDeviation").length;
  const plannedAllowed = plan?.orders.filter((order) => order.allowed).length ?? null;
  return {
    plannedTotal: plan?.orders.length ?? null,
    plannedAllowed,
    plannedBlocked: plan?.orders.filter((order) => !order.allowed).length ?? null,
    matched: canCompare ? matched : null,
    planOnly: canCompare ? rows.filter((row) => row.status === "planOnly").length : null,
    bookOnly: canCompare ? rows.filter((row) => row.status === "bookOnly").length : null,
    blockedButBought: canCompare ? rows.filter((row) => row.status === "blockedButBought").length : null,
    nonExecutablePlan: canCompare ? rows.filter((row) => row.status === "nonExecutablePlan").length : null,
    nonExecutableButBought: canCompare ? rows.filter((row) => row.status === "nonExecutableButBought").length : null,
    ambiguousPlan: canCompare ? rows.filter((row) => row.status === "ambiguousPlan").length : null,
    excludedPaperOrForesight,
    entryDeviationCount: canCompare ? rows.filter((row) => row.status === "matchedWithDeviation").length : null,
    totalPlannedAmount: plan ? finiteOrNull(plan.totalAmount) : null,
    totalActualAmount: null,
    totalPlannedMaxLoss: plan ? finiteOrNull(plan.totalMaxLoss) : null,
  };
}

function groupByCode<T>(items: readonly T[], getCode: (item: T) => string | null | undefined): Map<string, T[]> {
  const grouped = new Map<string, T[]>();
  for (const item of items) {
    const rawCode = getCode(item);
    const code = normalizeCode(rawCode);
    if (!code) continue;
    const rows = grouped.get(code) ?? [];
    rows.push(item);
    grouped.set(code, rows);
  }
  return grouped;
}

function normalizeCode(rawCode: string | null | undefined): string | null {
  if (typeof rawCode !== "string" || rawCode.trim() === "") return null;
  const stripped = rawCode.trim().replace(/^(?:sh|sz|bj)/i, "");
  return /^\d{1,6}$/.test(stripped) ? stripped.padStart(6, "0") : stripped;
}

function isResearchTrade(trade: ReconcileBookTrade): boolean {
  return Boolean(trade.strategyId) || trade.variant === "foresight";
}

function toPlanRow(order: FollowPlanOrder): FollowPlanReconcileRow["plan"] {
  return {
    allowed: order.allowed,
    blockReason: order.blockReason,
    entry: order.entry,
    orderPrice: order.orderPrice ?? null,
    stop: order.stop,
    target: order.target,
    holdDays: order.holdDays ?? null,
    shares: order.shares,
    amount: order.amount,
    maxLoss: order.maxLoss,
    targetProfit: order.targetProfit,
    trigger: order.trigger ?? null,
  };
}

function toActualRow(trade: ReconcileBookTrade): NonNullable<FollowPlanReconcileRow["actual"]> {
  return {
    tradeId: trade.id,
    entry: isFinitePositive(trade.entry) ? trade.entry : null,
    exit: isFiniteNumber(trade.exit) ? trade.exit : null,
    exitDate: trade.exitDate ?? null,
    exitReason: trade.exitReason ?? null,
    exitKind: trade.exitKind ?? null,
    style: trade.style ?? null,
    variant: trade.variant ?? null,
    hold: Number.isFinite(trade.hold) ? trade.hold ?? null : null,
  };
}

function exitVsPlan(order: FollowPlanOrder, trade: ReconcileBookTrade): string {
  const planTerms = [
    order.stop == null ? "计划止损未知" : `计划止损 ${order.stop}`,
    order.target == null ? "计划目标未知" : `计划目标 ${order.target}`,
    order.holdDays == null ? "计划持有期未知" : `计划持有 ${order.holdDays} 个交易日`,
  ].join("，");
  if (trade.exit == null) return `账本仍未结算；${planTerms}`;
  const reason = trade.exitReason ? `账本原因 ${trade.exitReason}` : "账本未记录退出原因";
  const exit = isFiniteNumber(trade.exit) ? `实际退出 ${trade.exit}` : "实际退出价未知";
  return `${exit}（${reason}）；${planTerms}；仅记录，不判定是否按计划执行`;
}

function isFinitePositive(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value > 0;
}

function isFiniteNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value);
}

function finiteOrNull(value: number): number | null {
  return Number.isFinite(value) ? value : null;
}

function roundMoney(value: number): number {
  return Math.round(value * 100) / 100;
}

function roundPercent(value: number): number {
  return Math.round(value * 100) / 100;
}
