/**
 * 绝望底仓因子（2026-12-14，用户「把它变整一个策略」）。
 *
 * 绝望底仓的三个门槛要 K 线才拿得到（near52w / highAge / loRatio），而选股
 * 接口（watchList/quoteOrder）只吃行情快照。解法：每日 15:12 由
 * scripts/build-despair-factors.ts 从 K 线算出快照存 data/despair-factors.json，
 * 读行情的地方用 enrichQuotesWithDespair 把因子挂到 quote.df 上——跟着快照走，
 * 客户端和服务端两侧 quoteOrder 都能读到，不需要页面另开通道。
 *
 * 公式与 backtest.ts 的 buildSlowFactorMaps 逐字一致（250 日窗）：
 *   near52w = c / maxH(250) 、highAge = 距 250 日最高那天的根数 、loRatio = c / minL(250)。
 * 门槛（登记判决值，见 DECISIONS 绝望底仓条目）：near52w ≤ 0.75、highAge ≥ 120、
 * loRatio ≥ 1.03、d60 ∈ [−25, +10]、市值 30~300 亿。
 */
import type { Quote, DespairFac } from "./types.ts";

export type WithDespair = Quote & { df?: DespairFac };

/** 给一批行情挂上绝望底仓因子（node 环境读 data/despair-factors.json；读不到就不挂）。 */
export async function enrichQuotesWithDespair(quotes: WithDespair[]): Promise<void> {
  let factors: Record<string, DespairFac>;
  try {
    const { readFileSync } = await import("node:fs");
    // 和其他模块同口径：优先 CHIHENG_DATA_DIR（测试/多环境），否则相对 cwd 的 data/。
    const dataDir = process.env.CHIHENG_DATA_DIR ?? "data";
    const raw = JSON.parse(readFileSync(`${dataDir}/despair-factors.json`, "utf8")) as {
      factors?: Record<string, DespairFac>;
    };
    factors = raw.factors ?? {};
  } catch {
    return; // 因子文件没生成 = 绝望底仓今天不出票，不硬猜
  }
  for (const q of quotes) {
    const f = factors[q.id];
    if (f) q.df = f;
  }
}
