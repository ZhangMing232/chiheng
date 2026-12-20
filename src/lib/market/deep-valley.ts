/**
 * 深谷 MA5 盘中触及规则的唯一实现。
 *
 * 回测和盘后观察单共用这里的周线确认、滚动历史高点和次日限价触发口径。
 * 周线只在该周最后一个交易日收盘后确认；日线 MA5 只用执行日前已经收盘的五根。
 */
import { isTradingDay } from "./session.ts";
import { KDJ_DEFAULT, kdj, type Bar, type KdjParams, type KdjPoint } from "./kdj-macd.ts";

/** Bump whenever a rule change creates a new strategy identity. */
export const DEEP_VALLEY_RULE_VERSION = "deep-valley-ma5-v1";

/**
 * 深谷 MA5 v3 · H4「周线确认后等日线收盘站上 MA5 再挂单」的规则身份。
 * 预登记：design/深谷MA5-v3-预登记-2026-12-20.md。不覆盖 v1 身份，v1 仍用 DEEP_VALLEY_RULE_VERSION。
 */
export const DEEP_VALLEY_V3_RULE_VERSION = "deep-valley-ma5-v3-reclaim";

export type DeepValleyOptions = {
  dropPct?: number;
  jLow?: number;
  weeklyMode?: "turn" | "cross";
  kdj?: KdjParams;
  touchTolerancePct?: number;
  /** Historical high before the loaded price window, already in the same adjusted price basis. */
  priorHigh?: number;
};

export type DeepValleySetup = {
  stableDate: string;
  dropPct: number;
  weeklyJ: number;
};

export type DeepValleySignal = DeepValleySetup & {
  /** 收盘后观察到信号的日期；下一交易日才允许触发。 */
  asOfDate: string;
  /** 限价上限，执行日盘中现价到达或低于此价才记纸面成交。 */
  triggerPrice: number;
  /** 该信号首次可交易的日期。 */
  validFor: string;
};

const isoDate = (value: string): string => value.slice(0, 10);

function validBars(input: readonly Bar[]): Bar[] {
  const out: Bar[] = [];
  let previous = "";
  for (const row of input) {
    if (!row || typeof row.date !== "string") continue;
    const date = isoDate(row.date);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) continue;
    if (!(row.c > 0) || !(row.h > 0) || !(row.l > 0)) continue;
    // K 线乱序或重复时拒绝整条序列；排序后继续会掩盖数据问题。
    if (date <= previous) return [];
    previous = date;
    out.push({ ...row, date });
  }
  return out;
}

function weekKey(date: string): string {
  const day = new Date(`${date}T12:00:00Z`).getUTCDay();
  const offset = day === 0 ? 6 : day - 1;
  const monday = new Date(`${date}T00:00:00Z`);
  monday.setUTCDate(monday.getUTCDate() - offset);
  return monday.toISOString().slice(0, 10);
}

export function nextTradingDate(date: string, maxCalendarDays = 16): string | null {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return null;
  const cursor = new Date(`${date}T00:00:00Z`);
  if (!Number.isFinite(cursor.getTime()) || cursor.toISOString().slice(0, 10) !== date) return null;
  for (let i = 0; i < Math.max(1, Math.min(366, Math.floor(maxCalendarDays))); i += 1) {
    cursor.setUTCDate(cursor.getUTCDate() + 1);
    const candidate = cursor.toISOString().slice(0, 10);
    if (isTradingDay(candidate)) return candidate;
  }
  return null;
}

function isLastTradingSessionOfWeek(date: string): boolean {
  const next = nextTradingDate(date);
  return next != null && weekKey(next) !== weekKey(date);
}

/** 聚合已完成的周线；不把本周未结束的 K 线当作周线确认。 */
export function completedWeeklyBars(input: readonly Bar[]): Bar[] {
  const bars = validBars(input);
  if (bars.length === 0) return [];
  const groups = new Map<string, Bar[]>();
  for (const bar of bars) {
    const key = weekKey(bar.date);
    const group = groups.get(key);
    if (group) group.push(bar);
    else groups.set(key, [bar]);
  }
  const weekly: Bar[] = [];
  for (const group of groups.values()) {
    const last = group[group.length - 1]!;
    if (!isLastTradingSessionOfWeek(last.date)) continue;
    weekly.push({
      date: last.date,
      c: last.c,
      o: group[0]!.o,
      h: Math.max(...group.map((bar) => bar.h)),
      l: Math.min(...group.map((bar) => bar.l)),
    });
  }
  return weekly;
}

/**
 * 识别周线深谷确认点。最高价只从序列开头滚动到当前周，之后出现的高点不会改写旧信号。
 * 导出此层以便用确定性 KDJ 序列测试时间口径。
 */
export function deepValleySetupsFromWeekly(
  weekly: readonly Bar[],
  points: readonly (KdjPoint | null)[],
  options: Pick<DeepValleyOptions, "dropPct" | "jLow" | "weeklyMode" | "priorHigh"> = {},
): DeepValleySetup[] {
  const dropFloor = options.dropPct ?? 65;
  const jLow = options.jLow ?? 40;
  const mode = options.weeklyMode ?? "turn";
  const highThrough = new Array<number>(weekly.length);
  let histHigh = Number.isFinite(options.priorHigh) && (options.priorHigh ?? 0) > 0 ? options.priorHigh! : 0;
  for (let i = 0; i < weekly.length; i += 1) {
    histHigh = Math.max(histHigh, weekly[i]!.h);
    highThrough[i] = histHigh;
  }

  const setups: DeepValleySetup[] = [];
  for (let i = 2; i < weekly.length; i += 1) {
    const current = points[i];
    const previous = points[i - 1];
    const twoBack = points[i - 2];
    if (!current || !previous || !twoBack || !(highThrough[i]! > 0)) continue;
    const dropPct = (1 - weekly[i]!.c / highThrough[i]!) * 100;
    if (dropPct < dropFloor) continue;
    const turnedUp = mode === "cross"
      ? current.j >= current.k && current.j >= current.d && previous.j < previous.k && previous.j < previous.d
      : previous.j < jLow && previous.j <= twoBack.j && current.j > previous.j;
    if (!turnedUp) continue;
    setups.push({
      stableDate: isoDate(weekly[i]!.date),
      dropPct,
      weeklyJ: current.j,
    });
  }
  return setups;
}

export function findDeepValleySetups(input: readonly Bar[], options: DeepValleyOptions = {}): DeepValleySetup[] {
  const weekly = completedWeeklyBars(input);
  if (weekly.length < 3) return [];
  const params = options.kdj ?? KDJ_DEFAULT;
  return deepValleySetupsFromWeekly(
    weekly,
    kdj(weekly, params),
    options,
  );
}

/**
 * 当执行日的最低价到达限价时返回触发信息。MA5 只取 executionIndex 之前的五个收盘价。
 * 1% 容差定义为限价上限，成交价由调用方按实际快照/回测撮合规则确定。
 */
export function deepValleyDailyTrigger(
  input: readonly Bar[],
  executionIndex: number,
  touchTolerancePct = 1,
): { movingAverage: number; triggerPrice: number } | null {
  const limit = deepValleyLimitForNextSession(input, executionIndex, touchTolerancePct);
  if (!limit) return null;
  const low = input[executionIndex]!.l;
  if (!(low > 0) || low > limit.triggerPrice) return null;
  return limit;
}

/** Calculate an order from information known at the prior close; never inspect execution-day OHLC. */
export function deepValleyLimitForNextSession(
  input: readonly Bar[],
  executionIndex: number,
  touchTolerancePct = 1,
): { movingAverage: number; triggerPrice: number } | null {
  if (!Number.isInteger(executionIndex) || executionIndex < 5 || executionIndex >= input.length) return null;
  const prior = input.slice(executionIndex - 5, executionIndex);
  if (prior.length !== 5 || prior.some((bar) => !(bar.c > 0))) return null;
  const movingAverage = prior.reduce((sum, bar) => sum + bar.c, 0) / prior.length;
  const triggerPrice = Math.round(movingAverage * (1 + touchTolerancePct / 100) * 100) / 100;
  if (!(movingAverage > 0)) return null;
  return { movingAverage, triggerPrice };
}

/**
 * 为回测生成逐日可知的候选。每一笔候选只依赖 as-of 收盘前的信息；执行日 OHLC 只由
 * 后续撮合器读取。是否消费 setup 由回测持仓/撮合层在候选实际选中且成交后记录。
 */
export function buildDeepValleyBacktestSignals(
  input: readonly Bar[],
  options: DeepValleyOptions = {},
): Map<string, DeepValleySignal> {
  const bars = validBars(input);
  const setups = findDeepValleySetups(bars, options);
  const signals = new Map<string, DeepValleySignal>();
  let nextSetupIndex = 0;
  let currentSetup: DeepValleySetup | undefined;

  for (let asOfIndex = 0; asOfIndex < bars.length - 1; asOfIndex += 1) {
    const asOfDate = bars[asOfIndex]!.date;

    while (setups[nextSetupIndex]?.stableDate && setups[nextSetupIndex]!.stableDate <= asOfDate) {
      currentSetup = setups[nextSetupIndex]!;
      nextSetupIndex += 1;
    }
    if (!currentSetup) continue;

    // The next session comes from the exchange calendar, not from inspecting its OHLC.
    const validFor = nextTradingDate(asOfDate);
    if (!validFor) continue;
    // Calculate MA5 only from bars known at this close. Do not require the next bar to
    // exist in the input: the engine decides later whether the order actually fills.
    const limit = deepValleyLimitForNextSession(bars, asOfIndex + 1, options.touchTolerancePct ?? 1);
    if (!limit) continue;
    signals.set(asOfDate, {
      ...currentSetup,
      asOfDate,
      validFor,
      triggerPrice: limit.triggerPrice,
    });
  }
  return signals;
}

/** 收盘后生成下一交易日限价观察计划；某个周线确认点一旦触发过，就不重复挂单。 */
export function deepValleyPlanForNextSession(
  input: readonly Bar[],
  validFor: string,
  options: DeepValleyOptions = {},
): DeepValleySignal | null {
  const bars = validBars(input);
  if (bars.length < 5 || !/^\d{4}-\d{2}-\d{2}$/.test(validFor)) return null;
  const asOfDate = bars[bars.length - 1]!.date;
  if (nextTradingDate(asOfDate) !== validFor) return null;
  const setups = findDeepValleySetups(bars, options);
  const setup = setups.at(-1);
  if (!setup) return null;
  const stableIndex = bars.findIndex((bar) => bar.date === setup.stableDate);
  if (stableIndex < 0) return null;
  // 当前最新的周线确认若已在历史某日触发过，便不再对同一版本重复生成观察计划。
  for (let i = stableIndex + 1; i < bars.length; i += 1) {
    if (deepValleyDailyTrigger(bars, i, options.touchTolerancePct ?? 1)) return null;
  }
  const movingAverage = bars.slice(-5).reduce((sum, bar) => sum + bar.c, 0) / 5;
  const triggerPrice = Math.round(movingAverage * (1 + (options.touchTolerancePct ?? 1) / 100) * 100) / 100;
  return { ...setup, asOfDate, validFor, triggerPrice };
}

/**
 * 深谷 MA5 v3 · H4：周线确认后，等日线「收盘站上不含当日的前五根收盘均价」再挂次日限价。
 *
 * 预登记定义（design/深谷MA5-v3-预登记-2026-12-20.md，不许事后改）：
 * 1. 周线 setup 确认日 s 之后第一个交易日 t 满足 close(t) > mean(close(t-5)..close(t-1))；
 * 2. 只在 t 收盘生成一条计划，执行日 t+1；
 * 3. 限价沿用 deepValleyLimitForNextSession 口径：round(mean(close(t-4)..close(t)) * 1.01, 2)；
 * 4. 同一周线 setup 只产生一次 H4 确认机会，t+1 没成交即作废，不因后续再次站上 MA5 重复挂单；
 *    新的周线 setup 另算。
 *
 * 返回数组（**每个周线 setup 最多一条**）：不同 setup 可以落在同一个确认日 t，
 * 不能按日期做 Map 键（那会让后一个 setup 静默覆盖前一个）。全部只用 t 收盘及之前的数据。
 */
export function buildDeepValleyV3ReclaimSignals(
  input: readonly Bar[],
  options: DeepValleyOptions = {},
): DeepValleySignal[] {
  const bars = validBars(input);
  const setups = findDeepValleySetups(bars, options);
  return deepValleyReclaimConfirmations(bars, setups, options.touchTolerancePct ?? 1);
}

/**
 * H4 确认层（与周线 setup 识别解耦，便于用确定性 setup 测试时间口径）。
 * 每个 setup：从 s 之后第一个交易日起找首个 close(t) > mean(close(t-5)..close(t-1))，只确认一次。
 */
export function deepValleyReclaimConfirmations(
  bars: readonly Bar[],
  setups: readonly DeepValleySetup[],
  touchTolerancePct = 1,
): DeepValleySignal[] {
  const signals: DeepValleySignal[] = [];
  for (const setup of setups) {
    const stableIndex = bars.findIndex((bar) => bar.date === setup.stableDate);
    if (stableIndex < 0) continue;
    for (let t = Math.max(stableIndex + 1, 5); t < bars.length; t += 1) {
      const prior = bars.slice(t - 5, t);
      if (prior.length !== 5 || prior.some((bar) => !(bar.c > 0))) continue;
      const priorMean = prior.reduce((sum, bar) => sum + bar.c, 0) / 5;
      if (!(bars[t]!.c > priorMean)) continue;
      // t 收盘确认站上 MA5（不含当日的前五根），t+1 才可执行；
      // 限价按 t 收盘可知的五根（t-4..t）算，不看 t+1 的 OHLC。
      const asOfDate = bars[t]!.date;
      const validFor = nextTradingDate(asOfDate);
      if (!validFor) break;
      const lastFive = bars.slice(t - 4, t + 1);
      if (lastFive.length !== 5) break;
      const movingAverage = lastFive.reduce((sum, bar) => sum + bar.c, 0) / 5;
      const triggerPrice = Math.round(movingAverage * (1 + touchTolerancePct / 100) * 100) / 100;
      signals.push({ ...setup, asOfDate, validFor, triggerPrice });
      break; // 同一 setup 只确认一次；t+1 没成交即作废，不因后续再次站上 MA5 重复挂单
    }
  }
  return signals;
}

/** H4 盘后计划：若最新收盘日有确认（可能多个 setup 同日确认，取 stableDate 最新的一条），且 validFor 匹配则返回；否则 null。 */
export function deepValleyV3PlanForNextSession(
  input: readonly Bar[],
  validFor: string,
  options: DeepValleyOptions = {},
): DeepValleySignal | null {
  const bars = validBars(input);
  if (bars.length < 5 || !/^\d{4}-\d{2}-\d{2}$/.test(validFor)) return null;
  const asOfDate = bars[bars.length - 1]!.date;
  if (nextTradingDate(asOfDate) !== validFor) return null;
  const signals = buildDeepValleyV3ReclaimSignals(bars, options);
  const sameDay = signals.filter((sig) => sig.asOfDate === asOfDate && sig.validFor === validFor);
  if (sameDay.length === 0) return null;
  return sameDay.reduce((a, b) => (a.stableDate >= b.stableDate ? a : b));
}

/**
 * H4 成交判定（执行器用）：信号 validFor 那天该股必须真实有 K 线且最低价 ≤ 限价才算成交。
 * **停牌（validFor 无 bar）＝没成交＝作废**，不顺延到复牌日（预登记：「t+1 没成交即作废」）。
 * 只读执行日 OHLC；返回成交价（限价，低开不追价的简单口径由调用方决定——本函数只判"是否触及"）。
 */
export function deepValleyReclaimFilled(
  input: readonly Bar[],
  signal: DeepValleySignal,
): { filled: true; triggerPrice: number } | { filled: false; reason: "no-bar-suspended" | "not-touched" } {
  const bar = input.find((row) => row.date.slice(0, 10) === signal.validFor);
  if (!bar) return { filled: false, reason: "no-bar-suspended" };
  if (!(bar.l > 0) || bar.l > signal.triggerPrice) return { filled: false, reason: "not-touched" };
  return { filled: true, triggerPrice: signal.triggerPrice };
}

