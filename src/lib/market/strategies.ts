/**
 * 这个文件是干什么的：
 * 各套选股策略。每套自己算买入价、卖出价、止损价，互不混用。
 *
 * 你需要知道的：
 * 每套最多同时拿 10 只。现价打到买入价才算买进，打到卖出价或止损价才算卖出。
 * 涨停不算能买进。买入当天不能卖（T+1），卖出日的判断在 journal-book.ts。
 * 「次日补涨」不在这里算价，它有自己的尾盘逻辑，所以 quoteOrder 对它直接返回空。
 */
import { HOLD_SESSIONS, limitPct, limitTag, planExit, screen, type Scored } from "./model.ts";
import type { EarlyRules } from "./rules.ts";
import type { Quote } from "./types.ts";
import { compileSpecExpr, type SpecQuote } from "./factor-expr.ts";
import { shouldAvoid } from "./lhb-avoid.ts";
import { round2 } from "./format.ts";
import { shanghaiDate } from "./session.ts";

/** 龙虎榜回避过滤器用的「今天」（上海日期，不是 UTC 日期——0~8 点用 UTC 会差一天）。只在 LIVE_AVOID_LHB=1 时生效（实盘路径）。 */
function todayStr(): string {
  return shanghaiDate();
}

/** 各套策略的内部编号。页面上的中文名在 STYLES 里。 */
export type StyleId = "early" | "trend" | "breakout" | "value" | "relay" | "rebound" | "despair";

/**
 * 一只股票在某一套策略下的计划价。
 * buy 买入价，sell 卖出价，stop 止损价，单位都是元。
 * hit 为 true 表示现价已经碰到买入条件，还要再检查没涨停、名额还够，才会记入持仓。
 */
export type Order = Scored & {
  buy: number;
  sell: number;
  stop: number;
  hit: boolean;
};

/** 页面上的各套标签。hint 是给用户看的一句人话，真正的门槛在下面各个函数里。 */
export const STYLES: { id: StyleId; name: string; hint: string }[] = [
  {
    id: "early",
    name: "启动前期",
    hint: "刚转强、还没走远。买入价在当天允许涨幅的中部，现价回到这个价才买。",
  },
  {
    id: "trend",
    name: "趋势回踩",
    hint: "20 日和 60 日已经向上。买入价是昨收，等它回踩到昨收再买，不追当天的高点。",
  },
  {
    id: "breakout",
    name: "放量突破",
    hint: "量比和换手起来，突破昨收上面 2%。现价刚过买入价才买，已经冲远了不追。",
  },
  {
    id: "despair",
    name: "绝望底仓",
    hint: "跌到 52 周低位区、高点在 120 根以前、近 60 日横盘微跌的深跌股，按昨收挂单买，拿满 120 个交易日。止损 10%、目标 25%，两头夹住。这是「熬估值修复」的底仓，不是短线。",
  },
  {
    id: "value",
    name: "低估值",
    // 这句话要和 valueOrder 的实际行为对得上，别写成「按 15 倍折」就完了：
    // 已经不到 15 倍的，折完就是现价，等于按市价买；15 到 18 倍的要等股价
    // 回落到 15 倍才成交（16 倍得跌 6%，18 倍得跌 17%），短线里很少走到。
    hint: "市盈率不超过 18 倍、市净率不超过 2 倍。不到 15 倍的按现价买；15 到 18 倍的要等回落到 15 倍才买得上，盘中很少走到。目标 22 倍、止损 10 倍，两头都夹住。",
  },
  {
    id: "rebound",
    name: "中期反转",
    hint: "60 日里跌得最惨的十只，按现价买，拿满 10 个交易日卖。不设贴身止损——止损会把反弹切短。",
  },
  {
    id: "relay",
    name: "次日补涨",
    hint: "收盘前半小时，在当天最强的三个概念板块里，买还能成交的次强，不买龙头和涨停。下一交易日卖。",
  },
];

/** 把价格四舍五入到分（A 股报价最小是 0.01 元）——统一走 format.ts 的 round2。 */

/**
 * 放量突破的追高上限：现价超过买入价 × 1.015 就不再追。
 * breakoutOrder 和 spec 的 breakout 定价形状共用这一个系数（别各写一份）。
 */
const BREAKOUT_CHASE_CAP = 1.015;

/** 用现价和涨跌幅倒推昨收。涨跌幅是百分比，例如 10 表示涨了 10%。 */
function prevClose(quote: Quote): number | null {
  if (quote.chg == null || !(quote.price > 0)) return null;
  const denom = 1 + quote.chg / 100;
  if (!(denom > 0)) return null;
  return quote.price / denom;
}

/**
 * 这只票现在能不能拿来做计划。
 * 不要：ST、股价低于 4 元、总市值低于 40 亿、已经贴着涨停或跌停（那种价往往买不进或卖不出）。
 */
function tradable(quote: SpecQuote): boolean {
  if (quote.st || quote.price < 4 || quote.chg == null) return false;
  // 市值拿不到 = 没法确认它不是小盘股 → 保守拒绝。null 不是 0（0 会被读成「市值就是 0」）。
  if (quote.cap == null || quote.cap < 40) return false;
  const limit = limitPct(quote);
  if (limit != null && (quote.chg >= limit - 0.3 || quote.chg <= -limit + 0.3)) return false;
  return true;
}

/**
 * 启动前期。门槛在 rules.ts，这里只把「允许涨幅的中间」换成买入价。
 * 现价回到买入价和止损价之间才算 hit，也就是等它回落，不追高。
 */
function earlyOrder(quote: Quote, rules: EarlyRules): Order | null {
  const scored = screen(quote, true, rules);
  const prev = prevClose(quote);
  if (!scored || prev == null) return null;
  const mid = (rules.chgMin + rules.chgMax) / 2;
  const buy = round2(prev * (1 + mid / 100));
  const plan = planExit(buy, quote.d20, rules);
  const stop = Math.min(plan.stop, round2(prev * (1 + rules.chgMin / 100)));
  if (!(stop < buy && buy < plan.target)) return null;
  return {
    ...scored,
    buy,
    sell: plan.target,
    stop,
    hit: quote.price <= buy && quote.price >= stop,
  };
}

/**
 * 趋势回踩。20 日涨了 10% 到 40%，60 日至少涨了 5%，今天在 0 到跌 4% 之间。
 * 买入价就是昨收。止损按 20 日涨幅的四分之一，至少 3%。
 */
function trendOrder(quote: Quote): Order | null {
  const prev = prevClose(quote);
  if (!tradable(quote) || prev == null || quote.d20 == null || quote.d60 == null) return null;
  if (quote.d20 < 10 || quote.d20 > 40 || quote.d60 < 5) return null;
  if (quote.chg == null || quote.chg > 1 || quote.chg < -4) return null;
  if (quote.amount < 5000 || quote.volRatio < 0.8) return null;
  const buy = round2(prev);
  const give = Math.max(3, quote.d20 * 0.25);
  const stop = round2(buy * (1 - give / 100));
  const sell = round2(buy * (1 + Math.max(40 - quote.d20, give) / 100));
  if (!(stop < buy && buy < sell)) return null;
  return {
    score: Math.round(quote.d20),
    reasons: [`20 日 +${quote.d20.toFixed(1)}%，趋势还在`, `60 日 +${quote.d60.toFixed(1)}%`, "回到昨收再买"],
    buy,
    sell,
    stop,
    hit: quote.price <= buy && quote.price >= stop,
  };
}

/**
 * 放量突破。量比至少 1.8，换手至少 2%，成交额至少 8000 万元。
 * 买入价是昨收再往上 2%。现价刚过这个价、还没再冲过 1.5% 才买。止损放在昨收。
 */
function breakoutOrder(quote: Quote): Order | null {
  const prev = prevClose(quote);
  if (!tradable(quote) || prev == null || quote.d5 == null || quote.d20 == null) return null;
  // 量比上限 5（STRATEGY-GEN2 §3.1「排天量」）：超过 5 倍是天量，多半是出货，不接。
  // 回测排天量变体独立过线（t=2.03），与早期版（t=2.57）合并为二代现役口径。
  if (quote.volRatio < 1.8 || quote.volRatio > 5 || quote.turnover < 2 || quote.amount < 8000) return null;
  // 20 日涨幅上限从 20% 收到 10%：回测里更早介入的一批平均单笔从 +0.36%
  // 提到 +0.50%，而且前后半段都为正。已经走远的票不再追。
  if (quote.d5 < 0 || quote.d5 > 8 || quote.d20 < 0 || quote.d20 > 10) return null;
  if (quote.chg == null || quote.chg < 0 || quote.chg > 7) return null;
  const buy = round2(prev * 1.02);
  // 二代第一刀（GEN2 §2.2）：止损从 prev（约 −2%）对齐到回测验证口径 −8%。
  // 早期版 t=2.57 是在 −8% 止损下测出来的，实盘却一直跑 −2%——量比 1.8+ 的票
  // 日内波动远超 2%，浅止损把正常波动当风险砍（归因：滑点止损 64 笔比计划止损
  // 多亏 43%）。执行参数终于等于验证参数。
  const stop = round2(buy * 0.92);
  const sell = round2(buy * (1 + Math.max(20 - quote.d20, 2) / 100));
  if (!(stop < buy && buy < sell)) return null;
  const ceiling = round2(buy * BREAKOUT_CHASE_CAP);
  return {
    score: Math.round(quote.volRatio * 10),
    reasons: [`量比 ${quote.volRatio.toFixed(2)}`, `5 日 +${quote.d5.toFixed(1)}%`, "过昨收 2% 才买"],
    buy,
    sell,
    stop,
    hit: quote.price >= buy && quote.price <= ceiling,
  };
}

/**
 * 低估值。市盈率不超过 18 倍，市净率不超过 2 倍，总市值至少 100 亿。
 * 买入价按市盈率 15 倍折算，卖出价按 22 倍折算，止损按 10 倍折算。
 *
 * 止损和卖出都要夹在合理区间里：一只票市盈率本来就接近 10 倍时，按 10 倍
 * 算出来的止损会紧贴在现价（实测过有只到 -0.1% 的），随便一个波动就被扫掉；
 * 而按 22 倍算出来的目标能到 +114%，短线根本等不到。所以两头都夹住。
 */
function valueOrder(quote: Quote): Order | null {
  if (!tradable(quote) || quote.pe == null || quote.pb == null || quote.pe <= 0 || quote.pb <= 0) return null;
  if (quote.pe > 18 || quote.pb > 2 || quote.cap < 100) return null;
  if (quote.d60 != null && quote.d60 < -25) return null;
  if (quote.amount < 3000) return null;
  // 「按 15 倍买」分两种情形，别只看公式：
  // 已经不到 15 倍的（min(pe,15) === pe），折完还是现价，等于市价单，现价一到就成交；
  // 15 到 18 倍之间的，折完比现价低，要等股价跌到那个位置才成交——
  // 16 倍得跌 6%、18 倍得跌 17%，短线里基本等不到。所以名义门槛 18 倍，
  // 实际能进场的多半是 15 倍以内的那批。
  const buy = round2(quote.price * (Math.min(quote.pe, 15) / quote.pe));
  const entryPe = quote.pe * (buy / quote.price);
  // 目标夹在 +5% ~ +12%，止损夹在 -12% ~ -6%
  const sell = round2(Math.max(Math.min(buy * (22 / entryPe), buy * 1.12), buy * 1.05));
  const stop = round2(Math.min(Math.max(buy * (10 / entryPe), buy * 0.88), buy * 0.94));
  if (!(stop < buy && buy < sell)) return null;
  return {
    score: Math.round(40 - quote.pe),
    // 2026-11-17 修：去掉「按 15 倍买 22 倍卖」——它是低估值策略的固定规则，
    // 每张候选卡都带一遍纯属重复（10 张卡 10 遍）；规则说明在 STYLES 的 hint 和
    // 页头，卡片只留这只票特有的 PE/PB 数字。
    reasons: [`市盈率 ${quote.pe.toFixed(1)} 倍`, `市净率 ${quote.pb.toFixed(2)} 倍`],
    buy,
    sell,
    stop,
    hit: quote.price <= buy && quote.price >= stop,
  };
}

/**
 * 中期反转。60 日里跌得最惨的十只，按现价买，拿满 10 个交易日。
 *
 * **这个口径自己的回测数字**（2026-10-06 补跑，`BT_BUYMODE=spot BT_RSTOP=25 BT_RTARGET=20`，
 * 完整输出和复现命令在 data/backtest/baseline-2026-10-06.txt）：
 *
 *   全区间 2025-09~2026-09   2398 笔  胜率 51%  超额 +0.55%  t=3.10
 *   前半段 2025-09~2026-03   1239 笔  胜率 57%  超额 +1.15%  t=5.35
 *   后半段 2026-03~2026-09   1159 笔  胜率 44%  超额 −0.10%  t=−0.34
 *   换一批不重叠的股票       2399 笔  胜率 50%  超额 +0.53%  t=3.06
 *
 * **前后两段翻脸。** 后半段的 −0.10%、t=−0.34 是「和 0 区分不开」，不是「亏了」
 * ——后半段**没有效应**。换股票仍然成立，所以**是时段的问题不是票的问题**。
 *
 * 这一点特别值得记：限价单口径（买价挂昨收 +3%、高开超 3% 不追）跑出来是
 * 前半段 +1.36% / 后半段 −0.16%。**两种完全不同的买法在同一段时间都失效**，
 * 所以不是「策略细节没调好」，是环境变了。
 *
 * 所以别再叫它「唯一测出阿尔法的一套」——它没通过项目自己定的段一致性检验。
 * 也不要为了让两段同向去调参数：那是过拟合的入口，而且会毁掉一个还没被证伪的信号。
 * 正确做法是等实盘样本，第一批结算在 2026-10-22，实验台会自己给结论。
 *
 * 三个刻意的选择，改之前先看懂：
 * 1. 按现价买，不挂限价单。这套买的就是连续下跌的票，等它回到某个更高价位没有任何道理。
 *    实测挂单价买要亏 2.90%——那是限价单挂在昨收 +3% 上、跳空低开时才拿到的差价。
 *    补跑的 spot 口径显示这个选择是对的：+0.55%（t=3.10）vs 限价单的 +0.63%（t=3.62），
 *    略低但同一量级，不是错的方向。
 * 2. 止损放到 -25%，不是常见的 -5%。**这个选择来自限价单口径的实测**（-8% 止损
 *    把超额从 +1.03% 砍到 -0.02%，止损把反弹切在了前夜）。
 *    但按现价买口径下止损几乎没被触发过——「止损−25%」和「不设止损」两组数字
 *    完全一样（+0.55% / −0.10%）。所以 −25% 现在只是**一根保险丝**，
 *    不是经过验证的参数。真实触发频率要等实盘样本。
 * 3. 拿满 10 天。8 天时因子信号还没走完。
 *
 * 这套买的是连续下跌的票，退市和 ST 的风险明显高于别的策略。tradable 已经挡掉
 * ST、4 元以下、40 亿以下和贴着涨跌停的，但回测的股票池里没有已退市的票，
 * 这部分风险在回测数字里是看不见的，真实结果会比上面的数差。
 */
function reboundOrder(quote: Quote): Order | null {
  if (!tradable(quote) || quote.d60 == null) return null;
  if (quote.amount < 3000) return null;
  const buy = round2(quote.price);
  const stop = round2(buy * 0.75);
  const sell = round2(buy * 1.2);
  if (!(stop < buy && buy < sell)) return null;
  return {
    // d60 越小越优先：跌 40% 的排在跌 10% 的前面
    score: Math.round(-quote.d60),
    reasons: [`60 日 ${quote.d60.toFixed(1)}%`, "跌得多的后面弹得快", "按现价买，拿满 10 天"],
    buy,
    sell,
    stop,
    hit: true,
  };
}

/** 各套策略的固定顺序。页面上的标签就按这个排。 */
// 2026-12-14：despair（绝望底仓）已正式上线（ACTIVE_STYLES 含它），入词表。
// 2026-12-16：由 STYLES 派生，避免两份枚举不同步。
export const STYLE_IDS: StyleId[] = STYLES.map((style) => style.id);
/**
 * 在策略列表里循环（快捷键 ← → 用）。
 *
 * 抽成纯函数是为了能测：内联在组件里的三行代码，按对了没人知道，
 * 按错了（越界/不环回）也只在真机按键时才发现——而沙箱里跑不了浏览器。
 *
 * @param dir -1 往左、+1 往右；到头环回
 * @returns 下一套；列表空或当前项不在表里时返回表里第一项（不是 null，
 *          按键总要有个去处）
 */
export function cycleStyle<T>(order: readonly T[], current: T, dir: -1 | 1): T | null {
  if (order.length === 0) return null;
  const at = order.indexOf(current);
  // 当前项不在表里（典型情况：这个策略下线了，而页面还记着上次的选择）：
  // 不参与环回，直接给第一项。2026-10-28 修——原来靠 `(at+dir+len)%len` 硬算，
  // 表里只有 2 个元素时凑巧落在 0，3 个元素以上往左按就会跳到第二项，
  // 和上面注释承诺的「给第一项」不符。单测用字面量三元素表钉住。
  if (at < 0) return order[0]!;
  const next = order[(at + dir + order.length) % order.length];
  return next ?? order[0]!;
}

/**
 * 真正还会买进账的是这几套。
 *
 * 趋势回踩、启动前期不在名单里：一年无前视回测里扣掉同期全池后是负的
 * （近全池口径 -0.25pp / -0.01pp），留着只会越买越亏，所以只留在页面上看。
 *
 * **中期反转 2026-10-28 下线**，回测与线上两套证据同向，是目前唯一「双证据一致」的否决：
 *   - 近全池回测（BT_SAMPLE=2400，命中 2352 只）全程 2136 笔超额 -0.28pp（t=-1.92）；
 *     只取 2026-09-29 之后的 136 笔是 -4.28pp（t=-11.27，**胜率 4%**）。
 *   - 真账本 17 笔均 -13.02%，同持有期全池基准 -4.81%，超额 -9.61pp。
 *   - 完整对照见 data/backtest/2026-10-28/REPORT.md。
 *   重开要有新证据（新窗口 / 新持有期 / 新选股条件各自跑过三批互换），
 *   不能因为「跌多了该反弹」这种叙事就重开——它亏的正是这句话。
 *
 * 次日补涨 2026-10-06 下线：它从来没被回测过（要板块快照，回测侧拿不到），
 * 每天真金白银下单却没有任何证据说它赚不赚钱。
 *
 * 低估值 2026-11-05 恢复现役（一代判决书里唯一实盘正收益，20 笔 +0.24%，
 * 10-03 裁撤属误伤）。**但它至今没被回测验证过**：回测侧缺历史 PE/PB 日序列
 * （scripts/backtest.ts 顶部三条近似之一）。线上 20 笔 +3.33pp 超额可能只是
 * 单月运气。这是当前最大的证据缺口，别把「唯一在跑」当成「已验证」。
 *
 * **放量突破 2026-11-05 下线**，二代全池新窗口判决没站住：
 *   - 白皮书声明口径 bk4 + −8% 止损：614 笔 +0.15pp，信噪比=+0.43；
 *   - 补上线上漏写的换手率 ≥2% 闸（gen2）：580 笔 **−0.18pp，信噪比=−0.52**，
 *     尾段 −0.55pp。白皮书 §4 自定 |t|≥2 → 触发「回滚条件并记墓碑」。
 *   - 一代口径（−2% 止损）信噪比=−2.00，显著负，回滚参数没有意义。
 *   - 策略闸 10-29 已把它 disabled，实盘早就不建仓；这步只是让代码清单和现实一致。
 *   - 完整判决 data/backtest/2026-11-05/REPORT-GEN2-VERDICT.md，
 *     墓碑见 design/DECISIONS.md。
 *   重开要有新证据（新窗口 / 新条件各自过 |t|≥2，并做独立样本交叉验证），
 *   不能因为「+0.15pp 看着还行」就加回来——那个正值是漏掉换手闸的假象。
 *
 * 结算不依赖这张表：record-journal.ts:723 按 day.trades 遍历，下线策略的
 * 未结持仓照常走到期（breakout 下线时还有 10 笔未平仓）。
 */
/**
 * 2026-11-05 二代判决后的现役清单。
 * 2026-12-28 用户拍板止血：despair 近30天扣费均 −6.07%、超额 −4.54pp（胜率13%）移出 ACTIVE_STYLES 只停新开仓，
 * 存量持仓止损/到期照常结算（结算遍历 day.trades 不依赖本表）。
 */
export const ACTIVE_STYLES: StyleId[] = ["value"];
/**
 * 2026-12-28 用户拍板暂停新开仓的变体（近30天超额跑输母体或无超额）：
 * 只停 record-journal 和 daily-candidates 的新开推荐，不改 challengers.json 判决状态，存量持仓照常结算。
 * rebound-hold12（已 promote，保留观察）和 value 母体不在此列。
 */
export const PAUSED_VARIANTS: ReadonlySet<string> = new Set([
  "value-stop8",
  "value-stop10",
  "value-stop12-t25",
  "trend-stop8",
  "despair-hold90",
  "despair-hold150",
]);
/**
 * 2026-12-28 用户拍板全面止损收敛（小组复算：value 母体 135 笔期望 −0.27%、扣费≈0，
 * 所有正子集都是按结果分组不可事前交易）：暂停 ACTIVE_STYLES 实盘/账本新开仓，
 * 存量持仓止损止盈/到期照常结算。新假设须预登记 + 确认窗验证通过后才可改回 true。
 */
export const LIVE_NEW_BUYS_ENABLED = false;
/** 已淘汰家族（2026-11-09 用户拍板 + gen2 判决）：不再建仓、只结算历史仓，
 *  变体判赢也无现役席位（rebound 还被白皮书 §3.4 明文封禁「任何变体此路不通」）。
 *  AI 不许给它们提名挑战者，记账进程不给它们的挑战者买新仓——两处闸共用这一个名单。 */
export const RETIRED_STYLES: StyleId[] = ["rebound", "early", "trend", "relay"];
/** 每一套每天最多新进这么多只。 */
export const MAX_POSITIONS = 10;

/**
 * 每套策略拿几个交易日。**持股天数的唯一定义处**，没登记的走 `HOLD_SESSIONS`（=8）。
 *
 * 以前这个数字散在四处各写一遍字面量（record-journal / paper / backtest / sectors），
 * 改一处忘三处——而这个数直接决定什么时候结算、结算价记多少，写错了账就废了。
 * 2026-10-08 收成这一张表，加新策略时（尤其短线）只需在这里加一行。
 *
 * 它和止盈止损不同的地方：**持股天数是实证出来的，不是能调的旋钮**。
 * 中期反转的 10 天来自因子检验里信号最强的持有期。但 2026-10-28 的全池对照
 * （data/backtest/2026-10-28/REPORT.md）显示：那套策略的「正超额」换成全池口径就归零了，
 * 所以「10 天是最优」这个结论只对 300 只抽样的那个窗口成立，别再当定论引用。
 * 改这个数仍要先重跑回测——它直接决定什么时候结算、结算价记多少。
 */
export const STYLE_HOLD: Partial<Record<StyleId, number>> = {
  despair: 120, // 绝望底仓登记值（8 年判决 t=2.21 的那套骨架）
  relay: 1,
  rebound: 10,
};

/** 这套策略拿几个交易日。没登记的走 model.ts 的 HOLD_SESSIONS（=8）。 */
export function holdOf(style: StyleId | undefined): number {
  return (style ? STYLE_HOLD[style] : undefined) ?? HOLD_SESSIONS;
}

/** 一笔成交属于哪一套。旧账上没有这各套之一的名字时返回空，不塞进任何一套。 */
export function styleOf(trade: { style?: string }): StyleId | null {
  // 2026-12-16：改用 STYLE_IDS 查表——原先手抄 7 个 if，加 despair 时漏过一次
  // （record-journal 开头 filter(styleOf!=null) 把当天的 despair 交易全删掉重买一遍）。
  return trade.style && (STYLE_IDS as string[]).includes(trade.style) ? (trade.style as StyleId) : null;
}

/**
 * 这套策略「这一天」还剩几个名额。
 * 名额按天算：看的是当天已经记进了几只，不受前几天还没卖出的影响。
 * 昨天那批占的是昨天的名额，今天照样能进新的。
 * 当天已经卖出的也算占过名额，不会退回——它进过这一天的池子。
 */
export function daySlotsLeft(dayTrades: { style?: string }[], style: StyleId): number {
  const taken = dayTrades.filter((trade) => styleOf(trade) === style).length;
  return Math.max(0, MAX_POSITIONS - taken);
}

/** 观察名单上的一行。block 有值时今天不能按这个价买：limit 是涨停买不进，away 是价格已经离开买入价。 */
export type Listed = {
  quote: Quote;
  score: number;
  reasons: string[];
  buy: number;
  sell: number;
  stop: number;
  hit: boolean;
  /** 冻结之后不能买的原因。没有就是还能按买入价成交。 */
  block?: "limit" | "away";
};

/** 一套策略只看分数最高的 10 只。记账也只从这 10 只里打到买入价的来，不从全市场另买。 */
export function watchList(
  quotes: Quote[],
  style: StyleId,
  rules: EarlyRules,
  allow: (quote: Quote) => boolean,
  /** 名单深度。挑战者深扫（DECISIONS #4 方案 D）要 top-20；默认仍是冠军的 top-10。 */
  depth: number = MAX_POSITIONS,
  /** 回避过滤器用的日期（龙虎榜事件窗口判定的「今天」）。不传则用系统当天。 */
  today?: string,
): Listed[] {
  const rows: Listed[] = [];
  for (const quote of quotes) {
    if (!allow(quote)) continue;
    const order = quoteOrder(style, quote, rules, today);
    if (!order) continue;
    rows.push({
      quote,
      score: order.score,
      reasons: order.reasons,
      buy: order.buy,
      sell: order.sell,
      stop: order.stop,
      hit: order.hit,
    });
  }
  rows.sort((a, b) => b.score - a.score || b.quote.cap - a.quote.cap);
  return rows.slice(0, depth);
}

/**
 * 从观察名单里挑出现在该记入的买单。
 * 条件：现价已经 hit、不是涨停、手上已经有的不再重复买、当天的名额还够。
 * dayTrades 是「这一天」已经记下的成交，用来算当天还剩几个名额；
 * held 是所有还没卖出的成交，用来排重——同一只已经在手上就只在最早那笔，不再开第二笔。
 */
export function takeBuys(
  list: Listed[],
  held: { id: string; style?: string; exit: number | null }[],
  style: StyleId,
  dayTrades: { style?: string }[],
): Listed[] {
  // 这里刻意不按 style 过滤：钱是同一个账户出的，一只票手上已经有了，
  // 换一套策略再买一遍等于在同一只票上双倍下注，风险集中而且事后没法归因
  // ——两笔的止损和目标各不相同，收益算不清是哪套挣的。
  // 名额（每套 10 个）仍然分开设，daySlotsLeft 那边还是按 style 数。
  const openIds = new Set(held.filter((trade) => trade.exit == null).map((trade) => trade.id));
  // 名单自己也可能把同一只股票列两次（接力按概念板块提名，一只票可能同属几个板块），
  // 只认第一次出现的那行，以最先的为准。
  const seen = new Set<string>();
  return list
    .filter((row) => row.hit && limitTag(row.quote) !== "涨停" && !openIds.has(row.quote.id))
    .filter((row) => (seen.has(row.quote.id) ? false : (seen.add(row.quote.id), true)))
    .slice(0, daySlotsLeft(dayTrades, style));
}

// ═══════════════════════════════════════════════════════════════════════════
// 策略基因组（strategy genome）
//
// 上面那套 XxxOrder 函数是「硬编码策略」——选股逻辑和定价算法烤死在代码里，
// AI 的挑战者只能拧三个出场旋钮，永远改不了「买什么」。这正是用户指出的
// 「换汤不换药」的病根。
//
// 下面这套 StrategySpec 把「一套策略」变成**数据**：选股条件（spec 表达式）、
// 排序依据、定价形状（或定价表达式）、持有/止损/目标。AI 的「策略基因组」轨道
// 据此从失败死因里产出**全新或更新的策略 spec**，照样先过 6 关 + |t|≥2 才许上线。
// 硬编码函数降级为「初始 spec 的来源」，不删除——保持向后兼容，旧通道照常跑。
// ═══════════════════════════════════════════════════════════════════════════

/** 定价形状。枚举打底保证安全（AI 从已知形状里选），expr 形状保留灵活性。 */
export type PricingShape = "spot" | "prevPct" | "peAnchor" | "breakout" | "expr";

/** 一套策略的数据描述。改写这套 = 改写策略本身，不只是调出场参数。 */
export type StrategySpec = {
  /** 唯一 slug。 */
  id: string;
  name: string;
  /** 选股条件：每条都是 spec 表达式，求值必须 === 1（真）才入选；数据缺失(null)整条不入选。 */
  select: string[];
  /** 排序依据：值越大越优先（取前 N 只）。 */
  rankBy: string;
  /** 定价：枚举形状或自写买/卖/止损表达式（引用 price/prev/pe 等）。 */
  pricing: {
    shape: PricingShape;
    /** prevPct / breakout 用：买入价相对昨收的涨幅%。 */
    pct?: number;
    /** peAnchor 用：买/卖/止损对应的市盈率倍数。 */
    buyPe?: number;
    sellPe?: number;
    stopPe?: number;
    /** expr 形状用：买价至少要有；卖/止损缺省时按 targetPct/stopPct 夹在 buy 附近。 */
    buyExpr?: string;
    sellExpr?: string;
    stopExpr?: string;
  };
  holdDays: number;
  stopPct: number;
  targetPct: number;
  source: "genesis" | "ai" | "manual";
  note?: string;
};

function clampN(x: number, lo: number, hi: number): number {
  return Math.max(lo, Math.min(hi, x));
}

/** 一只 Quote 过 spec 的全部选股条件。任一为 null 或不为 1 → 不入选。 */
export function specSelectPass(spec: StrategySpec, quote: SpecQuote): boolean {
  for (const cond of spec.select) {
    const v = compileSpecExpr(cond)(quote);
    if (v == null || v !== 1) return false;
  }
  return true;
}

/** spec 的排序分值。非数/null 当 -Infinity（排最后）。 */
export function specScore(spec: StrategySpec, quote: SpecQuote): number {
  const v = compileSpecExpr(spec.rankBy)(quote);
  return v == null || !Number.isFinite(v) ? -Infinity : v;
}

/** spec 的买/卖/止损价。算不出合法三价（stop<buy<sell）返回 null。 */
export function specPrices(
  spec: StrategySpec,
  quote: SpecQuote,
): { buy: number; sell: number; stop: number } | null {
  const p = spec.pricing;
  const prev = quote.chg != null && quote.chg > -100 && quote.price > 0 ? quote.price / (1 + quote.chg / 100) : null;
  let buy: number | null = null;
  let sell: number | null = null;
  let stop: number | null = null;
  if (p.shape === "expr") {
    if (!p.buyExpr) return null;
    const b = compileSpecExpr(p.buyExpr)(quote);
    if (b == null || !(b > 0)) return null;
    buy = b;
    if (p.sellExpr) {
      const s = compileSpecExpr(p.sellExpr)(quote);
      if (s != null) sell = s;
    }
    if (p.stopExpr) {
      const s = compileSpecExpr(p.stopExpr)(quote);
      if (s != null) stop = s;
    }
    if (sell == null) sell = buy * (1 + spec.targetPct / 100);
    if (stop == null) stop = buy * (1 - spec.stopPct / 100);
  } else if (p.shape === "spot") {
    buy = quote.price;
    sell = buy * (1 + spec.targetPct / 100);
    stop = buy * (1 - spec.stopPct / 100);
  } else if (p.shape === "prevPct") {
    if (prev == null || p.pct == null) return null;
    buy = prev * (1 + p.pct / 100);
    sell = buy * (1 + spec.targetPct / 100);
    stop = buy * (1 - spec.stopPct / 100);
  } else if (p.shape === "peAnchor") {
    // pe ≤ 0 会让 buy0 / sell / stop 出现除零或负价，必须在这里挡掉（不能只判 null）。
    if (quote.pe == null || !(quote.pe > 0) || p.buyPe == null || p.sellPe == null || p.stopPe == null) return null;
    buy = buy0(quote, p.buyPe);
    sell = clampN(quote.price * (p.sellPe / quote.pe), buy * 1.05, buy * 1.12);
    stop = clampN(quote.price * (p.stopPe / quote.pe), buy * 0.88, buy * 0.94);
  } else if (p.shape === "breakout") {
    if (prev == null || p.pct == null) return null;
    buy = prev * (1 + p.pct / 100);
    sell = buy * (1 + spec.targetPct / 100);
    stop = buy * (1 - spec.stopPct / 100);
  } else {
    return null;
  }
  if (buy == null || sell == null || stop == null) return null;
  buy = round2(buy);
  sell = round2(sell);
  stop = round2(stop);
  if (!(stop < buy && buy < sell)) return null;
  return { buy, sell, stop };
}

/** peAnchor 的买价 = 现价 × min(pe, buyPe)/pe。 */
function buy0(quote: SpecQuote, buyPe: number): number {
  return quote.pe == null ? quote.price : quote.price * (Math.min(quote.pe, buyPe) / quote.pe);
}

/**
 * 用 spec 给一只票算计划价。通过 tradable + 全部选股条件 + 算得出合法三价才返回，
 * 否则 null。
 *
 * hit 按定价形状区分：breakout 是「涨过买入价才买、且不追过买入价×1.015」，
 * 其余形状是「回落到买入价与止损价之间才买」。2026-12-16 修：原先所有形状都用
 * price <= buy，导致 breakout spec 在突破价上方永远不命中（等于买不到票）。
 */
export function quoteOrderForSpec(spec: StrategySpec, quote: SpecQuote): Order | null {
  if (!tradable(quote)) return null;
  if (!specSelectPass(spec, quote)) return null;
  const prices = specPrices(spec, quote);
  if (!prices) return null;
  const score = specScore(spec, quote);
  const hit =
    spec.pricing.shape === "breakout"
      ? quote.price >= prices.buy && quote.price <= round2(prices.buy * BREAKOUT_CHASE_CAP)
      : quote.price <= prices.buy && quote.price >= prices.stop;
  return {
    score: Math.round(score),
    reasons: [`策略 spec ${spec.id}`],
    buy: prices.buy,
    sell: prices.sell,
    stop: prices.stop,
    hit,
  };
}

/** 用 spec 替代 style 跑观察名单。depth 默认取前 10 只（与 watchList 一致）。 */
export function specWatchList(
  spec: StrategySpec,
  quotes: Quote[],
  allow: (quote: Quote) => boolean,
  depth = MAX_POSITIONS,
): Listed[] {
  const rows: Listed[] = [];
  for (const quote of quotes) {
    if (!allow(quote)) continue;
    const order = quoteOrderForSpec(spec, quote);
    if (!order) continue;
    rows.push({
      quote,
      score: order.score,
      reasons: order.reasons,
      buy: order.buy,
      sell: order.sell,
      stop: order.stop,
      hit: order.hit,
    });
  }
  rows.sort((a, b) => b.score - a.score || b.quote.cap - a.quote.cap);
  return rows.slice(0, depth);
}

/**
 * spec 的「选股自检」：在一组行情里挑出候选并给出基本分布。不落地、不回测，
 * 只是「这套 spec 能不能选出东西、挑出来的样本长什么样」的零门槛体检——
 * 基因组轨道提完 spec 先用它看一眼：全市场 0 命中（选股条件太严）或几乎全命中
 * （条件太松、等于没选）都是病态信号，先拦在进回测前。
 */
export type SpecSelectionStats = {
  /** 通过全部选股条件 + 算得出合法三价的票数。 */
  passed: number;
  /** 允许进入候选池的票数（allow 通过的）。 */
  total: number;
  /** 排序后的前 depth 只：id / 名称 / 分值 / 买入价。 */
  top: { id: string; name: string; score: number; buy: number }[];
};

export function specSelectionStats(
  spec: StrategySpec,
  quotes: Quote[],
  allow: (q: Quote) => boolean = () => true,
  depth = MAX_POSITIONS,
): SpecSelectionStats {
  const rows = specWatchList(spec, quotes, allow, depth);
  return {
    passed: rows.length,
    total: quotes.filter(allow).length,
    top: rows.map((r) => ({ id: r.quote.id, name: r.quote.name, score: r.score, buy: r.buy })),
  };
}

/**
 * 挑战者的建仓选择：过滤口径和 takeBuys 完全一致（不双押已持仓、去重、不追涨停），
 * 但**不占冠军每天 10 个的名额**——预登记规则是「每天限 1 只和冠军并行」，
 * 它的 1 只配额是自己的，不是从冠军碗里抢的。曾用 takeBuys(...)[0] 实现，
 * 冠军先买完 10 个名额后 slotsLeft=0，挑战者从 10-09 上线起一只都没买过。
 *
 * ownTodayCount：这个挑战者今天已落账几只。预登记「每天限 1 只」靠它执行——
 * 只查已持仓挡不住「每分钟 run 各买一只新票」：10-21 实测 14:28 修复上线后
 * 32 分钟内 breakout-lcap-long 连买 3 只（只挡双押同票，不挡同日多票）。
 */
export function takeChallengerBuy(
  list: Listed[],
  held: { id: string; style?: string; exit: number | null }[],
  ownTodayCount = 0,
): Listed | null {
  if (ownTodayCount >= 1) return null;
  const openIds = new Set(held.filter((trade) => trade.exit == null).map((trade) => trade.id));
  const seen = new Set<string>();
  const row = list
    .filter((r) => r.hit && limitTag(r.quote) !== "涨停" && !openIds.has(r.quote.id))
    .filter((r) => (seen.has(r.quote.id) ? false : (seen.add(r.quote.id), true)))
      .slice(0, 1)[0];
  return row ?? null;
}

/** 深扫名单深度：主名单 top-10 之外，再看 11~20 名。 */
export const DEEP_SCAN_TOP = 20;

/**
 * 名单饱和时的深扫（DECISIONS #4 方案 D，2026-10-27 落地）：主名单前 10 全被
 * 已持仓挡死、挑战者一口都买不到时，从第 11~20 名里找第一只可买的。过滤口径和
 * takeChallengerBuy 完全一致（不双押已持仓、去重、不追涨停）。传入的 list 必须是
 * watchList(..., DEEP_SCAN_TOP) 的 top-20。深扫票分数低于主名单，落账必须带
 * deepScan 标记、判决落地时注明含几笔——不标记等于把低分样本混进主样本，归因就脏了。
 */
export function deepScanChallengerBuy(list: Listed[], held: { id: string; exit: number | null }[]): Listed | null {
  const openIds = new Set(held.filter((trade) => trade.exit == null).map((trade) => trade.id));
  const seen = new Set<string>();
  return (
    list
      // 只看主名单 top-10 之外（原名单第 11~20 名）。必须在过滤**之前**按原始位置切：
      // 先过滤再切片会把「被已持仓挡掉的前 10 名」从数组里抹掉，第 11 名顶到下标 0，
      // slice(10) 反而把它跳过去——饱和场景下一个都选不出来。
      .filter((_, i) => i >= MAX_POSITIONS)
      .filter((r) => r.hit && limitTag(r.quote) !== "涨停" && !openIds.has(r.quote.id))
      .filter((r) => (seen.has(r.quote.id) ? false : (seen.add(r.quote.id), true)))
      .slice(0, 1)[0] ?? null
  );
}

/** 已持仓同时打到止损时，占这套 10 个名额的比例。空着的名额不算。 */
export function bookRisk(trades: { style?: string; exit: number | null; entry: number; stop?: number }[], style: StyleId): number | null {
  let sum = 0;
  let count = 0;
  for (const trade of trades) {
    if (trade.exit != null || styleOf(trade) !== style) continue;
    if (!(trade.entry > 0) || trade.stop == null || !(trade.stop > 0) || trade.stop >= trade.entry) continue;
    sum += (trade.entry - trade.stop) / trade.entry;
    count += 1;
  }
  if (count === 0) return null;
  return sum / MAX_POSITIONS;
}

/** 绝望底仓（2026-12-14 上线，DECISIONS 判决值）：深跌 + 旧高点 + 横盘微跌 + 已离底。
 *  条件与 backtest despairState 逐字一致；因子在 quote.df（每日 15:12 从 K 线挂进快照）。
 *  昨收限价、−10%/+25%、持 120 日（STYLE_HOLD.despair）。score = 跌得越深越优先。 */
function despairOrder(quote: Quote & { df?: { near52w: number; highAge: number; loRatio: number } }): Order | null {
  if (!(quote.price >= 4) || quote.st || quote.amount < 3000) return null;
  // 2026-12-16 修边界：市值缺失/非数不能靠比较为 false 放行（原先 cap==null 或 NaN 会漏过）。
  if (quote.cap == null || !Number.isFinite(quote.cap) || quote.cap < 30 || quote.cap > 300) return null;
  const f = quote.df;
  if (!f) return null;
  if (!Number.isFinite(f.near52w) || f.near52w > 0.75) return null;
  if (!Number.isFinite(f.highAge) || f.highAge < 120) return null;
  if (quote.d60 == null || quote.d60 < -25 || quote.d60 > 10) return null;
  if (!Number.isFinite(f.loRatio) || f.loRatio < 1.03) return null;
  // chg 缺失/异常时算不出昨收：不能拿现价冒充买入价（不编数据），直接不出票。
  if (quote.chg == null || quote.chg <= -100) return null;
  const buy = quote.price / (1 + quote.chg / 100);
  return {
    buy: +buy.toFixed(2),
    sell: +(buy * 1.25).toFixed(2),
    stop: +(buy * 0.9).toFixed(2),
    hit: quote.price <= buy,
    score: (1 - f.near52w) * 100,
    reasons: [`距52周高点 ${(f.near52w * 100).toFixed(0)}%（深跌）`, `高点 ${f.highAge} 根前`, `离底 ${f.loRatio.toFixed(2)}×`],
  };
}

/**
 * 给一只行情算出这一套的计划价。
 * 次日补涨不走这里。对不上趋势、突破、低估值时，按启动前期算。
 */
export function quoteOrder(style: StyleId, quote: Quote, rules: EarlyRules, today?: string): Order | null {
  if (style === "relay") return null;
  // 龙虎榜净买回避过滤器（游资/营业部驱动的反向信号）：实盘可用、需显式开启（LIVE_AVOID_LHB=1）。
  // 席位拆解表明该反向 edge 由游资/营业部（拉萨天团、章盟主等）驱动，机构净买单独不反向。
  // 龙虎榜爆买后 10~55 个交易日该票平均跑输（信号实测：N=20 跑输 3.1%，N=55 见底 7.0%），是可靠的「反向指标」。
  // 任何多头策略遇到这类票直接剔除，等于把已知会拖后腿的票挡在门外。默认关，绝不悄悄改实盘行为。
  //
  // 窗口默认值 80（自然日）：拖挂在 55 个交易日附近饱和，80 自然日 ≈ 55 交易日，正好吃满。
  // 窗口调参（scripts/backtest-avoid-window.ts + 全量回测扫 W）：趋势回踩超额随 W 单调改善到
  // 80~120 见顶（+0.31% vs 无过滤 −0.05%），W=20 明显偏小（+0.10%）。注意这是自然日不是交易日。
  // 三个独立抽样批次的增益方向一致为正（+0.36%/+0.19%/+0.08%），被挡票每批都跑输留票；
// 但全区间聚类 t=1.72 仍不过双闸、独立批次仅 3 个、且只有趋势回踩受益，故闸门默认仍为关。
// 早前记的「换抽样批次有一档反向」是误读，已由 scripts/diag-offset1.ts 纠正。
  if (
    process.env.LIVE_AVOID_LHB === "1" &&
    shouldAvoid(quote.id, today ?? todayStr(), Number(process.env.LIVE_AVOID_WIN ?? 80))
  ) {
    return null;
  }
  if (style === "trend") return trendOrder(quote);
  if (style === "breakout") return breakoutOrder(quote);
  if (style === "value") return valueOrder(quote);
  if (style === "despair") return despairOrder(quote);
  if (style === "rebound") return reboundOrder(quote);
  return earlyOrder(quote, rules);
}
