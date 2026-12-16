import { strategyIdOf, type BookDay } from "./hub.ts";

/**
 * 与 /today「近 5 个交易日真正在账本开仓」完全同一口径。
 * 只看最近五个有记录的账本日期；challengers 配置只负责名字/参数，不能把策略配置成在跑。
 */
export function runningStrategyIds(days: readonly BookDay[], window = 5): Set<string> {
  const sorted = [...days].sort((a, b) => a.date.localeCompare(b.date));
  const recentDates = new Set(sorted.slice(-window).map((day) => day.date));
  const ids = new Set<string>();
  for (const day of sorted) {
    if (!recentDates.has(day.date)) continue;
    for (const trade of day.trades) ids.add(strategyIdOf(trade));
  }
  return ids;
}
