import { channelOf, type Channel } from "./trade-channel.ts";

/**
 * 统一策略视图：一个账本，多种策略（2026-12-11 用户口径）。
 *
 * 用户的逻辑：**一本账本，多种策略平级**。
 * `value-stop10`（低估值·止损放宽）是**独立策略**，不是「低估值」的附属品；
 * `rebound-hold12`（中期反转·持12天）也是独立策略，不挂在中期反转名下。
 * 所以这里**不建父子层级**——21 个策略各占一行，各有各的选股规则、参数、战绩。
 *
 * 策略 id 怎么取（与账本字段一一对应，不新造）：
 *   有 variant → variant 本身就是策略 id（challengers.json 的 id 与之同名）
 *   无 variant → style（母策略的原版参数，本身就是一个策略）
 *   前瞻腿    → variant="foresight"
 *
 * 口径全部复用账本已有字段，不重新计算收益（收益率走 rowReturn）。
 */

/** 六位数字代码，去掉 sh/sz 前缀。 */
export function sixOf(code: string | null | undefined): string {
  return (code ?? "").replace(/^[a-z]+/i, "");
}

/** 账本一笔的宽松形状（PaperTrade 之外的字段也读）。 */
export type BookTradeShape = {
  id?: string;
  code?: string;
  name?: string;
  entry?: number;
  exit?: number | null;
  exitDate?: string | null;
  style?: string;
  variant?: string | null;
  deepScan?: boolean | null;
  hold?: number;
  strategyId?: string | null;
  strategyName?: string;
};

/** challengers.json 里一个变体的定义（参数来源）。 */
export type VariantDef = {
  id: string;
  style: string;
  name?: string;
  status?: string;
  holdDays?: number;
  stopPct?: number;
  targetPct?: number;
  note?: string;
};

/** 母策略的中文名。 */
const STYLE_NAME: Record<string, string> = {
  value: "低估值",
  rebound: "中期反转",
  trend: "趋势回踩",
  breakout: "放量突破",
  early: "启动前期",
  relay: "题材补涨",
};

export function styleNameOf(style: string): string {
  return STYLE_NAME[style] ?? style;
}

/**
 * 一笔账的策略显示名——**变体是独立策略，必须显示变体自己的名字**。
 *
 * 2026-12-11 用户：「变体就是新策略」「记录上的股票后面的策略名字也要改掉」。
 * 以前所有展示点都按 style 显示母策略名，于是 value-stop10 的票被标成「低估值」，
 * 跟真·低估值混在一起——但它们是两个策略，战绩完全不同。
 *
 * 取名优先级：
 *   1. 前瞻腿（variant=foresight）→ 「前瞻验证」
 *   2. 变体 → challengers.json 的中文名（如「低估值·止损放宽」）
 *   3. 变体但 challengers.json 里没登记 → 「母策略名·变体id」
 *   4. 母策略（无 variant）→ 母策略中文名
 *
 * @param t         账本一笔（要 style / variant）
 * @param variants  challengers.json 的 list；不传就退化成「母策略名·变体id」
 */
export function strategyNameOf(
  t: Pick<BookTradeShape, "style" | "variant" | "strategyId" | "strategyName">,
  variants: VariantDef[] = [],
): string {
  if (t.strategyName) return t.strategyName;
  const id = strategyIdOf(t);
  if (id === "foresight") return "前瞻验证";
  const def = variants.find((v) => v.id === id);
  if (def?.name) return def.name;
  if (t.variant) return `${styleNameOf(t.style ?? "")}·${t.variant}`;
  return styleNameOf(id);
}

/**
 * 一笔账的策略 id。
 * 有 variant 就是那个变体（独立策略），没有就是母策略原版。
 */
export function strategyIdOf(t: Pick<BookTradeShape, "style" | "variant" | "strategyId">): string {
  return t.strategyId || t.variant || t.style || "未标";
}

/** 变体的参数摘要，如「持12天 / 止损7%」。 */
export function paramsOf(v: VariantDef): string {
  const parts: string[] = [];
  if (v.holdDays != null) parts.push(`持${v.holdDays}天`);
  if (v.stopPct != null) parts.push(`止损${v.stopPct}%`);
  if (v.targetPct != null) parts.push(`目标${v.targetPct}%`);
  return parts.join(" / ");
}

/** 一个策略在账本里的全貌。 */
export type StrategyStat = {
  id: string;
  /** 给人看的策略名。变体优先用 challengers.json 的中文名，没有就用「母策略·id」。 */
  name: string;
  /** 选股规则出处：变体是 challengers.json，母策略是策略本身。 */
  origin: "变体" | "原版" | "策略版本";
  /** 建仓通道（唯一权威 trade-channel.channelOf）——与全量台账的分通道展示一致。 */
  channel: Channel;
  /** 改了什么参数。 */
  params: string;
  /** challengers.json 的 status（running/rejected/…）；原版为空。 */
  status: string;
  /** 变体的设计说明（challengers.json 的 note）。 */
  note: string;
  /** 累计笔数。 */
  n: number;
  /** 已平仓笔数。 */
  closed: number;
  /** 未平仓笔数。 */
  holding: number;
  /** 胜率（已平仓里赚钱的占比，0~1）。没平仓就是 null。 */
  winRate: number | null;
  /** 累计收益（已平仓每笔收益率相加，小数）。 */
  cumRet: number | null;
  /** 平均每笔收益（小数）。 */
  avgRet: number | null;
  /** 最近一笔的日期。 */
  lastDay: string;
};

export type BookDay = { date: string; trades: BookTradeShape[] };

/** 收益率口径：已卖扣费（netReturn），未平仓按现价算毛浮动——与持仓页完全一致。 */
export type ReturnFn = (entry: number, exit: number | null, price: number | null) => number | null;

/**
 * 把账本按策略汇总成一张榜。
 *
 * @param days        账本全部天
 * @param variants    challengers.json 的变体定义（提供中文名和参数）
 * @param retFn       收益率函数，传 lib/market/positions 的 rowReturn 保持口径统一
 * @param priceById   现价（给未平仓算浮动收益）
 */
export function buildStrategyBoard(
  days: BookDay[],
  variants: VariantDef[],
  retFn: ReturnFn,
  _priceById: Map<string, number> = new Map(),
): StrategyStat[] {
  const defById = new Map(variants.map((v) => [v.id, v]));
  const acc = new Map<string, {
      n: number; closed: number; holding: number; wins: number; cumRet: number; lastDay: string; style: string; channel: Channel; name?: string; isGenome: boolean;
  }>();

  for (const day of days) {
    for (const t of day.trades) {
      const id = strategyIdOf(t);
      let a = acc.get(id);
      if (!a) {
        a = { n: 0, closed: 0, holding: 0, wins: 0, cumRet: 0, lastDay: "", style: t.style ?? "", channel: channelOf(t), name: t.strategyName, isGenome: Boolean(t.strategyId) };
        acc.set(id, a);
      }
      a.n++;
      if (day.date > a.lastDay) a.lastDay = day.date;
      if (t.exit == null) {
        a.holding++;
        continue;
      }
      if (typeof t.entry !== "number" || typeof t.exit !== "number") continue;
      const r = retFn(t.entry, t.exit, null);
      if (r == null) continue;
      a.closed++;
      a.cumRet += r;
      if (r > 0) a.wins++;
    }
  }

  const out: StrategyStat[] = [];
  for (const [id, a] of acc) {
    const def = defById.get(id);
    const isVariant = def != null;
    // 名字口径：
    //   有登记 → challengers.json 的中文名
    //   前瞻腿 → 「前瞻验证」
    //   母策略（无 variant）→ style 的中文名
    //   未登记的变体 → 「母策略名·变体id」，用账本里记的 style 而不是猜 id 前缀
    const isPlainStyle = a.style === id;
    const fallbackName =
      id === "foresight"
        ? "前瞻验证"
        : isPlainStyle
          ? styleNameOf(id)
          : `${styleNameOf(a.style)}·${id}`;
    out.push({
      id,
      name: a.name ?? def?.name ?? fallbackName,
      origin: a.isGenome ? "策略版本" : isVariant ? "变体" : "原版",
      channel: a.channel,
      params: def ? paramsOf(def) : "",
      status: def?.status ?? "",
      note: def?.note ?? "",
      n: a.n,
      closed: a.closed,
      holding: a.holding,
      winRate: a.closed > 0 ? a.wins / a.closed : null,
      cumRet: a.closed > 0 ? a.cumRet : null,
      avgRet: a.closed > 0 ? a.cumRet / a.closed : null,
      lastDay: a.lastDay,
    });
  }
  // 默认按累计收益高的在前（赚钱的排上面），没平仓的沉底。
  return out.sort((x, y) => (y.cumRet ?? -Infinity) - (x.cumRet ?? -Infinity));
}

/** 账本整体合计——「一个账本」的总账。 */
export function bookTotal(days: BookDay[], retFn: ReturnFn) {
  let n = 0;
  let closed = 0;
  let holding = 0;
  let wins = 0;
  let cumRet = 0;
  for (const day of days) {
    for (const t of day.trades) {
      n++;
      if (t.exit == null) {
        holding++;
        continue;
      }
      if (typeof t.entry !== "number" || typeof t.exit !== "number") continue;
      const r = retFn(t.entry, t.exit, null);
      if (r == null) continue;
      closed++;
      cumRet += r;
      if (r > 0) wins++;
    }
  }
  return {
    n,
    closed,
    holding,
    winRate: closed > 0 ? wins / closed : null,
    cumRet: closed > 0 ? cumRet : null,
  };
}
