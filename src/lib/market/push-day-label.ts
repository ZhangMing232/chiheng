/** 竞价审核推送日期说明：候选在前一交易日生成，执行日是本次竞价审核日。 */
export function auctionPushDayLine(
  selectionDay: string,
  executionDay: string,
  auctionVerified: boolean,
): string {
  const status = auctionVerified ? "竞价已核对" : "预演：开盘价代用，非实时竞价";
  return `选股日 ${selectionDay} · 执行日 ${executionDay}（${status}）`;
}

/** 竞价审核标题明确说这是今天的执行计划，避免和隔日观察预测混淆。 */
export function auctionPushTitle(
  tag: string,
  executionDay: string,
  leg: "long" | "short",
  ok: number,
  warn: number,
  skipped = 0,
): string {
  const name = leg === "long" ? "中长线" : "短线";
  if (ok > 0) return `${tag}今日买入计划 · 执行日 ${executionDay} · ${name} · 🟢${ok} 可跟`;
  if (warn > 0) return `${tag}今日观望 · 执行日 ${executionDay} · ${name} · 🟡${warn} 只`;
  if (skipped > 0) return `${tag}今日无可执行计划 · 执行日 ${executionDay} · ${name} · ⚪${skipped} 只待补数据`;
  return `${tag}今日无买入计划 · 执行日 ${executionDay} · ${name}`;
}

/** 竞价买单只有在审核结果属于当日时才可推送，防止旧 reviewed.json 锁死当天 stamp。 */
export function reviewedForExecutionDay(reviewedDay: string, executionDay: string): boolean {
  return reviewedDay === executionDay;
}
