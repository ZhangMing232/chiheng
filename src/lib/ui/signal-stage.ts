/**
 * 跨页统一的状态文案：执行检查 / 账本成交 / 读取状态。
 * 这里只决定「用户看到什么阶段」，不参与任何下单、预算或账本判断。
 */

export function executionConditionLabel(mode: string | null | undefined): string {
  if (mode === "budget") return "执行条件通过";
  if (mode === "sample-factory") return "条件通过 · 仓位示意";
  return "执行条件不可确认";
}

export function ledgerCountLabel(missing: string | null | undefined, count: number | null | undefined): string {
  // 账本读不到时宁可说不可确认，也不能把 0 笔写成「今天没买」。
  if (missing) return "账本读不到 · 成交数不可确认";
  return `账本成交 ${count ?? "—"} 笔`;
}

export function reviewedSignalCounts(
  date: string | null | undefined,
  signals: readonly { verdict?: string; auctionPrice?: number | null }[],
): { candidateCount: number | null; approvedCount: number | null; pricedApprovedCount: number | null } {
  if (!date) return { candidateCount: null, approvedCount: null, pricedApprovedCount: null };
  const approved = signals.filter((signal) => signal.verdict === "ok");
  return {
    candidateCount: signals.length,
    approvedCount: approved.length,
    pricedApprovedCount: approved.filter((signal) => signal.auctionPrice != null && signal.auctionPrice > 0).length,
  };
}

export type TodaySignalEmptyState = {
  title: string;
  detail: string;
  tone: "muted" | "warn";
};

export function todayExecutionFallbackReason(input: {
  observeOnly?: boolean;
  path: string;
  approval: string;
  planAvailable: boolean;
  ledgerAvailable: boolean;
  alreadyHeld: boolean;
  executionReason?: string;
}): string {
  if (input.observeOnly) return "观察票 · 不建仓";
  if (input.path === "前瞻") return "前瞻验证 · 不进入跟单";
  if (input.path === "账本补充") return "历史账本记录";
  if (!input.ledgerAvailable) return "账本不可用 · 实际持仓状态未知";
  if (input.alreadyHeld) return "已有未平仓持仓 · 不重复开仓";
  if (input.executionReason) return input.executionReason;
  if (!input.planAvailable) return "不可确认 · 执行方案不可用";
  if (input.approval === "审核通过") return "未进入今日执行清单 · 查看方案说明";
  if (input.approval === "需留意") return "执行未通过 · 审核需留意";
  return "执行未通过 · 审核未通过";
}

export function todayActionPriorityText(input: {
  modeKey: string;
  modeTitle: string;
  executableCount: number | null | undefined;
}): string {
  const count = input.executableCount;
  if (input.modeKey === "attack_signal") {
    return count == null
      ? "全局结论：按已通过判决的信号观察执行；账户级逐票方案暂不可确认。"
      : `全局结论：按已通过判决的信号观察执行；逐票执行条件检查通过 ${count} 只。`;
  }
  const countText = count == null ? "逐票通过数量暂不可确认" : `逐票执行条件检查通过 ${count} 只`;
  return `全局结论：${input.modeTitle}。${countText}仅说明账户与单票计划检查结果，是否行动仍按全局打法判断。`;
}

/** /today empty state must distinguish missing/failed input from a genuinely empty review result. */
export function todaySignalEmptyState(input: {
  date: string | null | undefined;
  issue?: string | null;
  candidateCount: number;
  actionableCount: number;
  observingCount: number;
}): TodaySignalEmptyState {
  if (!input.date) {
    return {
      title: "审核名单暂不可用",
      detail: input.issue ?? "今天的竞价审核名单尚未生成或读取失败，暂不能确认有没有信号。",
      tone: "warn",
    };
  }
  if (input.candidateCount === 0) {
    return {
      title: "今日审核名单为空",
      detail: `交易日 ${input.date} · reviewed.json 中没有候选信号。`,
      tone: "muted",
    };
  }
  if (input.actionableCount === 0 && input.observingCount > 0) {
    return {
      title: "今日没有可执行候选",
      detail: `${input.observingCount} 只在观察名单中，只跟踪、不建仓。`,
      tone: "muted",
    };
  }
  return {
    title: "今日没有可执行候选",
    detail: `${input.candidateCount} 只审核信号已列出；请查看逐票审核与执行原因。`,
    tone: "muted",
  };
}

export type SignalLoadState = "error" | "empty" | "ready";

export function signalLoadStateOf(input: {
  loadError?: string | null;
  summary: unknown;
}): SignalLoadState {
  if (input.loadError) return "error";
  if (input.summary == null) return "empty";
  return "ready";
}
