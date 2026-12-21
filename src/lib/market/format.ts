/**
 * 这个文件是干什么的：
 * 把行情数字收成页面上的文字：涨跌幅、价格、市值、资金。
 *
 * 你需要知道的：
 * 正数是涨（红），负数是跌（绿）。资金按万元进，市值按亿元进。无效或没有就显示「—」。
 */

/** 四舍五入到分（两位小数）。价格、止损、目标价全项目统一用这一份（原 model/strategies/macro 各抄过一份）。 */
export function round2(n: number): number {
  return Math.round(n * 100) / 100;
}

/** 按涨跌给样式类名。正数 text-up（红涨），负数 text-down（绿跌），零或没有是灰色 text-muted。 */
export function toneClass(n: number | null | undefined): string {
  if (n == null || !Number.isFinite(n) || n === 0) return "text-muted";
  return n > 0 ? "text-up" : "text-down";
}

/** 把涨跌幅收成带正负号的百分数，例如 +1.23%。digits 是小数位，默认 2。没有数字就返回「—」。 */
export function signedPct(n: number | null | undefined, digits = 2): string {
  if (n == null || !Number.isFinite(n)) return "—";
  const body = Math.abs(n).toFixed(digits);
  if (n > 0) return `+${body}%`;
  if (n < 0) return `-${body}%`;
  return `${body}%`;
}

/** 把价格收成两位小数。不是正数就返回「—」。 */
export function fmtPrice(n: number): string {
  if (!Number.isFinite(n) || n <= 0) return "—";
  return n.toFixed(2);
}

/** 把市值收成文字。传入单位是亿元。一万亿以上写成「万亿」，一百亿以上取整写成「亿」。 */
export function fmtCap(yi: number): string {
  if (!Number.isFinite(yi) || yi <= 0) return "—";
  if (yi >= 10000) return `${(yi / 10000).toFixed(2)}万亿`;
  if (yi >= 100) return `${Math.round(yi)}亿`;
  return `${yi.toFixed(1)}亿`;
}

/** 把资金收成文字。传入单位是万元。满一亿写成「亿」，满一百万元取整写成「万」。hideZero 为 true 时，0 也显示「—」。 */
export function fmtWan(wan: number, hideZero = false): string {
  if (!Number.isFinite(wan) || (hideZero && wan === 0)) return "—";
  const sign = wan < 0 ? "-" : "";
  const abs = Math.abs(wan);
  if (abs >= 10000) return `${sign}${(abs / 10000).toFixed(2)}亿`;
  if (abs >= 100) return `${sign}${Math.round(abs)}万`;
  return `${sign}${abs.toFixed(1)}万`;
}

/** 普通数字，保留 digits 位小数，默认 2。没有数字，或 hideZero 且为 0 时，返回「—」。 */
export function fmtPlain(n: number | null | undefined, digits = 2, hideZero = false): string {
  if (n == null || !Number.isFinite(n) || (hideZero && n === 0)) return "—";
  return n.toFixed(digits);
}

/** 市盈率、市净率这类倍数。绝对值超过 5000 视为无效，返回「—」。一百以上不留小数。 */
export function fmtMultiple(n: number | null | undefined): string {
  if (n == null || !Number.isFinite(n) || Math.abs(n) > 5000) return "—";
  return n.toFixed(n >= 100 ? 0 : 1);
}

/**
 * 把「快照多久前」说成人话：刚刚 / 30 秒前 / 3 分钟前 / 2 小时前。
 * 差值是负数（系统时间往回跳）时按「刚刚」算，不能说出「-5 秒前」。
 */
export function snapshotAge(ms: number): string {
  const sec = Math.max(0, Math.round(ms / 1000));
  if (sec < 10) return "刚刚";
  if (sec < 60) return `${sec} 秒前`;
  const min = Math.round(sec / 60);
  if (min < 60) return `${min} 分钟前`;
  return `${Math.round(min / 60)} 小时前`;
}

/**
 * 绝对时间戳 → 「多久之前」。和 snapshotAge 的区别：这里传**时间戳**，函数自己算差值。
 * 2026-11-07 /settings 曾把 recorder.at 直接塞给 snapshotAge(ms)，算出
 * 「498351 小时前」（约 57 年）。UI 一律用这个函数，别再自己减错。
 * now 必须由 loader / queryFn 下发（SSR 与 hydration 共用同一时刻），不许在 render 里取。
 */
export function snapshotAgeSince(at: number | null | undefined, now: number): string | null {
  if (at == null || !Number.isFinite(at)) return null;
  return snapshotAge(now - at);
}

/**
 * 金额（元）。带千分位，超过一万时缩写成「万」，中文盯盘习惯。
 * 超过一亿缩写成「亿」。小数位给的是「万元」口径下的两位——调用方自己决定传什么。
 */
export function fmtMoney(value: number | null | undefined): string {
  if (value == null || !Number.isFinite(value)) return "—";
  const abs = Math.abs(value);
  if (abs >= 1e8) return `${(value / 1e8).toFixed(2)} 亿`;
  if (abs >= 1e4) return `${(value / 1e4).toFixed(2)} 万`;
  return value.toLocaleString("zh-CN", { maximumFractionDigits: 2 });
}

/**
 * AI 与任务账本的绝对时间统一显示为上海时间。
 * 入参是 ISO 时间或毫秒时间戳；无效值返回「—」，避免裸切 ISO 字符串把 UTC 当本地时间。
 */
export function formatShanghaiDateTime(value: string | number): string {
  const date = typeof value === "number" ? new Date(value) : new Date(value);
  if (!Number.isFinite(date.getTime())) return "—";
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: "Asia/Shanghai",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  }).formatToParts(date);
  const get = (type: Intl.DateTimeFormatPartTypes) => parts.find((part) => part.type === type)?.value ?? "";
  return `${get("year")}-${get("month")}-${get("day")} ${get("hour")}:${get("minute")}`;
}
