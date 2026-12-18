/**
 * 账本当日成交摘要——推送和页面共用同一份口径。
 *
 * 为什么抽出来（2026-12-11 用户「推送带上账本实际下单，把所有数据打通」）：
 * 推送原本只推「reviewed.json 里 verdict=ok 的候选」，账本却记着四条管道的实际成交
 * （现役/挑战者/深扫/前瞻）。用户看到的推送和持仓页对不上，就是因为两边各说各的。
 *
 * 这里把「账本今天真下了什么单、哪个组合下的」算成一份结构化摘要，
 * 推送直接用它——不再自己另算一套。通道分类走 lib/market/ledger.ts 的 channelOf，
 * 和台账页完全同一个函数。
 */

import { readUserBook, OWNER_ID } from "@/lib/market/book-file";
import { channelOf, styleLabel, type Channel } from "@/lib/market/ledger";
import { isFollowAccountTrade } from "@/lib/market/follow-plan";

/** 账本里一笔的宽松形状（PaperTrade 之外的字段也读）。 */
type TradeShape = {
  id?: string;
  code?: string;
  name?: string;
  entry?: number;
  exit?: number | null;
  style?: string;
  variant?: string | null;
  deepScan?: boolean | null;
  hold?: number;
  /** 2026-12-18：基因组纸面单带 strategyId，属研究轨道，不是用户跟单账户的成交。 */
  strategyId?: string | null;
};

/**
 * 账本摘要的「真实跟单账户」判定复用 follow-plan.isFollowAccountTrade（单一出处）：
 * 基因组纸面单（strategyId）和前瞻观察腿（variant=foresight）不进摘要——
 * 它们写在同一个账本文件里，但属于研究/观察轨道，混进推送会被误当成"系统让我跟的单"。
 * （2026-12-18 要求2/3；判定函数来自 follow-plan，测试在那边。）
 */

type DayShape = { date?: string; trades?: TradeShape[] };

export type BookTrade = {
  code: string;
  name: string;
  entry: number;
  style: string;
  /** 给人看的策略名，如「低估值」。 */
  styleName: string;
  variant: string;
  channel: Channel;
};

export type OpenPos = {
  code: string;
  name: string;
  entry: number;
  /** 开仓日（这笔所在的账本交易日）。 */
  entryDate: string;
  style: string;
  /** 给人看的策略名。 */
  styleName: string;
  variant: string;
};

export type BookSummary = {
  /** 账本最新交易日；读不到账本就是空串。 */
  date: string;
  /** 当日新开仓的笔数。 */
  opened: BookTrade[];
  /** 未平仓（持仓）总笔数，跨所有日期。 */
  holdingCount: number;
  /** 全账本未平仓明细（持仓账本里开仓的股票），按开仓日升序。 */
  open: OpenPos[];
  /** 当日各通道开了几笔。 */
  byChannel: Record<Channel, number>;
};

/** 读账本，算出「最新交易日当天真下了什么单」。读不到就返回空摘要，不编数。 */
export async function readBookSummary(): Promise<BookSummary> {
  const empty: BookSummary = {
    date: "",
    opened: [],
    holdingCount: 0,
    open: [],
    byChannel: { 现役: 0, 挑战者: 0, 深扫: 0, 前瞻: 0 },
  };
  try {
    const book = await readUserBook<DayShape>(OWNER_ID);
    const days = book.days ?? [];
    if (days.length === 0) return empty;

    // 账本 days 不保证有序，按日期取最新那天。
    const latest = [...days].sort((a, b) => (a.date ?? "").localeCompare(b.date ?? "")).at(-1);
    const opened: BookTrade[] = [];
    const open: OpenPos[] = [];
    let holdingCount = 0;

    for (const d of days) {
      for (const t of d.trades ?? []) {
        if (!isFollowAccountTrade(t)) continue; // 纸面单/前瞻腿不进跟单摘要
        if (t.exit != null) continue;
        holdingCount++;
        if (typeof t.entry !== "number") continue;
        // 用户 2026-12-14「推送持仓账本里开仓的股票」：未结持仓逐只列出。
        open.push({
          code: t.code ?? (t.id ? t.id.replace(/^[a-z]+/i, "") : ""),
          name: t.name ?? "",
          entry: t.entry,
          entryDate: d.date ?? "",
          style: t.style ?? "未标",
          styleName: styleLabel(t.style ?? "未标"),
          variant: t.variant ?? "",
        });
      }
    }
    open.sort((a, b) => a.entryDate.localeCompare(b.entryDate));
    for (const t of latest?.trades ?? []) {
      if (!isFollowAccountTrade(t)) continue; // 纸面单/前瞻腿不进跟单摘要
      if (typeof t.entry !== "number") continue;
      const style = t.style ?? "未标";
      opened.push({
        code: t.code ?? (t.id ? t.id.replace(/^[a-z]+/i, "") : ""),
        name: t.name ?? "",
        entry: t.entry,
        style,
        styleName: styleLabel(style),
        variant: t.variant ?? "",
        channel: channelOf({ variant: t.variant, deepScan: t.deepScan }),
      });
    }

    const byChannel: Record<Channel, number> = { 现役: 0, 挑战者: 0, 深扫: 0, 前瞻: 0 };
    for (const t of opened) byChannel[t.channel]++;

    return { date: latest?.date ?? "", opened, holdingCount, open, byChannel };
  } catch {
    return empty;
  }
}

/** 把摘要渲染成推送文本行。空摘要返回空数组——调用方据此决定推不推。 */
export function renderBookLines(s: BookSummary): string[] {
  if (!s.date || s.opened.length === 0) return [];
  const lines: string[] = [];
  lines.push(`【账本实际下单 · ${s.date}】${s.opened.length} 笔`);
  // 按通道分组列，让人一眼看出哪几笔不是现役策略下的。
  for (const ch of ["现役", "挑战者", "深扫", "前瞻"] as Channel[]) {
    const list = s.opened.filter((t) => t.channel === ch);
    if (list.length === 0) continue;
    lines.push(`  ${ch} ${list.length} 笔：${list.map((t) => `${t.name}${t.variant ? `(${t.variant})` : ""}`).join("、")}`);
  }
  lines.push(`  当前持仓 ${s.holdingCount} 笔（含往日未平仓）`);
  return lines;
}

/** 开仓股票名单——持仓账本里开仓的股票逐只列。prices 给了就带现价/盈亏。 */
export function renderOpenLines(s: BookSummary, prices?: Map<string, number>): string[] {
  if (s.open.length === 0) return [];
  const lines: string[] = [];
  lines.push(`【账本开仓 · ${s.open.length} 只】`);
  for (const p of s.open) {
    const px = prices?.get(p.code);
    let pnl = "";
    if (px != null && p.entry > 0) {
      const r = (px / p.entry - 1) * 100;
      pnl = ` · 现 ${px.toFixed(2)} · ${r >= 0 ? "+" : ""}${r.toFixed(1)}%`;
    }
    lines.push(`  ${p.name} ${p.code} · ${p.styleName}${p.variant ? `(${p.variant})` : ""} · ${p.entryDate} 开仓 · 成本 ${p.entry}${pnl}`);
  }
  return lines;
}
