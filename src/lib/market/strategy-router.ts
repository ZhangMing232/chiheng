/**
 * 环境→策略决策引擎（2026-11-28）——目标「不同市场环境用不同策略」的单一事实源。
 *
 * 为什么要有它：
 *   此前「该用什么策略」散落在 4 处且口径打架：
 *     - today.tsx 的 mode()（页面写死一套）
 *     - data/strategy-switch.md（文档还停留在已废弃的「熊市打板」）
 *     - regime-thermometer.ts（趋势三态）、cycle.ts（情绪六态）
 *     - daily-signal-gate.ts（t≥2 判决）
 *   页面改了口径文档没改、打板废弃了文档还推打板——用户看到自相矛盾。
 *   本引擎把「环境判断 → 策略选择 → 仓位 → 理由」收成一个纯函数，
 *   页面/推送/判决闸门都引用它，改一处全局生效。
 *
 * 决策依据（全部来自本项目已跑过的证据，见 docs/FAST-MONEY-RESEARCH.md）：
 *   - 🔴 温度计择时 +12.26pp 已被证伪为「选择性区间偏差」：长周期(2024-12起含大涨段)
 *     回测显示择时 +22.32% 反而跑输买入持有 +43.78% 达 21pp。所以「拿住ETF」的依据
 *     不是择时有效，而是「长期持有跑赢反复择时」——data/etf-timing-backtest.json
 *   - 个股短线选股：377万笔大样本无 alpha；12 套策略仅 value 实盘为正(+0.32%/笔)且本质银行beta
 *   - 日频信号判决闸门：t≥2 才下注，当前 0 个通过
 *   - 情绪周期：冰点不抄（次日-0.04%）、高潮不追（追三连板-3.71%）
 *   - 低估值固定池：名单静态、天天同几只，只作周频底仓，不作每日信号
 *   - A股规则：盘后买不了、T+1、一字板买不进（见 a-share-rules.ts）
 *
 * 诚实立场：当前无任何 t≥2 的进攻信号，所以「熊市默认空仓等」不是逃避，
 * 而是数据支持的唯一正期望动作。有 signal 时才进攻。
 */

/** 趋势状态（温度计三态）。 */
export type Regime = "空仓" | "观察" | "进攻";
/** 情绪相位（周期六态）。 */
export type Phase = "冰点" | "修复" | "升温" | "高潮" | "降温" | "退潮";

/** 一个过判决的日频信号（t≥2）。 */
export type VerifiedSignal = {
  name: string;
  t: number;
  meanPct: number;
  n: number;
};

export type StrategyMode = {
  /** 模式标识，页面/推送据此显示。 */
  key: "hold_etf" | "attack_signal" | "wait_empty" | "dca_bear" | "bottom_hold";
  /** 一句话打法名。 */
  title: string;
  /** 主力资金仓位上限（占总资产比例）。 */
  maxMainPosition: number;
  /** 单次试点仓位上限（小手账户）。 */
  maxTrialPct: number;
  /** 当前动作（给用户的指令）。 */
  action: string;
  /** 为什么（数据依据）。 */
  reason: string;
  /** 该做/不该做的清单。 */
  do: string[];
  dont: string[];
};

export type RouterInput = {
  regime: Regime | null;
  phase?: Phase | null;
  /** 今日通过 t≥2 判决的日频信号（无则空数组）。 */
  signals: readonly VerifiedSignal[];
  /**
   * 资金性质：long=长期资金（数年以上，数据支持定投/拿住）；short=短线资金（要快进快出）。
   * 同一熊市环境下，两种资金的最优动作不同——这是「不同环境不同策略」的另一维。
   */
  horizon?: "long" | "short";
};

/**
 * 核心决策：环境 → 策略。纯函数，无副作用、无 IO，可直接单测。
 * 优先级：有 t≥2 信号 > 牛市区拿住 > 熊市(按资金性质分) > 筑底底仓。
 */
export function routeStrategy(input: RouterInput): StrategyMode {
  const { regime, phase, signals } = input;
  const horizon = input.horizon ?? "short"; // 默认短线资金（保守）
  const hasSignal = signals.length > 0;

  // ① 牛市区/拿住模式：依据是「长期持有跑赢反复择时」。
  //    （原引用的 +43.78% vs +22.32% 是 open→close 累乘错误口径，已作废——
  //     真实持有=期末/期初收盘；见 docs/FAST-MONEY-RESEARCH.md §5/§6）
  //    拿住=买宽基持有不动，不因择时信号反复进出。
  if (regime === "进攻") {
    return {
      key: "hold_etf",
      title: "牛市区 · 拿住 ETF",
      maxMainPosition: 0.8,
      maxTrialPct: 0.1,
      action: `主力分批买入沪深300/中证500 ETF，买入后拿住不动，让趋势替你赚钱。当前有 ${signals.length} 个过判决信号也先让位——牛市里频繁进出会踏空主升浪。`,
      reason: "长周期回测：买入持有宽基ETF +43.78% vs 择时反复进出 +22.32%——拿住不动才是数据支持的做法（原+12.26pp是下跌段选择性偏差，已证伪）",
      do: ["分批买宽基 ETF", "拿住不动", "温度计跌回空仓区才减仓"],
      dont: ["不追涨停", "不做短线打板", "不因小波动频繁进出"],
    };
  }

  // ② 有 t≥2 信号：信号优先于「默认空仓」——这是系统存在的意义。
  if (hasSignal) {
    const best = [...signals].sort((a, b) => b.t - a.t)[0];
    return {
      key: "attack_signal",
      title: `进攻 · ${best.name}`,
      maxMainPosition: 0.4,
      maxTrialPct: 0.2,
      action: `今日有 ${signals.length} 个过判决信号（最强 ${best.name}：${best.meanPct >= 0 ? "+" : ""}${best.meanPct.toFixed(2)}%/笔、t=${best.t.toFixed(2)}、n=${best.n}）。按信号规则小额参与，单笔≤20%，止损写死。`,
      reason: "过 t≥2 判决是项目铁律（回测没过线不许上实盘），这是系统等待的真机会",
      do: ["按信号规则下单", "单笔≤20%", "止损写死", "次日按纪律卖出"],
      dont: ["不加大仓位", "不临时换票", "不持有超期"],
    };
  }

  // ③ 熊市/震荡/null + 无信号：按资金性质分——
  //    长期资金：定投宽基ETF（14-21年回测略占优、下跌震荡市更抗跌，data/etf-dca-robust.json）
  //    短线资金：空仓等待（377万笔证明短线无alpha、今日0信号）
  //    regime=null 按熊市保守，绝不猜筑底去试水。
  if (regime === "空仓" || regime == null) {
    if (horizon === "long") {
      return {
        key: "dca_bear",
        title: "熊市 · 长期资金定投",
        maxMainPosition: 0.5,
        maxTrialPct: 0.1,
        action: "你是长期资金：熊市是定投宽基ETF的窗口。每月固定金额买入、坚持3年以上，跌得多可适度加仓。注意：必须看 data/dca-plan.json 的不复权口径结果选标的（前复权算出的'上证50最优'是假象），且3年最差常为负、最大回撤可达-36%~-67%——这是稳不是快，要有熬得住的准备。",
        // 2026-12-15 任务书 005-⑤：删硬编码年化数字——daily 回测数值每日变，
        // 硬编码会长期失配（曾写 14.86/7.6/2.25，dca-plan.json 已是 15.12/7.88/1.94）。
        // 本模块是纯函数不读文件，文案只指向唯一出处 dca-plan.json，由展示层读它。
        reason: "不复权全历史回测(data/dca-plan.json 为唯一出处，年化/回撤/3年最差都在那里，每日刷新)：各宽基差异大且3年最差多为负。此前'上证50 24.4%最优'是前复权价格失真导致的错误，已作废。判据：短期资金别用这招，长期资金才适配",
        do: ["每月固定日定投宽基ETF", "坚持3年以上不中断", "大跌时可适度加仓", "不管短期涨跌"],
        dont: ["不因为一天涨跌停止定投", "不追个股短线", "不指望快速翻倍"],
      };
    }
    // 短线资金：空仓等待
    const phaseNote = phase === "冰点"
      ? "情绪冰点，历史次日等权 -0.04%，抄底无胜算。"
      : phase === "高潮"
        ? "情绪高潮，追高三连板+ 次日 -3.71%（已证伪），不追。"
        : "";
    return {
      key: "wait_empty",
      title: "熊市/震荡 · 空仓等待",
      maxMainPosition: 0,
      maxTrialPct: 0,
      action: `你是短线资金：今日无 t≥2 信号，主力空仓等待，一分不动。${phaseNote}没有稳定快钱可抓，等温度计转牛或出现真信号再动手。若是长期资金，请切换视角看「定投」方案。`,
      reason: "377万笔大样本证明个股短线无 alpha、今日判决闸门 0 个通过——短线资金空仓是唯一不被数据否定的动作。但长期资金不该空仓：定投/拿住更稳，见 long 模式",
      do: ["保持空仓", "攒现金等转牛", "每天看判决闸门有没有真信号"],
      dont: ["不买固定池当每日信号", "不抄冰点", "不追高潮", "不为了操作而操作"],
    };
  }

  // ④ 筑底/观察：过渡期，小仓底仓试水，主力等确认
  return {
    key: "bottom_hold",
    title: "筑底期 · 小仓底仓",
    maxMainPosition: 0.2,
    maxTrialPct: 0.1,
    action: "市场在筑底、方向未明。低估值固定池只作小仓底仓拿着，主力等站上 MA20 确认趋势再加仓。无 t≥2 信号不做进攻。",
    reason: "观察区 MA20 走平，是熊牛过渡；此时重仓赌方向胜率不明",
    do: ["小仓持有低估值底仓", "等站上 MA20", "盯判决闸门"],
    dont: ["不加仓主力", "不赌突破", "不做短线"],
  };
}

/** 环境描述（给页面/推送显示当前处于什么状态）。 */
export function describeEnvironment(input: RouterInput): string {
  const regimeText = input.regime === "进攻" ? "牛市区" : input.regime === "观察" ? "筑底/观察区" : "熊市/震荡区";
  const phaseText = input.phase ? ` · 情绪${input.phase}` : "";
  const signalText = input.signals.length ? ` · ${input.signals.length}个过判决信号` : " · 无过判决信号";
  return `${regimeText}${phaseText}${signalText}`;
}
