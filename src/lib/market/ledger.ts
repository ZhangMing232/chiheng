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

// 通道分类的唯一权威在 trade-channel.ts（任务书 005-④），这里 re-export 保住老导入路径。
export { channelOf, CHANNEL_ORDER, type Channel } from "./trade-channel.ts";
import { channelOf, type Channel } from "./trade-channel.ts";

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

/** 一个「组合」：谁在选股买股。冠军是策略本身，挑战者是它的实验变体。 */
export type Combo = {
  id: string;
  /** 给人看的全名，如「低估值·止损放宽」。 */
  label: string;
  style: string;
  channel: Channel;
  /** 挑战者的中文名；冠军/前瞻没有就是空。 */
  note: string;
  /** challengers.json 的 status（running / rejected / …）；冠军与前瞻为空。 */
  status: string;
  /** 参数摘要，如「止损10%」。 */
  params: string;
};

/**
 * 组合 id 怎么来：
 *   前瞻腿  → "foresight"
 *   深扫    → variant 本身（深扫总带 variant）
 *   挑战者  → variant（challengers.json 的 id 与 variant 同名）
 *   冠军    → "champion:<style>"（现役策略的原版参数）
 */
export function comboIdOf(t: Pick<PaperTrade, "variant" | "deepScan" | "style" | "strategyId">): string {
  if (t.strategyId) return t.strategyId;
  if (t.variant === "foresight") return "foresight";
  if (t.variant) return t.variant;
  return `champion:${t.style ?? "未标"}`;
}

/** 一行台账：账本原始字段 + 派生维度。 */
export type LedgerRow = {
  key: string;
  day: string;
  id: string;
  code: string;
  name: string;
  strategyId?: string;
  strategyName?: string;
  style: string;
  variant: string;
  channel: Channel;
  /** 这一笔是哪个组合下的单。 */
  combo: string;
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
        strategyId: t.strategyId,
        strategyName: t.strategyName,
        style: t.style ?? "未标",
        variant: t.variant ?? "",
        channel: channelOf(t),
        combo: comboIdOf(t),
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
  /** 组合 id（challengers.json 的 id，或冠军/前瞻的合成 id）。 */
  combo?: string | null;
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
    if (f.combo && r.combo !== f.combo) return false;
    if (f.month && r.day.slice(0, 7) !== f.month) return false;
    if (f.position === "holding" && !r.holding) return false;
    if (f.position === "sold" && r.holding) return false;
    if (f.reason && r.exitReason !== f.reason) return false;
    return true;
  });
}

/** challengers.json 里一个挑战者的形状（调用方从 loader 传进来，这里只读要用到的字段）。 */
export type ChallengerLite = {
  id: string;
  style: string;
  name?: string;
  status?: string;
  holdDays?: number;
  stopPct?: number;
  targetPct?: number;
  note?: string;
};

function paramSummary(c: ChallengerLite): string {
  const parts: string[] = [];
  if (c.holdDays != null) parts.push(`持${c.holdDays}天`);
  if (c.stopPct != null) parts.push(`止损${c.stopPct}%`);
  if (c.targetPct != null) parts.push(`目标${c.targetPct}%`);
  return parts.join(" / ");
}

/**
 * 账本里出现过的组合清单：谁在选股买股。
 *
 * 冠军（现役策略原版参数）没有 challengers.json 条目，按 style 合成一条；
 * 挑战者/深扫按 variant 查 challengers.json 拿中文名和参数；前瞻腿单列一条。
 * 只列**账本里真下过单**的组合——没成交过的实验不在这里占位。
 */
export function buildCombos(rows: LedgerRow[], challengers: ChallengerLite[] = []): Combo[] {
  const byId = new Map(challengers.map((c) => [c.id, c]));
  const seen = new Map<string, Combo>();
  for (const r of rows) {
    if (seen.has(r.combo)) continue;
    if (r.channel === "纸面实验") {
      seen.set(r.combo, {
        id: r.combo,
        label: r.strategyName ?? r.strategyId ?? r.combo,
        style: r.style,
        channel: r.channel,
        note: "策略基因组独立纸面验证",
        status: "",
        params: r.hold == null ? "" : `持${r.hold}天`,
      });
      continue;
    }
    if (r.combo === "foresight") {
      seen.set(r.combo, {
        id: r.combo,
        label: "前瞻验证腿",
        style: r.style,
        channel: "前瞻",
        note: "昨收落档的验证腿，持有 1 天，只记录不建仓",
        status: "",
        params: "持1天",
      });
      continue;
    }
    const chal = byId.get(r.combo);
    if (chal) {
      seen.set(r.combo, {
        id: r.combo,
        label: chal.name ?? `${styleLabel(r.style)}·${r.combo}`,
        style: r.style,
        channel: r.channel,
        note: chal.note ?? "",
        status: chal.status ?? "",
        params: paramSummary(chal),
      });
      continue;
    }
    // 冠军：没有 variant 的才是原版参数。
    // 注意「challengers.json 里查不到」≠ 冠军——可能是登记缺失的变体，
    // 那种情况必须显示成变体（带 id），不能冒充冠军误导人。
    if (r.variant) {
      seen.set(r.combo, {
        id: r.combo,
        label: `${styleLabel(r.style)}·${r.variant}`,
        style: r.style,
        channel: r.channel,
        note: "challengers.json 里没登记这条变体",
        status: "",
        params: "",
      });
      continue;
    }
    seen.set(r.combo, {
      id: r.combo,
      label: `${styleLabel(r.style)}（冠军）`,
      style: r.style,
      channel: r.channel,
      note: "策略原版参数",
      status: "",
      params: "",
    });
  }
  return [...seen.values()];
}

export type LedgerGroupBy = "date" | "channel" | "style" | "combo";

/** 分组：按日期时倒序（新在前），其余按笔数多的在前。组内统一按日期倒序。 */
export function groupLedgerRows(rows: LedgerRow[], by: LedgerGroupBy, combos: Combo[] = []): [string, LedgerRow[]][] {
  const comboLabel = new Map(combos.map((c) => [c.id, c.label]));
  const m = new Map<string, LedgerRow[]>();
  for (const r of rows) {
    const key =
      by === "date"
        ? r.day
        : by === "channel"
          ? r.channel
          : by === "combo"
            ? comboLabel.get(r.combo) ?? r.combo
            : styleLabel(r.style);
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
