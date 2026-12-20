/**
 * A 股交易规则——单一事实源（2026-11-28 立）。
 *
 * 为什么要有这个文件：
 *   目标和血的教训都指向同一件事——「策略必须严格按 A 股交易规则」。
 *   此前规则散落在 model.ts(涨跌幅)、fill-model.ts(费用)、journal-book.ts(T+1/封死)、
 *   quotes.functions.ts(时段) 等处，口径分裂过（ST 判不出、费用写错），
 *   还出过「盘后买入」这种 A 股根本不存在的假设。
 *   本文件把所有「下单时间 / 成交价 / 涨跌停 / 费用 / T+1 / 手数」硬规则集中写死，
 *   供所有策略、回测、推送引用——不许各自再写一份。
 *
 * 规则来源与复核状态（见 docs/A-SHARE-RULES.md 的详细出处）：
 *   - 上交所/深交所《交易规则》、证监会印花税公告（2023-08-28 减半）
 *   - 动态官网页 web_fetch 抓不到完整文本（搜索接口余额不足），
 *     已按现行公开规则写入，标注需联网复核项。
 *
 * 硬纪律：回测/推送里任何「买入」「卖出」都必须能回答：
 *   ① 这一刻能不能下单（开盘/竞价窗口）？
 *   ② 这个价能不能成交（不是盘后理想价、不是一字板）？
 *   ③ 涨跌幅对不对（板块+ST）？成本扣没扣？
 */

import { shanghaiMinutes as shanghaiMinutesOf } from "./session.ts";

/** 交易日内的时段（上海时间，分钟数 = 时*60+分）。 */
export const SESSIONS = {
  /** 集合竞价：9:15-9:25（9:20-9:25 不可撤单）；9:25 出清价。 */
  CALL_AUCTION_OPEN: { start: 9 * 60 + 15, end: 9 * 60 + 25 },
  /** 早盘连续竞价：9:30-11:30。 */
  MORNING: { start: 9 * 60 + 30, end: 11 * 60 + 30 },
  /** 午盘连续竞价：13:00-15:00（14:57-15:00 为收盘集合竞价）。 */
  AFTERNOON: { start: 13 * 60, end: 15 * 60 },
  /** 收盘集合竞价：14:57-15:00（深市；沪市 14:57-15:00 也是）。 */
  CALL_AUCTION_CLOSE: { start: 14 * 60 + 57, end: 15 * 60 },
  /**
   * 盘后固定价格交易：15:05-15:30（科创板/创业板/主板/ETF 都有）。
   * 按收盘价成交，不计入当日行情成交额。来源：a-stock-data SKILL §2 实测。
   */
  AFTER_HOURS_FIXED_PRICE: { start: 15 * 60 + 5, end: 15 * 60 + 30 },
} as const;

/** 是否处于盘后固定价格交易时段（此期间可按收盘价成交，普通账户需单独委托）。 */
export function inAfterHoursFixedPrice(now = new Date()): boolean {
  const m = shanghaiMinutes(now);
  const s = SESSIONS.AFTER_HOURS_FIXED_PRICE;
  return m >= s.start && m <= s.end;
}

/** 上海时间与 UTC 的差（毫秒）。 */
export const SHANGHAI_OFFSET_MS = 8 * 3600_000;

/**
 * 取当前上海时间的「时*60+分」。
 * 2026-12-16：实现统一走 session.ts 的 shanghaiMinutes（唯一实现），
 * 这里只保留 Date 入参的兼容签名，避免两个同名实现各自漂移。
 */
export function shanghaiMinutes(now = new Date()): number {
  return shanghaiMinutesOf(now.getTime());
}

/** 当前是否处于可以下单的连续竞价时段（9:30-11:30 / 13:00-14:57）。 */
export function inContinuousTrading(now = new Date()): boolean {
  const m = shanghaiMinutes(now);
  return (m >= SESSIONS.MORNING.start && m <= SESSIONS.MORNING.end)
    || (m >= SESSIONS.AFTERNOON.start && m < SESSIONS.CALL_AUCTION_CLOSE.start);
}

/** 当前是否处于集合竞价窗口（9:15-9:25 / 14:57-15:00）。 */
export function inCallAuction(now = new Date()): boolean {
  const m = shanghaiMinutes(now);
  return (m >= SESSIONS.CALL_AUCTION_OPEN.start && m < SESSIONS.CALL_AUCTION_OPEN.end)
    || (m >= SESSIONS.CALL_AUCTION_CLOSE.start && m <= SESSIONS.CALL_AUCTION_CLOSE.end);
}

/**
 * 连续竞价收盘后（15:00 起）——普通账户无法再做连续竞价下单。
 * 例外：15:05-15:30 有盘后固定价格交易（inAfterHoursFixedPrice），但按收盘价成交、
 * 需单独委托，不等于普通的实时下单；夜市委托则是次日，不等于当日成交。
 */
export function isAfterClose(now = new Date()): boolean {
  return shanghaiMinutes(now) >= SESSIONS.AFTERNOON.end;
}

/**
 * 涨跌停幅度（百分数）。与 model.ts 的 boardLimit 同口径，收拢到这里做权威。
 *   - 主板（沪 60x / 深 00x）：10%
 *   - 创业板（300/301）、科创板（688/689）：20%
 *   - 北交所（8/4/92 开头 bj）：30%
 *   - ST / *ST / 退市整理：5%（按名字识别）
 *   - 新股上市前 5 个交易日不设涨跌幅——见 `newStockNoLimit`（数据侧需上市日期）
 */
export type Board = "main" | "chinext" | "star" | "bse" | "other";
export function boardKindOf(id: string): Board {
  const bare = id.replace(/^(sh|sz|bj)/i, "");
  if (id.startsWith("bj") || bare.startsWith("8") || bare.startsWith("4") || bare.startsWith("92")) return "bse";
  if (id.startsWith("sh688") || id.startsWith("sh689")) return "star";
  if (bare.startsWith("300") || bare.startsWith("301")) return "chinext";
  if (bare.startsWith("60") || bare.startsWith("00")) return "main";
  return "other";
}
export function limitPctOf(id: string, name: string): number | null {
  const n = name.toUpperCase();
  if (n.includes("ST") || name.includes("退")) return 5;
  switch (boardKindOf(id)) {
    case "main": return 10;
    case "chinext":
    case "star": return 20;
    case "bse": return 30;
    default: return null;
  }
}

/**
 * 价格笼子（沪深主板/创业/科创连续竞价有效申报范围，2023-02 全面注册制后）：
 *   买入申报价 ≤ 买入基准价 × 102%（或基准价+0.10 元孰低）
 *   卖出申报价 ≥ 卖出基准价 × 98%（或基准价-0.10 元孰高）
 * 基准价 = 即时揭示的最低卖价（买）/最高买价（卖），无则昨收。
 * 收盘集合竞价阶段不适用价格笼子。
 */
export const PRICE_CAGE = {
  buyUpPct: 1.02,
  sellDownPct: 0.98,
  priceBandYuan: 0.10,
  appliesInCallAuction: false,
} as const;

/**
 * 新股与科创板申报规则（写全，即便本系统数据侧暂未接上市日期）。
 *   - 主板/创业/科创新股上市前 5 个交易日不设涨跌幅；北交所新股首日不设、次日起 30%。
 *   - 科创板单笔申报 ≥200 股，可 1 股递增；主板/创业 100 股整数倍。
 * 这些规则需「上市日期」数据才能精确判定；数据接入前，任何套用涨跌幅的行为都要显式确认非新股期。
 */
export const NEW_STOCK_RULES = {
  /** 主板/创业/科创：上市前 5 个交易日不设涨跌幅。 */
  noLimitFirstNDays: 5,
  /** 北交所：仅上市首日不设涨跌幅（次日 30%）。 */
  bseNoLimitFirstDayOnly: true,
  /** 科创板单笔最小申报股数。 */
  starMinQty: 200,
  /** 科创板申报递增单位（可 1 股递增，区别于主板 100 股整手）。 */
  starIncrement: 1,
} as const;

/**
 * 判断某日是否处于「新股无涨跌幅期」（需上市日期）。
 * @param listDate 上市日期 YYYY-MM-DD
 * @param tradeDate 交易日期 YYYY-MM-DD
 * @param board 板块
 * @returns true = 无涨跌幅限制（不应套用 limitPctOf）
 */
export function isNewStockNoLimitPeriod(listDate: string, tradeDate: string, board: Board): boolean {
  if (!listDate || !tradeDate || listDate > tradeDate) return false;
  const d0 = new Date(listDate + "T00:00:00Z").getTime();
  const d1 = new Date(tradeDate + "T00:00:00Z").getTime();
  if (!Number.isFinite(d0) || !Number.isFinite(d1)) return false;
  const elapsedDays = Math.floor((d1 - d0) / 86400_000); // 自然日近似；精确需交易日计数
  if (board === "bse") return elapsedDays === 0; // 北交所仅首日
  return elapsedDays < NEW_STOCK_RULES.noLimitFirstNDays;
}

/** 交易成本（费率，非百分数；每一个都写死口径）。 */
export const COSTS = {
  /** 佣金：万 2.5，最低 5 元，买卖双向。券商可调，这里是保守默认。 */
  commissionRate: 0.00025,
  commissionMinYuan: 5,
  /** 印花税：0.05%（2023-08-28 起减半），仅卖出单边。 */
  stampTaxRate: 0.0005,
  /** 过户费：万 0.1（0.001%），沪深双向（2022-04 起）。 */
  transferFeeRate: 0.00001,
  /** 滑点：单边万 10（估值假设，非实测）。 */
  slippageRate: 0.001,
} as const;

/**
 * 交易状态判定规则（收拢自 fill-status.ts / journal-book.ts 的既有正确实现）。
 * 这些都是「这个价能不能成交」的关键边界，写错就会记假账。
 */
export const FILL_STATUS_RULES = {
  /** 一字板判定容差（元）：开盘价/最低价贴涨停价 ±0.005 内即视为一字。 */
  yiziToleranceYuan: 0.005,
  /** 停牌判定：有快照但全天成交量为 0 → 停牌，买不进也卖不出。 */
  suspendedVolumeZero: true,
  /** 除权除息日跳空容差（百分点）：跌幅超过涨跌停幅度+0.5pp 必是除权，不是跌停。 */
  exRightTolerancePct: 0.5,
  /** 一字涨停买不进；开盘涨停后开板（最低<涨停）可按开盘价成交。 */
  yiziBuyUnfillable: true,
} as const;

/** 判定一字涨停（买不进）：开盘价与最低价都贴在涨停价上。 */
export function isYiziLimitUp(open: number, low: number, limitUpPrice: number): boolean {
  const tol = FILL_STATUS_RULES.yiziToleranceYuan;
  return open >= limitUpPrice - tol && low >= limitUpPrice - tol;
}

/** 判定除权除息跳空（非真实跌停）：跌幅超过跌停幅度+容差。 */
export function isExRightGap(prevClose: number, close: number, limitPctNum: number): boolean {
  if (!(prevClose > 0)) return false;
  const drop = (prevClose - close) / prevClose * 100;
  return drop > limitPctNum + FILL_STATUS_RULES.exRightTolerancePct;
}

/** 一手 = 100 股；买入必须整手，卖出零股须一次性卖完。 */
export const LOT_SIZE = 100;

/**
 * 成交量单位换算规则（数据口径，来自 a-stock-data SKILL.md §1.2 实测 2026-09）。
 * 腾讯/东财日线、分钟线的 volume 字段单位因品种而异，算成交额必须按此换算，
 * 否则成交额会差 10~100 倍，导致以成交额/换手为条件的选股信号全错。
 *   - 科创板股票（688/689）：volume 单位就是「股」（不乘）
 *   - 主板/创业/B股/ETF(含科创ETF 588)/LOF/REITs/指数：1 手 = 100 股/份
 *   - 可转债：1 手 = 10 张
 */
export const VOLUME_UNITS = {
  starStockSharesPerUnit: 1,   // 科创板股票：volume 已是个股数
  standardSharesPerLot: 100,   // 主板/创业/ETF/指数：1手=100
  convertibleNotesPerLot: 10,  // 可转债：1手=10张
} as const;

/**
 * 复权口径规则：成交价、技术指标价和收益价是三种不同用途，不能放进一个无标签数组。
 *   - 实际成交与止盈止损报价使用不复权原始价格。
 *   - 跨除权日计算技术指标时使用来源一致、除权参考价调整后的连续价格。
 *   - 收益统计必须显式处理现金分红与送转；裸收盘价比值会漏企业行动。
 *   - 来源、复权法与量价单位缺失的历史缓存属于 legacy，不能用于来源敏感的复核。
 * 严格缓存通过每根 K 线 `prevClose / 前一根原始 close` 构建连续价格，
 * 同时保存原始 OHLC、成交额和来源元数据；它不覆盖旧缓存。
 */
export const ADJUSTMENT_RULE = {
  executionUse: "unadjusted" as const,
  indicatorUse: "corporate-action-adjusted" as const,
  returnUse: "corporate-action-aware" as const,
  reason: "成交使用原始价；指标与收益用一致来源的企业行动调整序列；无来源标签的缓存不用于复核",
} as const;

/** 把某品种的 volume（行情字段原值）换算成实际股数/张数。 */
export function volumeToShares(volume: number, id: string): number {
  if (!Number.isFinite(volume)) return 0;
  // 科创板股票 688/689（注意：科创ETF 588 不是股票，走 100）
  if (/^(sh688|sh689)/i.test(id)) return volume * VOLUME_UNITS.starStockSharesPerUnit;
  if (/^(sh11|sz12)/i.test(id)) return volume * VOLUME_UNITS.convertibleNotesPerLot; // 可转债
  return volume * VOLUME_UNITS.standardSharesPerLot;
}

/** T+1：当日买入次日才能卖（自然日无关，按交易日计）。 */
export const T_PLUS_1 = true;

/** 计算一笔买卖的往返成本率（占成交额比例，含双边佣金+印花税+过户费+双边滑点）。 */
export function roundTripCostRate(notional: number): number {
  if (!(notional > 0)) return COSTS.commissionRate * 2 + COSTS.transferFeeRate * 2 + COSTS.stampTaxRate + COSTS.slippageRate * 2;
  const commission = Math.max(notional * COSTS.commissionRate, COSTS.commissionMinYuan) / notional;
  return commission * 2 + COSTS.transferFeeRate * 2 + COSTS.stampTaxRate + COSTS.slippageRate * 2;
}

/**
 * 校验一次「拟下单」是否在 A 股规则上可执行。
 * 这是防「盘后买入」「涨停价买不进」「零股买入」的硬闸门。
 */
export type OrderCheck = {
  ok: boolean;
  reasons: string[];
};
export function checkOrder(input: {
  side: "buy" | "sell";
  now: Date;
  price: number;
  qty: number;
  id: string;
  name: string;
  prevClose: number;
  openPrice?: number;
  highPrice?: number;
  lowPrice?: number;
}): OrderCheck {
  const reasons: string[] = [];
  const inAuction = inCallAuction(input.now);
  const inCont = inContinuousTrading(input.now);
  if (!inAuction && !inCont) {
    reasons.push("非交易时段（竞价9:15-9:25/连续9:30-11:30,13:00-14:57/收盘竞价14:57-15:00），普通账户下不了单");
  }
  if (input.side === "buy" && input.qty % LOT_SIZE !== 0) {
    reasons.push(`买入 ${input.qty} 股不是 ${LOT_SIZE} 股整数倍`);
  }
  if (!(input.price > 0)) reasons.push("价格不合法");

  // 价格笼子（2026-12-15 任务书 004；2026-12-16 修方向）：连续竞价阶段买入申报价
  // 不得高于「基准价×102%」与「基准价 + 0.10 元」的**孰高**值，卖出不得低于
  // 「基准价×98%」与「基准价 − 0.10 元」的**孰低**值（沪深交易规则原文）。
  // 原先 min/max 写反，10 元票把上限算成 10.10（应为 10.20），高价股更离谱
  // （100 元票上限只剩 100.10，涨 0.1% 就拒），会误拒合法买单。
  // 基准价权威是最低卖价/最高买价，本系统没有逐笔盘口，退回昨收作基准并在原因里写清。
  // 收盘集合竞价阶段不适用（PRICE_CAGE.appliesInCallAuction=false），竞价时段也不套。
  if (inCont && input.prevClose > 0 && !PRICE_CAGE.appliesInCallAuction) {
    const buyCap = Math.max(input.prevClose * PRICE_CAGE.buyUpPct, input.prevClose + PRICE_CAGE.priceBandYuan);
    const sellFloor = Math.min(input.prevClose * PRICE_CAGE.sellDownPct, input.prevClose - PRICE_CAGE.priceBandYuan);
    if (input.side === "buy" && input.price > buyCap + 0.001) {
      reasons.push(`买价 ${input.price} 超价格笼子上限 ${buyCap.toFixed(2)}（基准=昨收 ${input.prevClose}，连续竞价 ≤102% 或 +0.10 孰高）`);
    }
    if (input.side === "sell" && input.price < sellFloor - 0.001) {
      reasons.push(`卖价 ${input.price} 低于价格笼子下限 ${sellFloor.toFixed(2)}（基准=昨收 ${input.prevClose}，连续竞价 ≥98% 或 -0.10 孰低）`);
    }
  }

  const limit = limitPctOf(input.id, input.name);
  if (limit != null && input.prevClose > 0) {
    const up = Math.round(input.prevClose * (1 + limit / 100) * 100) / 100;
    const down = Math.round(input.prevClose * (1 - limit / 100) * 100) / 100;
    if (input.side === "buy" && input.price > up + 0.001) reasons.push(`买价 ${input.price} 超涨停 ${up}`);
    if (input.side === "sell" && input.price < down - 0.001) reasons.push(`卖价 ${input.price} 低于跌停 ${down}`);
    // 一字板：开盘=最低=涨停，买不进（统一用权威判定函数）
    if (input.openPrice != null && input.lowPrice != null && isYiziLimitUp(input.openPrice, input.lowPrice, up)) {
      if (input.side === "buy") reasons.push("开盘一字涨停，买不进");
    }
  }
  return { ok: reasons.length === 0, reasons };
}

/**
 * 批量过滤「拟推送的买单」——只留下规则上可执行的，并记录被拒原因。
 * 供推送脚本在出信号前过最后一道闸：盘后价、非整手、超涨停、一字板一律挡掉。
 */
export function validateBuySignals<T extends {
  id: string; name: string; code: string; price: number; qty?: number;
}>(signals: readonly T[], now: Date, prevCloseOf?: (s: T) => number | null, opts?: { skipTimeCheck?: boolean }): {
  valid: T[];
  rejected: { signal: T; reasons: string[] }[];
} {
  const valid: T[] = [];
  const rejected: { signal: T; reasons: string[] }[] = [];
  for (const s of signals) {
    const prevClose = prevCloseOf?.(s) ?? null;
    // 拿不到昨收时，超涨停/一字板校验跳过，但时段/整手/价格合法性仍校验
    const r = checkOrder({
      side: "buy", now,
      price: s.price,
      qty: s.qty ?? LOT_SIZE,
      id: s.id, name: s.name,
      prevClose: prevClose ?? s.price, // 无昨收时用现价，超涨停校验自然不会误判
    });
    // skipTimeCheck：推送的是「开盘后执行」的计划，凌晨生成时不做实时时段校验；
    // 其余规则（整手/涨停/一字板/价格）仍全部生效。
    const reasons = opts?.skipTimeCheck ? r.reasons.filter((x) => !x.includes("非交易时段")) : r.reasons;
    if (reasons.length === 0) valid.push(s);
    else rejected.push({ signal: s, reasons });
  }
  return { valid, rejected };
}
