/**
 * 交易通道分类的唯一权威（任务书 005-④）：同一事实只有一个口径。
 *
 * 原来 hub 按 strategyId 归战绩、ledger 按 channelOf 分通道，同一笔 deepScan 交易
 * 在两处显示不同来源，用户对不上。现在两边都从本模块 import channelOf。
 *
 * 通道 = 这一笔走的建仓管道；策略 = 这一笔用的参数组合。两个维度正交：
 *   现役 = 策略原版参数直接建仓
 *   挑战者 = 赛马变体（有 variant）
 *   深扫 = 挑战者在主名单被占满时从扩展名单扫出来的（variant + deepScan）
 *   前瞻 = 昨收落档的验证腿（variant=foresight）
 */

export type Channel = "现役" | "挑战者" | "深扫" | "前瞻" | "纸面实验";
export const CHANNEL_ORDER: Channel[] = ["现役", "挑战者", "深扫", "前瞻", "纸面实验"];

export function channelOf(t: { variant?: string | null; deepScan?: boolean | null; strategyId?: string | null }): Channel {
  if (t.strategyId) return "纸面实验";
  if (t.variant === "foresight") return "前瞻";
  if (t.deepScan) return "深扫";
  if (t.variant) return "挑战者";
  return "现役";
}
