/**
 * 盘中挂单状态分类（任务书 003）：把「在等触价」和「系统坏了」分开讲清楚。
 *
 * 用户 2026-12-15「没有到实时的买入推送啊」：挂单推送（计划）和成交推送
 * （赤轨开仓）是两件事。到 10:30 无新仓时，推一条说明——今日挂单几只、
 * 几只已触价、几只在等、几只被持仓挡、几只被风控闸拦，结论是"正常等待"还是"风控拦截"。
 *
 * 纯逻辑、零 IO：输入 reviewed.json / 未结持仓 code 集合 / gate-blocks.jsonl，
 * 输出分类计数和文案。数据都带出处，不编。
 */

import { validateBuySignals } from "./a-share-rules.ts";
import { legOf } from "../../../scripts/lib/signal-legs.ts";

export type ReviewedSignal = {
  code: string;
  name: string;
  verdict?: string;
  auctionPrice?: number | null;
  buyPrice?: number;
  leg?: "short" | "long";
  strategy?: string;
  id?: string;
  price?: number;
};

export type GateBlockLite = {
  tradingDate: string;
  gate: string;
  reason: string;
  style?: string;
  candidates?: unknown[];
};

export type OpenStatus = {
  /** 今日挂单总数（verdict=ok 且已过规则闸、已剔除已持仓的名单） */
  orders: number;
  /** 已触价成交 */
  filled: number;
  /** 未触价，挂单价等回调 */
  waiting: number;
  /** 候选里已在账本未结持仓的，不重复开仓 */
  heldBlocked: number;
  /** 被风控闸拦下的候选数（gate-log 当日 candidates 去重后） */
  gateBlocked: number;
  /** gate 级别与原因摘要（给文案用） */
  gateDetails: string[];
};

/**
 * 分类计数。
 *
 * @param reviewed reviewed.json 的 signals
 * @param held 账本未结持仓的 code 集合（六位码）
 * @param gateBlocks gate-blocks.jsonl 全部行（按 tradingDate 过滤）
 * @param tradingDate 今日（上海日期）
 * @param sixOf 把 id/code 归一成六位码的函数（去掉 sh/sz 前缀）
 */
export function classifyOpenStatus(
  reviewed: ReviewedSignal[],
  held: ReadonlySet<string>,
  gateBlocks: GateBlockLite[],
  tradingDate: string,
  sixOf: (code: string) => string = (c) => c.replace(/^[a-z]+/i, ""),
): OpenStatus {
  // 只认 verdict=ok 的挂单候选（verdict 来自 9:26 竞价审核）。
  const ok = reviewed.filter((s) => s.verdict === "ok");

  // 对齐 push-buys：只保留中长线、合法限价、过 A 股规则闸的候选。
  const actionable = ok
    .filter((s) => !held.has(sixOf(s.code)) && legOf(s) === "long")
    .filter((s) => s.auctionPrice != null && s.auctionPrice > 0)
    .map((s) => ({ ...s, id: s.id || s.code, price: s.auctionPrice! }));
  const { valid } = validateBuySignals(
    actionable,
    new Date(`${tradingDate}T09:26:00+08:00`),
    (s) => (typeof s.buyPrice === "number" ? s.buyPrice : null),
    { skipTimeCheck: true },
  );

  // 已持仓挡：按跟单腿候选与 held 交集计数。
  const heldBlocked = ok.filter((s) => legOf(s) === "long" && held.has(sixOf(s.code))).length;
  const validIds = new Set(valid.map((s) => sixOf(s.code)));
  const executable = actionable.filter((s) => validIds.has(sixOf(s.code)));

  // 触价成交：盘中若已有成交（不在本函数输入里），由调用方从账本传入 filledCount。
  // 这里先看 auctionPrice —— 若审核名单带 auctionPrice 且已经成交，由调用方覆盖；
  // 纯函数只按「无成交记录」的默认口径：filled=0，waiting=orders。
  // （filled 由调用方在组装文案前按当日账本成交数回填，避免纯函数依赖 IO。）

  // 被闸：gate-blocks.jsonl 只取当日记录，candidates 里的 id 去重（同一票被多次拦只算一次）。
  const todayBlocks = gateBlocks.filter((b) => b.tradingDate === tradingDate);
  const blockedIds = new Set<string>();
  const gateDetails: string[] = [];
  for (const b of todayBlocks) {
    for (const c of b.candidates ?? []) {
      const id = (c as { id?: string })?.id;
      if (id) blockedIds.add(sixOf(id));
    }
    const detail = `${b.gate} / ${b.style ?? "?"}：${b.reason}`;
    if (!gateDetails.includes(detail)) gateDetails.push(detail);
  }

  return {
    orders: executable.length,
    filled: 0, // 调用方按当日账本成交回填
    waiting: executable.length, // 调用方回填 filled 后重算 waiting = orders - filled
    heldBlocked,
    gateBlocked: blockedIds.size,
    gateDetails: gateDetails.slice(0, 3), // 文案只列前三，避免刷屏
  };
}

/** 回填成交数后重算 waiting（orders 不变）。 */
export function withFilled(status: OpenStatus, filled: number): OpenStatus {
  const f = Math.max(0, Math.min(filled, status.orders));
  return { ...status, filled: f, waiting: status.orders - f };
}

/**
 * 文案组装：正常等待 vs 风控拦截两种结论句。
 * 所有计数都带出处，一个数字都不编。
 */
export function formatNoOpenNotice(
  status: OpenStatus,
  hhmm: string,
  tradingDate: string,
  /** 预算状态行（任务书 009）：预算满时单列「今日有票不买」，不许静默。可选，老调用不受影响。 */
  budgetLine?: string | null,
): { title: string; body: string } {
  const noGate = status.gateBlocked === 0;
  const lines = [
    `【盘中开仓状态 · ${tradingDate}】`,
    `今日挂单 ${status.orders} 只（9:26 竞价审核 verdict=ok，已剔除已持仓）`,
    `触价成交 ${status.filled} 只 · 未触价 ${status.waiting} 只（挂单价是限价，等回调）`,
    `已持仓挡 ${status.heldBlocked} 只（账本未结持仓，不重复开仓）`,
    `被闸 ${status.gateBlocked} 只（gate-blocks.jsonl 当日记录）`,
  ];
  if (!noGate) {
    for (const d of status.gateDetails) lines.push(`  · ${d}`);
  }
  // 预算闸单列（任务书 009）：预算满时明确说「今日有票不买」，和风控闸分开讲。
  if (budgetLine) lines.push(budgetLine);
  lines.push("");
  // 结论句和上面的单列保持一致：预算满就说是预算拦的，别再说「正常等待触价」自相矛盾。
  lines.push(
    budgetLine
      ? `到 ${hhmm} 无新仓，是预算已满主动不进（持仓的卖出/结算照常），不是系统故障。`
      : noGate
        ? `到 ${hhmm} 无新仓，属正常等待触价，不是系统故障。`
        : `到 ${hhmm} 无新仓，主要被风控闸拦下（${status.gateBlocked} 只），不是系统故障。`,
  );
  return { title: `赤轨盘中 · ${hhmm} 无新仓说明`, body: lines.join("\n") };
}
