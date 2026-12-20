/**
 * 这个文件是干什么的：
 * 「今日跟单方案」的纯函数引擎——把今天审核通过的买单信号，按账户预算换算成
 * 一份可执行的清单：每只买多少股、花多少钱、最多亏多少，加上触发条件与风控规则。
 *
 * 为什么要有它：
 * 之前系统只有「信号/纸面账」：推送说买什么、账本按每笔 100 股名义金额记，
 * 从不回答「按我的资金该买多少、总仓位够不够、最多亏多少」。任务书 009 的
 * capital-budget.ts 只给了预算闸（能不能开），这里补齐「开多少、怎么执行」。
 * 页面（/today 跟单方案面板）与推送（开仓/买入单）共用这一份口径，避免两处各算各的。
 *
 * 口径纪律：
 * - 预算配置缺失（data/capital-budget.json 不存在）= 样本工厂模式：不限额，
 *   股数按 1 手示意，并在 notes 里明说「不代表真实仓位」，不假装已经账户化。
 * - 股数一律向下取整到 100 股整手（A 股规则）；买不起 1 手就明确拦截，不凑单。
 * - 最大亏损 = 股数 × (买入价 − 止损价)，止损缺失/不合法时为 null（不编 0）。
 * - 纯函数、零 IO、可自动测。
 */

import type { CapitalBudget } from "./capital-budget.ts";
import { LOT_SIZE } from "./a-share-rules.ts";
import { round2 } from "./format.ts";
import { STYLES, type StyleId } from "./strategies.ts";
import { followTagOf, type ClosedStat } from "./follow-advice.ts";
import type { EventTrade } from "./trade-events.ts";

/** reviewed.json 里一条审核信号的宽松形状（字段缺失都不编数）。 */
export type ReviewedSignal = {
  code: string;
  name: string;
  strategy?: string;
  leg?: "long" | "short";
  holdDays?: number;
  buyPrice?: number;
  auctionPrice?: number | null;
  stop?: number | null;
  target?: number | null;
  score?: number;
  verdict?: string;
  verdictReason?: string | null;
};

function styleIdOf(strategy: string | undefined): StyleId | null {
  if (!strategy) return null;
  return STYLES.find((style) => style.name === strategy)?.id ?? null;
}

/**
 * 把 09:26 竞价审核名单转成方案输入：
 * - 只要 verdict=ok（审核通过）且不是短线腿（leg=short 的热点·题材补涨已淘汰、只作观察）；
 * - 触发价 = 竞价出清价优先，没有才退回挂单价（buyPrice）；两者都没有就跳过；
 * - 按 score 降序（高分先占预算）；
 * - 跟单标记复用 follow-advice.followTagOf（只算已落袋战绩，<10 笔只标观察）。
 */
export function toFollowSignals(
  raw: readonly ReviewedSignal[],
  stats: Record<string, ClosedStat> = {},
): FollowPlanSignal[] {
  const out: FollowPlanSignal[] = [];
  const sorted = [...raw].sort((a, b) => (b.score ?? 0) - (a.score ?? 0));
  for (const s of sorted) {
    if (s.verdict !== "ok") continue;
    if (s.leg === "short") continue;
    const auction = s.auctionPrice != null && s.auctionPrice > 0 ? s.auctionPrice : null;
    const entry = auction ?? (s.buyPrice != null && s.buyPrice > 0 ? s.buyPrice : 0);
    if (!(entry > 0)) continue;
    const style = styleIdOf(s.strategy);
    const tag = style
      ? followTagOf({ id: s.code, name: s.name, entry, exit: null, style } as EventTrade, stats).text
      : null;
    out.push({
      code: s.code,
      name: s.name,
      strategy: s.strategy ?? "未标",
      leg: "long",
      entry,
      orderPrice: s.buyPrice ?? null,
      stop: s.stop ?? null,
      target: s.target ?? null,
      holdDays: s.holdDays ?? null,
      trigger: s.verdictReason ?? null,
      tag,
    });
  }
  return out;
}

/** 一条待跟单的买入信号（来自 09:25 竞价审核 verdict=ok 的 reviewed.json）。 */
export type FollowPlanSignal = {
  code: string;
  name: string;
  /** 策略中文名，如「低估值」「绝望底仓」。 */
  strategy: string;
  leg?: "long" | "short";
  /** 触发价（实际执行价）：竞价出清价优先，没有则退回挂单价。 */
  entry: number;
  /** 策略挂单价（昨收口径），仅作展示。 */
  orderPrice?: number | null;
  stop: number | null;
  target: number | null;
  holdDays?: number | null;
  /** 触发条件说明（审核理由）。 */
  trigger?: string | null;
  /** 跟单标记（重点跟 / 稳着跟 / 底仓·别追 / 别跟 / 样本少·观察）。 */
  tag?: string | null;
};

/** 单笔的仓位计算结果（纯函数，buildFollowPlan 与推送共用）。 */
export type FollowSizing = {
  shares: number;
  amount: number;
  /** 触发止损时的最大亏损金额（元）；止损缺失/不合法为 null。 */
  maxLoss: number | null;
  /** 触发目标价时的盈利金额（元）；目标缺失/不合法为 null。 */
  targetProfit: number | null;
  allowed: boolean;
  blockReason: string | null;
};

export type FollowPlanOrder = FollowPlanSignal &
  FollowSizing & {
    /** 占账户总资金的百分比（预算模式才有）。 */
    weightOfTotalPct: number | null;
  };

export type FollowPlan = {
  date: string;
  /** budget = 已配置预算的账户级方案；sample-factory = 未配置预算，仅示意。 */
  mode: "budget" | "sample-factory";
  budget: CapitalBudget | null;
  openPositions: number;
  /** 还剩几个持仓名额（样本工厂模式为 null = 不限）。 */
  slotsLeft: number | null;
  usedCapital: number;
  remainingCapital: number | null;
  orders: FollowPlanOrder[];
  executableCount: number;
  blockedCount: number;
  totalAmount: number;
  /** 所有可执行单的最大亏损合计。构建方案时会拦截缺失/无效风控参数，故可执行单风险必须可计算。 */
  totalMaxLoss: number;
  /** 风控规则清单（展示用，每条都是一条可执行的纪律）。 */
  rules: string[];
  /** 缺口/说明（未配置预算、有信号被拦、起始日口径等）。 */
  notes: string[];
};

/** reviewed.json 只可用于其标注的执行日；缺失、非法或过期日期均拒绝生成今日方案。 */
export function reviewedDateIssue(reviewedDate: unknown, executionDate: string): string | null {
  if (typeof reviewedDate !== "string" || !isCalendarDate(reviewedDate)) {
    return "竞价审核名单日期缺失或格式无效，拒绝生成跟单方案。";
  }
  if (reviewedDate !== executionDate) {
    return `竞价审核名单已过期（名单日期 ${reviewedDate}，今日执行日 ${executionDate}），拒绝按旧名单生成跟单方案。`;
  }
  return null;
}

function isCalendarDate(value: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const parsed = new Date(`${value}T00:00:00.000Z`);
  return Number.isFinite(parsed.getTime()) && parsed.toISOString().slice(0, 10) === value;
}

/**
 * 统计「跟单口径」下当前未结持仓数。
 * 传 startedAt 时只数该日及之后建仓的持仓（把样本工厂时代的历史仓排除在预算之外）。
 */
export function countOpenSince(
  days: readonly {
    date: string;
    trades: readonly { exit?: number | null; strategyId?: string | null; variant?: string | null }[];
  }[],
  startedAt?: string | null,
): number {
  let count = 0;
  for (const day of days) {
    if (startedAt && day.date < startedAt) continue;
    for (const trade of day.trades) {
      if (!isFollowAccountTrade(trade)) continue;
      if (trade.exit == null) count += 1;
    }
  }
  return count;
}

/** 研究轨道交易与前瞻观察不属于用户跟单账户。 */
export function isFollowAccountTrade(trade: { strategyId?: string | null; variant?: string | null }): boolean {
  return !trade.strategyId && trade.variant !== "foresight";
}

/** 统计一个执行日的跟单账户交易，可按未结/已结/全部筛选。 */
export function countFollowTrades(
  days: readonly {
    date?: string;
    trades?: readonly {
      exit?: number | null;
      strategyId?: string | null;
      variant?: string | null;
    }[];
  }[],
  date: string,
  disposition: "open" | "closed" | "any" = "any",
): number {
  let count = 0;
  for (const day of days) {
    if (day.date !== date) continue;
    for (const trade of day.trades ?? []) {
      if (!isFollowAccountTrade(trade)) continue;
      if (disposition === "open" && trade.exit != null) continue;
      if (disposition === "closed" && trade.exit == null) continue;
      count += 1;
    }
  }
  return count;
}

/** 统一的跟单账户已持仓代码：排除纸面策略与前瞻观察，只挡真实跟单仓。 */
export function heldFollowCodes(
  days: readonly {
    trades?: readonly {
      code?: string | null;
      id?: string | null;
      exit?: number | null;
      strategyId?: string | null;
      variant?: string | null;
    }[];
  }[],
): Set<string> {
  const codes = new Set<string>();
  for (const day of days) {
    for (const trade of day.trades ?? []) {
      if (trade.exit != null || !isFollowAccountTrade(trade)) continue;
      const code = trade.code ?? (trade.id ? trade.id.replace(/^[a-z]+/i, "") : "");
      if (code) codes.add(code);
    }
  }
  return codes;
}

/**
 * 算一笔跟单该买多少股、花多少钱、最多亏多少。
 * - budget=null：样本工厂模式，按 1 手（100 股）示意，不拦截。
 * - budget 存在：受「单笔上限」与「剩余总资金」双重约束；仓位满/资金不够/买不起一手 → 拦截并写清原因。
 */
export function sizeFollowOrder(input: {
  budget: CapitalBudget | null;
  entry: number;
  stop?: number | null;
  target?: number | null;
  /** 剩余可开仓位数（预算模式必传；null 表示不限）。 */
  slotsLeft: number | null;
  /** 剩余可用资金（预算模式必传；null 表示不限）。 */
  remainingCapital: number | null;
}): FollowSizing {
  const { budget, entry, stop, target } = input;
  if (!(entry > 0)) {
    return { shares: 0, amount: 0, maxLoss: null, targetProfit: null, allowed: false, blockReason: "买入价不合法" };
  }
  const stopRiskPerShare = stop != null && stop > 0 && stop < entry ? entry - stop : null;
  const targetGainPerShare = target != null && target > entry ? target - entry : null;
  const finish = (shares: number, allowed: boolean, blockReason: string | null): FollowSizing => ({
    shares,
    amount: allowed ? round2(shares * entry) : 0,
    maxLoss: allowed && stopRiskPerShare != null ? round2(shares * stopRiskPerShare) : null,
    targetProfit: allowed && targetGainPerShare != null ? round2(shares * targetGainPerShare) : null,
    allowed,
    blockReason,
  });

  if (!budget) return finish(LOT_SIZE, true, null);

  const slotsLeft = input.slotsLeft ?? Math.max(0, budget.maxOpenPositions);
  if (slotsLeft <= 0) {
    return finish(0, false, `仓位已满（最多同时持有 ${budget.maxOpenPositions} 只）`);
  }
  const remaining = input.remainingCapital ?? budget.totalCapital;
  if (!(remaining > 0)) {
    return finish(0, false, "总资金已用完（满额只出不进）");
  }
  const room = Math.min(budget.perTrade, remaining);
  const shares = Math.floor(room / entry / LOT_SIZE) * LOT_SIZE;
  if (shares <= 0) {
    return finish(
      0,
      false,
      `单笔预算 ¥${budget.perTrade} 买不起 1 手（${entry.toFixed(2)} 元/股 × ${LOT_SIZE} 股 = ¥${round2(entry * LOT_SIZE)}）`,
    );
  }
  return finish(shares, true, null);
}

/** 把一条信号按当前预算排进方案。signals 顺序即优先级（已按分数排序）。 */
export function buildFollowPlan(input: {
  date: string;
  budget: CapitalBudget | null;
  /** 当前未结持仓数（跟单口径，见 countOpenSince）。 */
  openPositions: number;
  signals: readonly FollowPlanSignal[];
}): FollowPlan {
  const { date, budget, openPositions, signals } = input;
  const enabled = budget != null;
  let slotsLeft: number | null = enabled ? Math.max(0, budget.maxOpenPositions - openPositions) : null;
  let remainingCapital: number | null = enabled
    ? Math.max(0, budget.totalCapital - openPositions * budget.perTrade)
    : null;
  const usedCapital = enabled ? openPositions * budget.perTrade : 0;

  const orders: FollowPlanOrder[] = [];
  let riskUsed = 0;
  const totalRiskCap = budget?.maxTotalRisk ?? null;
  for (const signal of signals) {
    const missing = missingExecutionRequirements(signal);
    const sizing = missing.length > 0
      ? {
          shares: 0,
          amount: 0,
          maxLoss: null,
          targetProfit: null,
          allowed: false,
          blockReason: `计划不完整：${missing.join("、")}`,
        }
      : sizeFollowOrder({
          budget,
          entry: signal.entry,
          stop: signal.stop,
          target: signal.target,
          slotsLeft,
          remainingCapital,
        });
    // 即使上面的字段检查以后被改动，也不允许“亏损未知”的订单占预算并显示为可跟。
    let safeSizing = sizing.allowed && sizing.maxLoss == null
      ? { ...sizing, shares: 0, amount: 0, targetProfit: null, allowed: false, blockReason: "风险未知：最大亏损无法计算" }
      : sizing;
    // 总风险闸：按分数顺序累加本方案新增订单的最大亏损；超限就拦掉后续订单，不占名额和资金。
    if (safeSizing.allowed && totalRiskCap != null) {
      const risk = safeSizing.maxLoss ?? 0;
      if (riskUsed + risk > totalRiskCap) {
        safeSizing = {
          ...safeSizing,
          shares: 0,
          amount: 0,
          targetProfit: null,
          allowed: false,
          blockReason: `总风险上限 ¥${totalRiskCap}：本单最大亏损 ¥${round2(risk)} 会使本方案合计 ¥${round2(riskUsed + risk)} 超限，不占预算`,
        };
      } else {
        riskUsed += risk;
      }
    }
    if (safeSizing.allowed && budget) {
      // 滚动扣减：后面的信号看到的是扣掉前面已分配后的剩余名额与资金（额度是池子，不是每笔独立上限）。
      slotsLeft = slotsLeft == null ? null : slotsLeft - 1;
      remainingCapital = remainingCapital == null ? null : Math.max(0, remainingCapital - safeSizing.amount);
    }
    orders.push({
      ...signal,
      ...safeSizing,
      weightOfTotalPct: budget && safeSizing.allowed ? (safeSizing.amount / budget.totalCapital) * 100 : null,
    });
  }

  const allowed = orders.filter((order) => order.allowed);
  const totalAmount = round2(allowed.reduce((sum, order) => sum + order.amount, 0));
  const totalMaxLoss = round2(allowed.reduce((sum, order) => sum + (order.maxLoss ?? 0), 0));
  const blockedCount = orders.length - allowed.length;

  const rules: string[] = [];
  if (budget) {
    rules.push(
      `账户预算：总资金 ¥${budget.totalCapital} · 单笔上限 ¥${budget.perTrade} · 最多同时持有 ${budget.maxOpenPositions} 只`,
    );
    if (budget.maxTotalRisk != null) {
      rules.push(`总风险闸：本方案新增订单最大亏损合计不超过 ¥${budget.maxTotalRisk}；超出则后续信号拦截，只出不进`);
    }
  }
  rules.push("触发条件：09:25 集合竞价出清后审核通过（verdict=ok）→ 09:30 前按竞价价挂限价单；没触发不买、不追高");
  rules.push("止损/目标/持有期必须齐全且有效，否则该单拦截、不占预算；盘中触及止损或目标按计划价卖出，到期按收盘价结算");
  rules.push(
    budget
      ? "仓位：每笔股数向下取整到 100 股整手，受「单笔上限」与「剩余总资金」双重约束；买不起 1 手就不买"
      : "仓位：未配置预算，股数按 1 手（100 股）示意，不代表真实仓位",
  );
  rules.push(`最大亏损：每笔 = 股数 × (买入价 − 止损价)；只有风险可计算的订单才可执行，本方案合计 ¥${totalMaxLoss}`);
  rules.push("T+1：买入当天不能卖；涨停买不进、跌停封死卖不掉顺延；15:00 后不记新仓");
  rules.push("自动停手：策略闸/硬闸触发（连亏天数或近 20 笔均值超限）时当日不开新仓；满仓/满额只出不进");
  rules.push("红线：本方案是策略计划价的执行清单，不是投资建议；跟单标记只基于已落袋战绩（<10 笔只标观察）");

  const notes: string[] = [];
  if (!budget) {
    notes.push(
      "未配置 data/capital-budget.json（样本工厂模式）：不限额、股数按 1 手示意。要启用账户级跟单，请配置 totalCapital / perTrade / maxOpenPositions。",
    );
  } else if (budget.startedAt) {
    notes.push(`跟单口径从 ${budget.startedAt} 起算：此前建仓的纸面持仓不计入预算占用。`);
  }
  if (blockedCount > 0) notes.push(`有 ${blockedCount} 只信号因预算/仓位/总风险限制被拦下，未计入合计。`);
  if (signals.length === 0) notes.push("今天没有通过 09:26 竞价审核的可跟单信号（verdict=ok）。");

  return {
    date,
    mode: budget ? "budget" : "sample-factory",
    budget,
    openPositions,
    slotsLeft,
    usedCapital,
    remainingCapital,
    orders,
    executableCount: allowed.length,
    blockedCount,
    totalAmount,
    totalMaxLoss,
    rules,
    notes,
  };
}

/** 跟单方案必须同时给出可计算的止损、目标和持有期，缺一个就不能标为可执行。 */
function missingExecutionRequirements(signal: FollowPlanSignal): string[] {
  const missing: string[] = [];
  if (!(Number.isFinite(signal.stop) && signal.stop! > 0 && signal.stop! < signal.entry)) {
    missing.push(signal.stop == null ? "缺止损价，风险未知" : "止损价无效");
  }
  if (!(Number.isFinite(signal.target) && signal.target! > signal.entry)) {
    missing.push(signal.target == null ? "缺目标价" : "目标价无效");
  }
  if (!(Number.isInteger(signal.holdDays) && (signal.holdDays ?? 0) > 0)) {
    missing.push(signal.holdDays == null ? "缺持有期" : "持有期无效");
  }
  return missing;
}

/** 推送里的一行仓位说明：`200 股 · ¥11118 · 最大亏损 ¥672 · 占资金 1.1%`。 */
export function formatFollowOrderLine(order: Pick<FollowPlanOrder, "shares" | "amount" | "maxLoss" | "weightOfTotalPct">): string {
  const parts = [`${order.shares} 股`, `¥${Math.round(order.amount)}`];
  if (order.maxLoss != null) parts.push(`最大亏损 ¥${Math.round(order.maxLoss)}`);
  if (order.weightOfTotalPct != null) parts.push(`占资金 ${order.weightOfTotalPct.toFixed(1)}%`);
  return parts.join(" · ");
}
