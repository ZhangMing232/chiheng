/**
 * 全量台账的纯逻辑：通道分类 + 账本摊平 + 筛选。
 *
 * 为什么单独抽出来（2026-12-11）：
 * ledger-board.tsx 里有 JSX，node --test 跑不了；口径逻辑（哪一笔算「现役」、哪一笔算
 * 「持仓」）必须能被测试钉住，否则页面改版就悄悄改了口径。渲染留给 .tsx，逻辑全在这里。
 *
 * 维度全部来自账本已有字段，不新造数据：
 *   检查方法  ← variant / deepScan 三个标记推出四条互斥管道
 *   策略      ← trade.style
 *   变体      ← trade.variant
 *   日期      ← day.date
 *   已卖/持仓 ← trade.exit == null
 *   卖出原因  ← exitReason（止损 / 到目标 / 到期）
 */

import { rowReturn } from "@/lib/market/positions";
import type { PaperDay, PaperTrade } from "@/lib/paper";

/** 检查方法（通道）：账本里四种互斥来源。 */
export type Channel = "现役" | "挑战者" | "深扫" | "前瞻";

export const CHANNEL_ORDER: Channel[] = ["现役", "挑战者", "深扫", "前瞻"];

/** 从 variant / deepScan 推这一笔走的哪条管道。口径与 record-journal.ts 的建仓入口一一对应。 */
export function channelOf(t: Pick<PaperTrade, "variant" | "deepScan">): Channel {
  if (t.variant === "foresight") return "前瞻";
  if (t.deepScan) return "深扫";
  if (t.variant) return "挑战者";
  return "现役";
}

export const EXIT_REASON_LABEL: Record<string, string> = {
  stop: "止损",
  target: "到目标",
  time: "到期",
};

const STYLE_NAME: Record<string, string> = {
  value: "低估值",
  rebound: "中期反转",
  trend: "趋势回踩",
  breakout: "放量突破",
  early: "启动前期",
  relay: "题材补涨",
};

export function styleLabel(style: string): string {
  return STYLE_NAME[style] ?? style;
}

/** 一行台账：账本原始字段 + 派生维度。 */
export type LedgerRow = {
  key: string;
  day: string;
  id: string;
  code: string;
  name: string;
  style: string;
  variant: string;
  channel: Channel;
  entry: number;
  exit: number | null;
  exitDate: string | null;
  /** 未平仓 = 持仓。 */
  holding: boolean;
  stop?: number;
  target?: number;
  hold?: number;
  exitReason: string;
  exitKind?: string;
  /** 收益率（小数，0.05 = 5%）。未平仓的按现价算，算不出就是 null。 */
  ret: number | null;
  /** 现价（只持仓有）。 */
  price: number | null;
};

/** 卖出原因等字段在账本 JSON 里有、PaperTrade 类型没声明全，调用方按宽松形状传进来。 */
export type LedgerExtra = Record<string, { exitReason?: string; exitKind?: string }>;

/** 把账本摊平成台账行。priceById 给持仓行算浮动收益用。 */
export function buildLedgerRows(
  days: PaperDay[],
  priceById: Map<string, number>,
  extra: LedgerExtra = {},
): LedgerRow[] {
  const rows: LedgerRow[] = [];
  for (const day of days) {
    for (const t of day.trades) {
      const holding = t.exit == null;
      const price = holding ? priceById.get(t.id) ?? null : null;
      const ex = extra[`${day.date}|${t.id}`] ?? {};
      rows.push({
        // key 带 exit：同一只票同一天既买又卖（或多次进出）不能撞成一行。
        key: `${day.date}|${t.id}|${t.exit ?? "open"}`,
        day: day.date,
        id: t.id,
        code: t.code,
        name: t.name,
        style: t.style ?? "未标",
        variant: t.variant ?? "",
        channel: channelOf(t),
        entry: t.entry,
        exit: t.exit,
        exitDate: t.exitDate ?? null,
        holding,
        stop: t.stop,
        target: t.target,
        hold: t.hold,
        exitReason: ex.exitReason ?? "",
        exitKind: ex.exitKind ?? t.exitKind ?? "",
        ret: rowReturn(t.entry, t.exit, price),
        price,
      });
    }
  }
  return rows;
}

export type LedgerFilter = {
  channel?: Channel | null;
  style?: string | null;
  variant?: string | null;
  /** 年月，YYYY-MM。 */
  month?: string | null;
  position?: "all" | "holding" | "sold";
  reason?: string | null;
};

export function filterLedgerRows(rows: LedgerRow[], f: LedgerFilter): LedgerRow[] {
  return rows.filter((r) => {
    if (f.channel && r.channel !== f.channel) return false;
    if (f.style && r.style !== f.style) return false;
    if (f.variant && r.variant !== f.variant) return false;
    if (f.month && r.day.slice(0, 7) !== f.month) return false;
    if (f.position === "holding" && !r.holding) return false;
    if (f.position === "sold" && r.holding) return false;
    if (f.reason && r.exitReason !== f.reason) return false;
    return true;
  });
}

export type LedgerGroupBy = "date" | "channel" | "style";

/** 分组：按日期时倒序（新在前），按通道/策略时按笔数多的在前。组内统一按日期倒序。 */
export function groupLedgerRows(rows: LedgerRow[], by: LedgerGroupBy): [string, LedgerRow[]][] {
  const m = new Map<string, LedgerRow[]>();
  for (const r of rows) {
    const key = by === "date" ? r.day : by === "channel" ? r.channel : styleLabel(r.style);
    const list = m.get(key);
    if (list) list.push(r);
    else m.set(key, [r]);
  }
  const entries = [...m.entries()];
  for (const [, list] of entries) {
    list.sort((a, b) => (a.day === b.day ? a.id.localeCompare(b.id) : a.day < b.day ? 1 : -1));
  }
  entries.sort((a, b) => (by === "date" ? (a[0] < b[0] ? 1 : -1) : b[1].length - a[1].length));
  return entries;
}
