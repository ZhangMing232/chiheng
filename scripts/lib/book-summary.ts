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
};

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

export type BookSummary = {
  /** 账本最新交易日；读不到账本就是空串。 */
  date: string;
  /** 当日新开仓的笔数。 */
  opened: BookTrade[];
  /** 未平仓（持仓）总笔数，跨所有日期。 */
  holdingCount: number;
  /** 当日各通道开了几笔。 */
  byChannel: Record<Channel, number>;
};

/** 读账本，算出「最新交易日当天真下了什么单」。读不到就返回空摘要，不编数。 */
export async function readBookSummary(): Promise<BookSummary> {
  const empty: BookSummary = {
    date: "",
    opened: [],
    holdingCount: 0,
    byChannel: { 现役: 0, 挑战者: 0, 深扫: 0, 前瞻: 0 },
  };
  try {
    const book = await readUserBook<DayShape>(OWNER_ID);
    const days = book.days ?? [];
    if (days.length === 0) return empty;

    // 账本 days 不保证有序，按日期取最新那天。
    const latest = [...days].sort((a, b) => (a.date ?? "").localeCompare(b.date ?? "")).at(-1);
    const opened: BookTrade[] = [];
    let holdingCount = 0;

    for (const d of days) {
      for (const t of d.trades ?? []) {
        if (t.exit == null) holdingCount++;
      }
    }
    for (const t of latest?.trades ?? []) {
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

    return { date: latest?.date ?? "", opened, holdingCount, byChannel };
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
