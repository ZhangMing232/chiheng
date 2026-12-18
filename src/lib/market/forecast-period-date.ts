import { isTradingDay, previousTradingDay } from "@/lib/market/session";
export { previousTradingDay } from "@/lib/market/session";

/** A locked forecast is valid only for the next trading session after it was selected. */
export function isPeriodForExecution(
  period: { date: string; nextDate?: string | null },
  executionDate: string,
): boolean {
  const expectedDate = previousTradingDay(executionDate);
  if (!expectedDate || !isTradingDay(executionDate) || period.date !== expectedDate) return false;
  return period.nextDate == null || period.nextDate === executionDate;
}
