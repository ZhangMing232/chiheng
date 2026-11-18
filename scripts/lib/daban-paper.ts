/**
 * 打板前向模拟盘的判决规则（纯函数，供 daban-paper.ts 复用 + 单测钉死）。
 *
 * 判决阈值是「防亏完」的关键闸门，改坏了 = 让没赚钱的信号上真钱。
 * 所以单独抽出来，测试锁死，谁动谁知道。
 */

export type PaperTrade = {
  date: string;
  name: string;
  code: string;
  buy: number;
  sell: number;
  net: number; // 扣成本后的净收益 %
};

export type PaperVerdict = {
  passed: boolean;
  trades: number;
  wins: number;
  winRate: number;
  totalNetPct: number;
  reason: string;
};

/** 最小样本数：历史涨停池天数有限，15 笔即可判（太少信不过，太多等不起）。 */
export const MIN_SAMPLES = 15;
/** 胜率阈值：≥55% 才算正期望（低于这个上真钱是送钱）。 */
export const MIN_WIN_RATE = 55;

/**
 * 判赢：样本够 + 累计为正 + 胜率达标，三者全满足才「通过」。
 * 缺任何一条都不通过——宁可保守不通过，也不放一个没验证的信号上真钱。
 */
export function judgePaper(trades: readonly PaperTrade[], finalEquity: number, startEquity = 100_000): PaperVerdict {
  const n = trades.length;
  const wins = trades.filter((t) => t.net > 0).length;
  const winRate = n ? (wins / n) * 100 : 0;
  const totalNetPct = startEquity > 0 ? (finalEquity / startEquity - 1) * 100 : 0;

  if (n < MIN_SAMPLES) {
    return { passed: false, trades: n, wins, winRate, totalNetPct, reason: `样本不足（${n}<${MIN_SAMPLES}），继续攒` };
  }
  if (totalNetPct <= 0) {
    return { passed: false, trades: n, wins, winRate, totalNetPct, reason: "累计收益为负，不赚钱不上真钱" };
  }
  if (winRate < MIN_WIN_RATE) {
    return { passed: false, trades: n, wins, winRate, totalNetPct, reason: `胜率 ${winRate.toFixed(1)}% < ${MIN_WIN_RATE}%，不稳定` };
  }
  return { passed: true, trades: n, wins, winRate, totalNetPct, reason: "样本够 + 累计为正 + 胜率达标" };
}
