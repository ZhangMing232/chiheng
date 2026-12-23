/**
 * 账本事件推送的纯逻辑（任务书 002）：开仓 / 卖出结算的一事一报。
 *
 * 为什么要单独抽出来（用户 2026-12-14「什么时候在什么价格买了什么，就要赶紧说」）：
 * record-journal.ts 是每分钟短命进程，推送必须 await、stamp 只认真发出后才写，
 * 失败下轮重试。这些口径如果散在记账主流程里，改一处就重复报/漏报。
 * 这里把「扫出待报事件 → 去重键 → 文案拼装」做成纯函数，单测钉死，
 * 记账主流程只负责调 sendPushPlus + 落 stamp。
 *
 * 卖出覆盖全部结算路径：intraday 止损/止盈、daily 跳空穿越 stop/target、到期 time。
 * 只要账本写了 exit，就是一个卖出事件——不再各路径各写一段推送。
 */

import { isFollowAccountTrade } from "./follow-plan.ts";

/** 账本一笔的最小形状（与 record-journal 的 Trade 兼容）。 */
export type EventTrade = {
  id: string;
  code?: string;
  name: string;
  entry: number;
  stop?: number;
  target?: number;
  hold?: number;
  exit: number | null;
  exitDate?: string | null;
  exitReason?: "stop" | "target" | "time";
  exitKind?: "intraday" | "daily";
  style?: string;
  variant?: string;
  /** 纸面策略/基因组实验的版本身份；有它就不是用户跟单账户的成交。 */
  strategyId?: string | null;
  deepScan?: boolean;
  /** 买入说明（前瞻腿专用）。 */
  note?: string;
};

export type EventDay = { date: string; trades: EventTrade[] };

export type PendingOpen = { day: string; trade: EventTrade; key: string };
export type PendingExit = { day: string; trade: EventTrade; key: string };

/** 批量通知标题优先显示挑战者/深扫票名，避免重要开仓被「N 笔」隐藏。 */
export function formatOpensBatchTitle(items: PendingOpen[], maxNames = 2): string {
  if (items.length === 0) return "赤轨开仓";
  const prioritized = [
    ...items.filter(({ trade }) => Boolean(trade.variant || trade.deepScan)),
    ...items.filter(({ trade }) => !trade.variant && !trade.deepScan),
  ];
  const names = prioritized.slice(0, maxNames).map(({ trade }) => trade.name);
  const shown = names.join("、");
  const more = items.length > names.length ? `等${items.length}笔` : "";
  return `赤轨开仓 · ${shown}${more}`;
}

const legacyKeyOf = (day: string, id: string) => `${day}|${id}`;
const keyOf = (day: string, trade: EventTrade) =>
  `${day}|${trade.id}|${trade.code ?? ""}|${trade.style ?? ""}|${trade.variant ?? ""}|${trade.deepScan ? "deep" : "base"}`;

/**
 * 扫出未推送的开仓事件。
 * fresh=true（首次上线）时把 today 之前的存量记为已报，today 的照报——
 * 用户点名要「今天的什么时候什么价买了什么」，历史不轰炸。
 */
export function collectPendingOpens(
  days: EventDay[],
  sent: ReadonlySet<string>,
  today: string,
  fresh: boolean,
): { pending: PendingOpen[]; seeded: Set<string> } {
  const seeded = new Set<string>();
  if (fresh) {
    for (const d of days) {
      if (d.date >= today) continue; // 今天的照报
      for (const t of d.trades) {
        if (t.exit == null) seeded.add(keyOf(d.date, t));
      }
    }
  }
  const pending: PendingOpen[] = [];
  for (const d of days) {
    for (const t of d.trades) {
      if (t.exit != null || !isFollowAccountTrade(t)) continue; // 仅正式跟单账户的未结仓报开仓
      const key = keyOf(d.date, t);
      if (sent.has(key) || sent.has(legacyKeyOf(d.date, t.id)) || seeded.has(key)) continue;
      pending.push({ day: d.date, trade: t, key });
    }
  }
  return { pending, seeded };
}

/**
 * 扫出未推送的卖出事件（全部结算路径）。
 * 去重键严格按任务书：${开仓日}|${trade.id}——同一笔只报一次，
 * 不管它是 intraday 止损、daily 跳空还是到期结算。
 *
 * fresh=true（首次上线）时把 today 之前已结算的记为已报，today 的补报——
 * 免得上线瞬间把几个月的历史卖出全推一遍。
 */
export function collectPendingExits(
  days: EventDay[],
  sent: ReadonlySet<string>,
  today: string,
  fresh: boolean,
): { pending: PendingExit[]; seeded: Set<string> } {
  const seeded = new Set<string>();
  if (fresh) {
    for (const d of days) {
      for (const t of d.trades) {
        if (t.exit == null) continue;
        // 结算日早于今天的才算历史存量；今天结算的照报。
        if ((t.exitDate ?? d.date) >= today) continue;
        seeded.add(keyOf(d.date, t));
      }
    }
  }
  const pending: PendingExit[] = [];
  for (const d of days) {
    for (const t of d.trades) {
      if (t.exit == null || !isFollowAccountTrade(t)) continue; // 仅正式跟单账户的已结仓报卖出
      const key = keyOf(d.date, t);
      if (sent.has(key) || sent.has(legacyKeyOf(d.date, t.id)) || seeded.has(key)) continue;
      pending.push({ day: d.date, trade: t, key });
    }
  }
  return { pending, seeded };
}

import { roundTripFee } from "./fill-model.ts";

/** 卖出原因的中文标签。老账没有 exitReason → 「已结算」（不反推原因）。 */
export function exitReasonLabel(reason: EventTrade["exitReason"] | undefined): string {
  if (reason === "stop") return "止损";
  if (reason === "target") return "止盈";
  if (reason === "time") return "到期";
  return "已结算";
}

/** 收益率（百分数，保留两位）。已卖出用 exit，不可能为空。 */
export function exitPct(t: EventTrade): number {
  if (!(t.entry > 0) || t.exit == null) return 0;
  // 与账本 netReturn 同口径：扣佣金印花税滑点（fill-model 权威 0.302%/往返）。
  // 这里不引入 netReturn（纯函数模块保持无 IO 依赖），按同一费用率近似：
  // 卖出价/买入价 - 1 - 0.302%。精确值由账本 own rowReturn 展示，这里只是推送摘要。
  const GROSS = (t.exit / t.entry - 1) * 100;
  return Math.round((GROSS - ROUND_TRIP_PCT) * 100) / 100;
}

/**
 * 权威往返成本（%）：从 fill-model.roundTripFee() 派生（10 万本金 = 0.302%）。
 * 2026-12-16：不再手写 0.302 字面量——费率一改这里自动跟着变，不会和账本口径漂移。
 */
export const ROUND_TRIP_PCT = Number((roundTripFee() * 100).toFixed(3));

/** 单只开仓文案。 */
/**
 * 单只开仓文案。
 * 第 3 参数 advise（跟单标记）与第 4 参数 strategyName（带变体的中文名）都是可选的——
 * 老调用方只传前两个参数时行为完全不变（守门测试钉死）。
 */
export function formatOpen(
  p: PendingOpen,
  styleName: (id?: string) => string = (id) => id ?? "未标",
  advise?: (t: EventTrade) => string,
  strategyName?: (style?: string, variant?: string) => string,
): { title: string; body: string } {
  const { day, trade: t } = p;
  const label = strategyName ? strategyName(t.style, t.variant) : `${styleName(t.style)}${t.variant ? `(${t.variant})` : ""}`;
  const tag = advise?.(t);
  const parts = [
    `${t.name} ${t.code ?? ""} · ${label}${t.deepScan ? " · 深扫" : ""}${tag ? ` · [${tag}]` : ""}`.trim(),
    [
      `价格 ${t.entry}`,
      t.stop != null ? `止损 ${t.stop}` : null,
      t.target != null ? `目标 ${t.target}` : null,
      t.hold != null ? `持 ${t.hold} 天` : null,
    ].filter(Boolean).join(" · "),
    t.note ? `说明：${t.note}` : null,
    `开仓日 ${day}`,
  ].filter((x): x is string => x != null);
  return { title: `赤轨开仓 · ${t.name} ${t.entry}`, body: parts.join("\n") };
}

/** 批量开仓文案（同轮多只合并成一条，不刷屏）。 */
export function formatOpensBatch(
  items: PendingOpen[],
  styleName: (id?: string) => string = (id) => id ?? "未标",
  advise?: (t: EventTrade) => string,
  strategyName?: (style?: string, variant?: string) => string,
): { title: string; body: string } {
  const lines = items.map(({ day, trade: t }) => {
    const label = strategyName ? strategyName(t.style, t.variant) : `${styleName(t.style)}${t.variant ? `(${t.variant})` : ""}`;
    const tag = advise?.(t);
    return `🟢 ${t.name} ${t.code ?? ""} @ ${t.entry} · ${label}${tag ? ` · [${tag}]` : ""} · 开仓日 ${day}`;
  });
  return { title: formatOpensBatchTitle(items), body: lines.join("\n") };
}

/** 单只卖出文案：什么时候、什么价、买了/卖了什么、原因、盈亏、结算日。 */
export function formatExit(p: PendingExit, styleName: (id?: string) => string = (id) => id ?? "未标"): { title: string; body: string } {
  const { trade: t } = p;
  const pct = exitPct(t);
  const sign = pct >= 0 ? "+" : "";
  return {
    title: `赤轨卖出 · ${t.name} ${sign}${pct}%`,
    body: [
      `${t.name} ${t.code ?? ""} · ${styleName(t.style)}${t.variant ? `(${t.variant})` : ""}${t.deepScan ? " · 深扫" : ""}`,
      `买入 ${p.day} @ ${t.entry} → 卖出 @ ${t.exit} · ${exitReasonLabel(t.exitReason)}（${t.exitKind === "intraday" ? "盘中" : t.exitKind === "daily" ? "日线" : "方式未记"}）`,
      `盈亏 ${sign}${pct}%（扣费后） · 结算日 ${t.exitDate ?? p.day}`,
    ].join("\n"),
  };
}

/** 批量卖出文案。 */
export function formatExitsBatch(items: PendingExit[], _styleName: (id?: string) => string = (id) => id ?? "未标"): { title: string; body: string } {
  const lines = items.map(({ trade: t }) => {
    const pct = exitPct(t);
    return `🔴 ${t.name} ${t.code ?? ""} @ ${t.exit} · ${exitReasonLabel(t.exitReason)} · ${pct >= 0 ? "+" : ""}${pct}%`;
  });
  return {
    title: `赤轨卖出 · ${items.length} 笔`,
    body: [...lines, "", `结算日 ${items.map((p) => p.trade.exitDate ?? p.day).filter((x, i, a) => a.indexOf(x) === i).join("、")}`].join("\n"),
  };
}
