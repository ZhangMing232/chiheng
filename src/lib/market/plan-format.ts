/**
 * 推送里的「策略计划单」文案（任务书 006 追加）。
 *
 * 事故：push-buys 原来把 `auctionPrice`（竞价审核价）标成「挂」，
 * 而策略执行用的是 `buyPrice`（策略计划价 = quoteOrder 的 buy）——用户看到的数字
 * 和账本执行的数字不是一套。现在统一：**挂单/止损/目标/持有期一律用策略计划价**
 * （buyPrice/stop/target/holdDays），竞价审核价若仍需展示，明确标注「竞价审核价」另列。
 *
 * 纯函数、零 IO，单测钉死「计划价与竞价价不许混叫挂」。
 */

export type PlanSignal = {
  name: string;
  code: string;
  strategy?: string;
  /** 策略计划价（quoteOrder 的 buy = 昨收限价）。 */
  buyPrice?: number | null;
  stop?: number | null;
  target?: number | null;
  holdDays?: number | null;
  /** 9:26 竞价审核价（只做审核参考，不是执行价）。 */
  auctionPrice?: number | null;
  auctionGap?: number | null;
};

/** 一行「策略计划单」。计划价缺失时明确写「计划价缺失」，不许拿竞价价顶替。 */
export function formatPlanLine(s: PlanSignal): string {
  const plan = s.buyPrice != null ? String(s.buyPrice) : "—";
  const stop = s.stop != null ? `止损 ${s.stop}` : "";
  const target = s.target != null ? `目标 ${s.target}` : "";
  const hold = s.holdDays != null ? `持 ${s.holdDays} 天` : "";
  const parts = [`策略计划单 挂 ${plan}`, stop, target, hold].filter(Boolean).join(" · ");
  const auction =
    s.auctionPrice != null
      ? ` · 竞价审核价 ${s.auctionPrice}${s.auctionGap != null ? `(${s.auctionGap > 0 ? "+" : ""}${s.auctionGap.toFixed(2)}%)` : ""}`
      : "";
  return `🟢 ${s.name} ${s.code} | ${parts}${auction}`;
}

/** 给推送头部的一行口径说明（替代旧的「挂单价=竞价出清价」）。 */
export const PLAN_NOTE =
  "注：挂单/止损/目标/持有期均为策略计划价（quoteOrder 单一出处）；竞价审核价仅作审核参考，不是执行价。";

/** 与任务书 003 预期管理衔接的固定句。 */
export const EXPECTATION_NOTE =
  "挂单价是限价等触价，触到才成交；成交瞬间会推『赤轨开仓』（含价格/止损/目标）。";
