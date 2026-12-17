/**
 * 统一推送模板（2026-12-17 用户拍板）：挂单推送和开仓推送用同一套格式。
 *
 * 用户诉求：「告诉我哪些能跟、哪些不能，股票名字代码、买入价、卖出价、
 * 大概多久、止损价、是哪个策略选出来的」——一条记录全说清，不再东拼西凑。
 *
 * 一行格式（紧凑，微信里不折成乱麻）：
 *   🟢 [重点跟] 生益科技 600183
 *      └ 策略 中期反转·持12天 · 买63.03 卖79.83(+18%) 止损58.59 · 持12天
 *
 * 设计纪律：
 *   - 纯函数、零 IO，跟单标记由调用方算好传进来（follow-advice）。
 *   - 卖出价 = 止盈目标（target），缺失写「—」，不编。
 *   - 涨幅按买价算（(卖/买-1)*100），给个直观百分比。
 *   - 策略名：变体优先中文名（challengers.name），母策略用 STYLES 中文名，都没有退回 id。
 *   - 两种推送（挂单 plan / 开仓 open）只是前缀不同，主体共用 renderTradeLine。
 */

import type { FollowTag } from "./follow-advice.ts";

export type TradeLine = {
  name: string;
  code: string;
  /** 策略中文名（调用方已从变体中文名 / STYLES / id 解析好）。 */
  strategy: string;
  /** 买入价（挂单价 / 开仓成交价）。 */
  buy: number | null;
  /** 卖出价 = 止盈目标。 */
  sell: number | null;
  /** 止损价。 */
  stop: number | null;
  /** 持有天数。 */
  holdDays: number | null;
  /** 跟单标记（重点跟/稳着跟/别跟/底仓别追/样本少）。 */
  tag: FollowTag;
};

/** 单个价格字段：有值显示两位小数，缺失写「—」。 */
const px = (v: number | null): string => (v != null && Number.isFinite(v) ? v.toFixed(2) : "—");

/** 卖出相对买入的涨幅，如 +18%；买价缺失或卖价缺失就不显示百分比。 */
function sellPct(buy: number | null, sell: number | null): string {
  if (buy == null || sell == null || !(buy > 0)) return "";
  const p = (sell / buy - 1) * 100;
  return `(${p >= 0 ? "+" : ""}${p.toFixed(0)}%)`;
}

/** 跟单标记的方括号，如 [重点跟]。 */
export function tagBracket(tag: FollowTag): string {
  return `[${tag.text}]`;
}

/**
 * 统一的一行格式（两行）：第一行 = 能不能跟 + 名字代码；第二行 = 策略 + 价格/时间。
 */
export function renderTradeLine(t: TradeLine): string {
  const pct = sellPct(t.buy, t.sell);
  const prices = `买${px(t.buy)} 卖${px(t.sell)}${pct} 止损${px(t.stop)}`;
  const hold = t.holdDays != null ? ` · 持${t.holdDays}天` : "";
  return `🟢 ${tagBracket(t.tag)} ${t.name} ${t.code}\n   └ ${t.strategy} · ${prices}${hold}`;
}

/** 批量：每条之间空一行，微信里清楚。 */
export function renderTradeLines(items: TradeLine[]): string {
  return items.map(renderTradeLine).join("\n");
}
