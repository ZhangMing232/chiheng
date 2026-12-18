/**
 * 这个文件是干什么的：
 * 只认上海时间，判断今天是不是交易日、现在是早盘、午休还是尾盘。
 *
 * 你需要知道的：
 * 买入窗口只有两段：9:25 到 9:30，以及 14:40 到 15:00。
 * 次日补涨要等到 14:30 之后才冻结名单，之前看到的价格只是预览。
 * 节假日写在 HOLIDAYS 里，只覆盖到 2027 年。写进去的年份过完后要手工补下一年，
 * 否则假日会被当成交易日，届时会拿着休市前的旧快照记下并不存在的成交。
 * 2027 年的日期是推算的，官方通知发布后需要回来核对。
 */
import type { SessionInfo } from "@/lib/market/types";

// 调度器与页面/脚本共用此表，避免休市口径漂移。
// 2027 年仍沿用原有推算日期，待官方交易所安排核对；本次不改变任何休市日。
import { MARKET_HOLIDAYS as HOLIDAYS } from "./market-holidays.mjs";

/** 周末和 HOLIDAYS 里的日期都不是交易日。weekday 不传就按上海时区自己算。 */
export function isTradingDay(date: string, weekday?: string): boolean {
  if (HOLIDAYS.has(date)) return false;
  if (weekday === "Sat" || weekday === "Sun") return false;
  const day =
    weekday ??
    new Intl.DateTimeFormat("en-US", { timeZone: "Asia/Shanghai", weekday: "short" }).format(
      new Date(`${date}T12:00:00+08:00`),
    );
  return day !== "Sat" && day !== "Sun";
}

/** 最近一个早于给定日期的交易日；支持跨年和节假日，不依赖年份起点。 */
export function previousTradingDay(date: string, maxCalendarDays = 366): string | null {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return null;
  const cursor = new Date(`${date}T00:00:00Z`);
  if (!Number.isFinite(cursor.getTime()) || cursor.toISOString().slice(0, 10) !== date) return null;
  const limit = Math.max(1, Math.min(366, Math.floor(maxCalendarDays)));
  for (let i = 0; i < limit; i += 1) {
    cursor.setUTCDate(cursor.getUTCDate() - 1);
    const candidate = cursor.toISOString().slice(0, 10);
    if (isTradingDay(candidate)) return candidate;
  }
  return null;
}

function shanghaiParts(now: number) {
  const parts = new Intl.DateTimeFormat("en-GB", {
    timeZone: "Asia/Shanghai",
    weekday: "short",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  }).formatToParts(new Date(now));
  const pick = (type: Intl.DateTimeFormatPartTypes) =>
    parts.find((part) => part.type === type)?.value ?? "";
  return {
    weekday: pick("weekday"),
    mins: Number(pick("hour")) * 60 + Number(pick("minute")),
    month: pick("month"),
    day: pick("day"),
  };
}

/** 下一个交易日，写成「9月30日」。用来提示最早哪天能卖。 */
export function nextSessionLabel(now = Date.now()): string {
  let cursor = now + 24 * 60 * 60 * 1000;
  for (let i = 0; i < 16; i += 1) {
    const { weekday, month, day } = shanghaiParts(cursor);
    if (isTradingDay(shanghaiDate(cursor), weekday)) {
      return `${Number(month)}月${Number(day)}日`;
    }
    cursor += 24 * 60 * 60 * 1000;
  }
  return "下一交易日";
}

/** 当前时刻在上海是哪一天，格式 YYYY-MM-DD。不要用电脑本地时区。 */
export function shanghaiDate(now = Date.now()): string {
  return new Intl.DateTimeFormat("en-CA", {
    timeZone: "Asia/Shanghai",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(new Date(now));
}

/** 上海时间的小时（0-23）。定时任务按上海时区判点，不用运行机本地时区。
 *  2026-11-16 补：和 shanghaiDate 同一口径，避免跨时区部署错点。 */
export function shanghaiHour(now = Date.now()): number {
  const s = new Intl.DateTimeFormat("en-GB", {
    timeZone: "Asia/Shanghai",
    hour: "2-digit",
    hourCycle: "h23",
  }).format(new Date(now));
  return Number(s);
}

/** 上海时间当天的分钟数（0~1439）。与 shanghaiDate/shanghaiHour 同一口径，
 *  用于把「10:30 这种分钟级窗口」钉死在上海时区，不受主机时区漂移影响。 */
export function shanghaiMinutes(now = Date.now()): number {
  const parts = new Intl.DateTimeFormat("en-GB", {
    timeZone: "Asia/Shanghai",
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  }).formatToParts(new Date(now));
  const h = Number(parts.find((p) => p.type === "hour")?.value ?? 0);
  const m = Number(parts.find((p) => p.type === "minute")?.value ?? 0);
  return h * 60 + m;
}

function entryOf(date: string, weekday: string, mins: number): "none" | "open" | "close" {
  if (!isTradingDay(date, weekday)) return "none";
  if (mins >= 9 * 60 + 25 && mins <= 9 * 60 + 30) return "open";
  if (mins >= 14 * 60 + 40 && mins < 15 * 60) return "close";
  return "none";
}

/**
 * 从现在起再过这么多个交易日，是几月几日。
 * 已经收盘或本来就是周末，先跳到下一个交易日再开始数。
 */
export function exitAfterSessions(sessions: number, now = Date.now()): string {
  const target = Math.max(1, Math.round(sessions));
  const start = shanghaiParts(now);
  const weekend = !isTradingDay(shanghaiDate(now), start.weekday);
  let cursor = now;
  if (weekend || start.mins >= 15 * 60) {
    for (let i = 0; i < 12; i += 1) {
      cursor += 24 * 60 * 60 * 1000;
      const part = shanghaiParts(cursor);
      if (isTradingDay(shanghaiDate(cursor), part.weekday)) break;
    }
  }
  let counted = 0;
  for (let i = 0; i < 400 && counted < target; i += 1) {
    cursor += 24 * 60 * 60 * 1000;
    const part = shanghaiParts(cursor);
    if (!isTradingDay(shanghaiDate(cursor), part.weekday)) continue;
    counted += 1;
    if (counted === target) return `${Number(part.month)}月${Number(part.day)}日`;
  }
  return "更晚的交易日";
}

/**
 * 今天这根日线什么时候算定型（写法：距 0 点多少分钟）。
 *
 * A 股 15:00 收盘集合竞价结束、收盘价在那一刻才产生，所以 **15:00 之后拿当天收盘价
 * 记账是合规的**——尾盘卖出就是这个价，不用等到第二天。但行情接口把今天这根写进日线
 * 有几分钟延迟：15:00 整读到的「收盘价」经常还是 14:5x 的现价。
 *
 * 2026-10-28 查账实测：10 笔已平仓就是拿这种没定型的价结的，偏差 1.05%~10.02%，
 * 最典型 sh688141 杰华特账上按盘中 73.89 记成「到期卖出」，而当天收盘 71.51 其实
 * 已跌破止损——结算早一个下午，退出原因就从「到期」变成「止损」。
 *
 * 所以留 5 分钟缓冲：宁可晚 5 分钟结，不拿盘中价冒充收盘价。
 */
export const DAY_BAR_READY_MINUTES = 15 * 60 + 5;

/**
 * 现在能不能把「今天」这根日线当成定型的收盘价用。
 *
 * 休市日恒为 true——今天本来就没有这根 K 线，谈不上定型不定型。
 * 注意这不是「能不能交易」的判断：盘中当然能交易，只是不能用「今天的收盘价」。
 */
export function dayBarReady(now = Date.now()): boolean {
  const { weekday, mins } = shanghaiParts(now);
  if (!isTradingDay(shanghaiDate(now), weekday)) return true;
  return mins >= DAY_BAR_READY_MINUTES;
}

/** 把「现在」翻译成页面上那一行状态：未开盘、集合竞价、交易中、午间休市、尾盘、已收盘。 */export function sessionPhase(now = Date.now()): SessionInfo {
  const { weekday, mins } = shanghaiParts(now);
  const nextSell = nextSessionLabel(now);
  const date = shanghaiDate(now);
  const holiday = !isTradingDay(date, weekday);
  const sealed = !holiday && mins >= 15 * 60;
  // 两个窗口都必须有上界（< 15:00）：原先只写下限，15:00 收盘后到 23:59 仍是 true，
  // 导致 record-journal 在收盘后每分钟按「盘中/尾盘」强制全量拉行情、网页端收盘后
  // 仍把当日记成 provisional。收盘后的状态由 sealed 表达，不再复用这两个开关。
  const matching = !holiday && ((mins >= 9 * 60 + 30 && mins < 11 * 60 + 30) || (mins >= 13 * 60 && mins < 15 * 60));
  const tailHalf = !holiday && mins >= 14 * 60 + 30 && mins < 15 * 60;
  const entry = entryOf(date, weekday, mins);
  const tail = entry === "close";
  const base = { nextSell, date, sealed, entry, tail, matching, tailHalf };
  if (holiday) {
    return { ...base, phase: "closed", label: weekday === "Sat" || weekday === "Sun" ? "周末休市" : "节假日休市", open: false };
  }
  if (mins < 9 * 60 + 15) return { ...base, phase: "pre", label: "未开盘", open: false };
  if (mins < 9 * 60 + 25) return { ...base, phase: "auction", label: "集合竞价", open: true };
  if (mins <= 9 * 60 + 30) return { ...base, phase: "auction", label: "早盘买入时段", open: true };
  if (mins < 11 * 60 + 30) return { ...base, phase: "morning", label: "交易中", open: true };
  if (mins < 13 * 60) return { ...base, phase: "lunch", label: "午间休市", open: false };
  if (mins < 14 * 60 + 40) return { ...base, phase: "afternoon", label: "交易中", open: true };
  if (mins < 15 * 60) return { ...base, phase: "afternoon", label: "尾盘买入时段", open: true };
  return { ...base, phase: "closed", label: "已收盘", open: false };
}

/** 把毫秒时间戳收成上海时间的「时:分」。传 null 时返回空串（数据还没到，不编时刻）。 */
export function formatClock(ms: number | null | undefined): string {
  if (ms == null || !Number.isFinite(ms)) return "";
  return new Intl.DateTimeFormat("zh-CN", {
    timeZone: "Asia/Shanghai",
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  }).format(new Date(ms));
}
