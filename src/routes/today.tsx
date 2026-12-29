/**
 * 这个文件是干什么的：
 * 「今日决策」页——把「市场在玩什么 → 短线买什么 → 中长线买什么 → 什么时候卖」
 * 按双轨制排在一页里，只放验证过的东西，不放研究层的噪音。
 *
 * 你需要知道的（纪律）：
 * 1. **短线只跟题材，不追高连板**：题材涨停家数≥10 次日 +0.4~0.77%（单调，已验证），
 *    但追三连板+ 每笔 −3.71%（t=−10.19，已证伪）。所以短线买的是「题材的非涨停龙头」。
 * 2. **中长线只认低估值**：value 是唯一实盘为正的策略（+0.5%），但它本质是银行 beta，
 *    不承诺。
 * 3. **什么时候买 = 情绪条件**：广度健康、炸板率<30%、非沸点。冰点不抄（次日 −0.04%）。
 * 4. 每个判断都标数据来源，不编。
 */

import { createFileRoute, Link, useSearch } from "@tanstack/react-router";
import { useStockDetail } from "@/components/stock-detail-modal";
import { Frame } from "@/components/screener/nav";
import { getMarketSnapshot } from "@/lib/market/limit-up.functions";
import { getForecast, type ForecastPeriod } from "@/lib/market/archive.functions";
import { getRegulatoryRadar, getLadder3Day, type RegulatoryRow, type LadderRow } from "@/lib/market/quotes.functions";
import { getThemeHeat, getSignalReviewed, getServerJournal, getRegimeThermometer, getStrategyPerf, getDailySignal, getDcaPlan, setHorizonPref, type ThemeHeatItem, type SignalReviewed } from "@/lib/market/quotes.functions";
import { routeStrategy, describeEnvironment } from "@/lib/market/strategy-router";
import { ScopeNote, scopeNoteLinkClass } from "@/components/scope-note";
import { splitMatrixRows } from "@/lib/market/matrix-split";
import { FILL_STATUS_LABEL, fillStatusTone, type FilledStatus } from "@/lib/market/fill-status";
import { reconcileDay, reconcileSummary, sixDigitCode, type ReconcileDay, type ReconcileSignal } from "@/lib/market/daily-reconcile";
import { StockName } from "@/components/screener/stock-name";
import { idFromSixDigit } from "@/lib/market/markets";
import { shanghaiMinutes } from "@/lib/market/session";
import { getFollowPlan } from "@/lib/market/follow-plan.functions";
import type { FollowPlanOrder } from "@/lib/market/follow-plan";
import { STYLES } from "@/lib/market/strategies";
import { FollowPlanPanel } from "@/components/follow-plan-panel";
import { executionConditionLabel, reviewedSignalCounts, todayActionPriorityText, todayExecutionFallbackReason, todaySignalEmptyState } from "@/lib/ui/signal-stage";


import { AdvisorPanel } from "@/components/advisor-panel";
import { GroupRoomPanel } from "@/components/group-room-panel";
export const Route = createFileRoute("/today")({
  validateSearch: (search: Record<string, unknown>): { horizon?: "long" | "short" } => ({
    horizon: search.horizon === "long" || search.horizon === "short" ? search.horizon : undefined,
  }),
  loader: async () => {
    const [snap, themes, reviewed, reg, ladder3, forecast, journal, regime, perf, dailySignal, dcaPlan, followPlan] = await Promise.all([
      getMarketSnapshot().catch(() => ({ snapshot: null, why: "快照读不到" })),
      getThemeHeat().catch(() => ({ date: "", hot: [] as ThemeHeatItem[] })),
      getSignalReviewed().catch(() => ({ date: "", ok: 0, warn: 0, skip: 0, signals: [] as SignalReviewed[], issue: "竞价审核名单读取失败，暂不能确认今天是否有信号。" })),
      getRegulatoryRadar().catch(() => ({ date: "", rows: [] as RegulatoryRow[] })),
      getLadder3Day().catch(() => ({ dates: [] as string[], ladder: {} as Record<string, Record<string, LadderRow[]>>, promotion: {} })),
      getForecast().catch(() => ({ locked: [] as ForecastPeriod[], backtest: null })),
      // 账本只取对账要用的精简字段，不把整本账（22 天 354 笔）塞进 SSR HTML。
      getServerJournal().catch(() => null),
      getRegimeThermometer().catch(() => null),
      getStrategyPerf().catch(() => null),
      getDailySignal().catch(() => null),
      getDcaPlan().catch(() => null),
      // 今日跟单方案：账户预算 × 未结持仓 × 09:26 审核通过的信号 → 股数/金额/最大亏损/风控规则
      getFollowPlan().catch(() => null),
    ]);
    const journalDays: ReconcileDay[] | null = journal
      ? journal.days.map((d) => ({
          date: d.date,
          // 与 /strategies/positions 同一口径：策略实验 / 纸面单（strategyId）不算真实跟单成交。
          trades: d.trades
            .filter((t) => !(t as { strategyId?: string }).strategyId)
            .map((t) => ({
              code: t.code, name: t.name, entry: t.entry,
              style: t.style, exit: t.exit,
            })),
        }))
      : null;
    return {
      snap, themes, reviewed, reg, ladder3, forecast,
      regime,
      perf,
      dailySignal,
      dcaPlan,
      followPlan,
      journalDays,
      journalWhy: journal?.why ?? (journal ? null : "服务端账本没返回"),
    };
  },
  component: DecisionPage,
});

/** 情绪五档 → 动作建议（数据：沸点次日+0.38%，冰点次日−0.04%，动量市不是反转市）。 */





function moodOf(p: { breakRate: number | null; maxStreak: number; ladderCount: number }): {
  band: string;
  tone: "up" | "warn" | "muted" | "down";
  action: string;
} {
  const br = p.breakRate ?? 0;
  if (br >= 0.4) return { band: "退潮", tone: "warn", action: "炸板率高，追高被套概率大，短线少动" };
  if (p.maxStreak >= 5) return { band: "沸点", tone: "up", action: "情绪亢奋，只跟题材不追高连板（追高已证伪）" };
  if (p.ladderCount >= 15 && br < 0.25) return { band: "温和偏热", tone: "up", action: "梯队健康，短线可做题材龙头" };
  if (p.ladderCount < 5) return { band: "冰点", tone: "muted", action: "情绪冷，冰点不抄底（次日 −0.04%），观望" };
  return { band: "温和", tone: "muted", action: "中性，只做有题材支撑的票" };
}


/** 像素图标：8×8 网格用 rect 拼，shape-rendering=crispEdges，不用 emoji/位图。 */
function PxIcon({ kind, color }: { kind: "rocket" | "blade" | "shield"; color: string }) {
  const art: Record<string, string[]> = {
    rocket: ["....##..", "..##.#..", ".######.", ".######.", "..####..", "..####..", ".##..##.", ".#....#."],
    blade: ["......##", ".....###", "....###.", "...###..", "..###...", ".###....", "##......", "#......."],
    shield: ["########", "#......#", "#.####.#", "#.####.#", "#.####.#", ".#.##.#.", "..####..", "...##..."],
  };
  const rows = art[kind] ?? art.rocket;
  return (
    <svg className="h-[13px] w-[13px] shrink-0" viewBox="0 0 8 8" fill={color} aria-hidden="true" style={{ shapeRendering: "crispEdges" }}>
      {rows.flatMap((row, y) =>
        row.split("").map((ch, x) => (ch === "#" ? <rect key={`${x}-${y}`} x={x} y={y} width={1} height={1} /> : null)),
      )}
    </svg>
  );
}



/** 上海时间 0-1439 分钟数：统一走 session.ts 的 shanghaiMinutes（全站唯一实现，别在页面里再抄一份）。 */

/**
 * 分区头：每块内容属于「什么时候的数据」，一句话说清这区该不该动手。
 * 用户原话：「分区规划好，不然就等等误会了」——所以每区都写三件事：
 *   ① 这区是何时产出的 ② 现在能不能用它下单 ③ 用错了会怎么错
 */
function ZoneHeader({
  no,
  title,
  when,
  canAct,
  statusLabel,
  warn,
}: {
  no: string;
  title: string;
  when: string;
  canAct: boolean;
  statusLabel?: string;
  warn: string;
}) {
  return (
    <div className={"flex flex-wrap items-baseline gap-x-3 gap-y-1 border-l-2 py-1 pl-3 " + (canAct ? "border-brand" : "border-line")}>
      <span className="px-num text-[12px] tracking-widest text-brand">{no}</span>
      <span className="text-[15px] font-bold tracking-tight">{title}</span>
      <span className="px-st wait">{when}</span>
      <span className={"px-num text-[12px] " + (canAct ? "text-up" : "text-muted")}>
        {statusLabel ?? (canAct ? "现在可以照着做" : "只作参考，现在不动手")}
      </span>
      <span className="text-[12px] text-muted">{warn}</span>
    </div>
  );
}

/** 9:26 竞价审核之后，矩阵里的价才算定下来（盘前只能看昨天的落档）。 */
function stageAfter532(): boolean {
  return shanghaiMinutes() >= 9 * 60 + 26;
}

function DecisionPage() {
  const { snap, themes, reviewed, reg, ladder3, forecast, journalDays, journalWhy, regime, perf, dailySignal, dcaPlan, followPlan } = Route.useLoaderData();
  const search = useSearch({ from: "/today" });
  const horizon: "long" | "short" = search.horizon ?? "short";
  const { openDetail, modal } = useStockDetail();
  const pool = snap.snapshot;

  // 指标条
  const ladder = pool?.summary?.ladder ?? [];
  const limitUpCount = pool?.limitUp?.length ?? 0;
  const ladderCount = ladder.reduce((n, l) => n + (l.streak >= 2 ? l.count : 0), 0);
  const maxStreak = ladder.reduce((m, l) => Math.max(m, l.streak), 0);
  const breakRate = pool?.summary?.breakRate ?? null;
  // 封板率 = 涨停 /（涨停+炸板），对标连板网（85/(85+19)=81.7%）
  const brokenCount = pool?.broken?.length ?? 0;
  const sealRate = limitUpCount + brokenCount > 0 ? limitUpCount / (limitUpCount + brokenCount) : null;
  const mood = moodOf({ breakRate, maxStreak, ladderCount });

  // 今日可执行买单：9:25 竞价出清价落盘、9:26 审核 verdict=ok，你 9:30 前能真实挂单成交。
  // 这是唯一「什么时候下单、什么价能成交」都能对上的链路——不像打板假设的「盘后买入」根本不存在。
  const actionableBuys = (reviewed.signals ?? [])
    .filter((s) => s.verdict === "ok" && s.auctionPrice != null && s.auctionPrice > 0)
    .sort((a, b) => (b.score ?? 0) - (a.score ?? 0));
  // 各数字分别对应候选、审核、价格齐备、执行、真实成交和日K理论触价，不能互相代替。
  const reviewCounts = reviewedSignalCounts(reviewed.date, reviewed.signals);
  const theoryTouchCount = reviewed.signals.filter((s) => s.fill?.status === "filled").length;

  // 环境→策略决策引擎（单一事实源）：温度计三态 + 情绪相位 + t≥2信号 → 当前打法。
  // 页面/推送/判决闸门都走 strategy-router，口径不再各写各的。
  const phaseMap: Record<string, "冰点" | "修复" | "升温" | "高潮" | "降温" | "退潮"> = {
    "冰点": "冰点", "温和": "修复", "温和偏热": "升温", "沸点": "高潮", "退潮": "退潮",
  };
  const routerInput = {
    regime: (regime?.regime === "进攻" || regime?.regime === "观察" || regime?.regime === "空仓" ? regime.regime : null) as "进攻" | "观察" | "空仓" | null,
    phase: phaseMap[mood.band] ?? null,
    signals: dailySignal?.passed ?? [],
    horizon,
  };
  const mode = routeStrategy(routerInput);
  const modeBasis = regime
    ? `沪深300 ${regime.close} · MA20 ${regime.ma20.toFixed(0)}`
    : "温度计数据不足，按熊市保守处理";
  // 较前值：用 3 日梯队的昨天 vs 今天（对标连板网 KPI 条的「较前值」）
  const prev = (() => {
    const ds = ladder3.dates;
    if (ds.length < 2) return null;
    const yDay = ds[ds.length - 2];
    const yLv = ladder3.ladder[yDay] ?? {};
    const yTotal = Object.values(yLv).reduce((n, arr) => n + arr.length, 0);
    const yLadder = Object.entries(yLv).reduce((n, [k, arr]) => n + (Number(k) >= 2 ? arr.length : 0), 0);
    const yTop = Math.max(0, ...Object.keys(yLv).map(Number));
    return { yTotal, yLadder, yTop };
  })();
  const delta = (cur: number, prev: number | null) => {
    if (prev == null) return null;
    const d = cur - prev;
    return d === 0 ? "持平" : d > 0 ? `+${d}` : `${d}`;
  };

  // 短线：题材（涨停家数多的）+ 龙头
  const hotThemes = themes.hot.slice(0, 6);
  // 2026-12-16（用户拍板方案 3）：跟单页已不再重复画 reviewed 卡片，只留入口指向
  // 这里。所以本矩阵必须展示**全部**审核信号，不能再 slice(0, 8) 截断——否则
  // 第 9 名之后（今天绝望底仓那批）点过来根本看不到，等于数据被吞。短线腿由
  // splitMatrixRows 折叠进「观察名单」，不占主矩阵位置，全量展示不会稀释核心区。
  const longSignals = reviewed.signals.filter((s) => s.leg === "long");
  const shortSignals = reviewed.signals.filter((s) => s.leg === "short");

  // 把「今天说了什么」和账本「后来真买了什么」对上账。
  // 只做展示对齐：signals 用竞价审核名单，账本用 getServerJournal 的精简字段，
  // 关联键是六位 code + 当天日期。理论成交(fill)刻意不传 —— 它不能冒充账本成交价。
  const daySignals: ReconcileSignal[] = reviewed.signals.map((s) => ({
    code: s.code, name: s.name, leg: s.leg, strategy: s.strategy,
    orderPrice: s.order?.price ?? null,
    fillStatus: s.fill?.status,
    verdict: s.verdict,
  }));
  const reconcile = reconcileDay({
    date: reviewed.date || pool?.date || "",
    signals: daySignals,
    days: journalDays,
    journalWhy,
  });
  // 任意一行（含前瞻票）都能按六位 code 查账本状态；同一只多笔取第一笔展示。
  const bookByCode = new Map(
    reconcile.bookTrades.map((t) => [sixDigitCode(t.code), t] as const),
  );
  // 2026-11-17 修：「已买/未买」不能只看当天——早前买入仍持仓的票（如 11-05 的
  // 华夏银行）当天没有新交易，原先显示「未买」，用户会以为没买。全量账本里
  // 查未平仓的笔，命中显示「持有 @入场价」。
  const holdingByCode = new Map<string, number>();
  const openTradeCount = (journalDays ?? []).flatMap((d) => d.trades)
    .filter((t) => t.exit == null && t.entry > 0).length;
  for (const day of journalDays ?? []) {
    for (const t of day.trades) {
      const key = sixDigitCode(t.code);
      if (t.exit == null && t.entry > 0 && !holdingByCode.has(key)) {
        holdingByCode.set(key, t.entry);
      }
    }
  }

  // 跟单方案与审核信号按六位代码并排关联；这里只展示服务端既有结果，不重算下单条件。
  const planByCode = new Map(
    (followPlan?.plan?.orders ?? []).map((order) => [sixDigitCode(order.code), order] as const),
  );

  // ── 三路信号合成一张矩阵（前瞻 / 短线 / 中长线）──
  // 为什么要合成一张：三条腿的价格在同一列，才比得出「今天到底哪几笔能成交」。
  type Row = {
    path: string; pathTone: string; strategy: string; name: string; code: string; id: string;
    price: string; priceNote: string; why: string;
    executionReason?: string;
    approval: string; approvalTone: "ok" | "no" | "wait";
    status: string; statusTone: "ok" | "no" | "wait"; dead?: boolean; exit: string;
    /** 账本真实成交状态；只用账本 entry，绝不用理论成交 fillPrice。 */
    book: string; bookTone: "ok" | "muted" | "warn";
    plan?: FollowPlanOrder;
    /** 真实账本里尚未平仓；不等同于当天有过一笔成交。 */
    alreadyHeld?: boolean;
    /** 短线腿是观察名单：已淘汰策略不建仓，不计入「可买」。 */
    observeOnly?: boolean;
  };
  /** 一行按六位 code 查账本。读不到时显示原因，不谎称「未买」。 */
  const bookCell = (code: string): Pick<Row, "book" | "bookTone"> => {
    if (reconcile.missing) return { book: "账本读不到", bookTone: "warn" };
    const key = sixDigitCode(code);
    const todayTrade = bookByCode.get(key);
    if (todayTrade) return { book: `已买 ${todayTrade.entry.toFixed(2)}`, bookTone: "ok" };
    // 早前买入仍持仓的：显示「持有」而不是「未买」（避免误导成没买）。
    const held = holdingByCode.get(key);
    if (held != null) return { book: `持有 ${held.toFixed(2)}`, bookTone: "ok" };
    return { book: "未买", bookTone: "muted" };
  };
  const rows: Row[] = [];

  const fp = forecast.locked[0];
  // 前瞻自证汇总：落档结算的命中率（只保留核心，口径回算等次要块已砍）
  const settledPeriods = forecast.locked.filter((p) => p.summary && p.summary.n > 0);
  const proofPicks = settledPeriods.reduce((s, p) => s + (p.summary?.n ?? 0), 0);
  const proofHits = settledPeriods.reduce((s, p) => s + (p.summary?.hits ?? 0), 0);
  const proofRate = proofPicks > 0 ? Math.round((proofHits / proofPicks) * 100) : null;
  const liveByCode = new Map((fp?.live?.rows ?? []).map((r) => [r.code, r]));
  for (const k of fp?.picks ?? []) {
    const lr = liveByCode.get(k.code);
    // 五态（2026-11-16）：新文件带 status，历史文件没有就回退旧三态——
    // 停牌/数据缺失不再被糊成「待开盘」。
    const st: FilledStatus | null = (lr as { status?: FilledStatus } | undefined)?.status ?? null;
    const noBuy = lr?.buyFilled === false;
    const statusText = st ? FILL_STATUS_LABEL[st] : noBuy ? "一字板·买不进" : lr?.buyPrice != null ? "成交" : "待开盘";
    const statusTone = st ? fillStatusTone(st) : noBuy ? "no" : lr?.buyPrice != null ? "ok" : "wait";
    rows.push({
      path: "前瞻", pathTone: "text-muted", strategy: k.rule,
      name: k.name, code: k.code.replace(/^(sh|sz|bj)/, ""), id: k.code,
      price: lr?.buyPrice != null ? lr.buyPrice.toFixed(2) : k.basis.close.toFixed(2),
      priceNote: lr?.buyPrice != null ? "今开" : st === "suspended" ? "停牌" : st === "missing" ? "无数据" : "选股价",
      why: `${k.rule} · ${k.basis.streak}板${lr?.fillNote ? ` · ${lr.fillNote}` : ""}`,
      approval: "前瞻落档",
      approvalTone: "wait",
      status: statusText === "成交" ? "理论成交" : statusText,
      statusTone,
      dead: noBuy || st === "suspended" || st === "missing", exit: "当日收盘",
      ...bookCell(k.code),
        plan: planByCode.get(sixDigitCode(k.code)),
    });
  }

  for (const [list, label] of [[shortSignals, "短线"], [longSignals, "中长线"]] as const) {
    // 短线（relay）已在 RETIRED_STYLES：只结算历史仓、不建仓。它的行照常列，
    // 但状态必须写「观察·不建仓」，否则用户看到没进账本会以为丢单（P2 报告 §5-②）。
    const observeOnly = label === "短线";
    for (const sig of list) {
      const skip = sig.order != null && sig.order.price == null;
      rows.push({
        path: label,
        pathTone: label === "短线" ? "text-brand" : "text-brand-text",
        strategy: sig.strategy,
        name: sig.name, code: sig.code, id: sig.id,
        price: skip ? "不追高·放弃" : String(sig.order?.price ?? sig.buyPrice),
        priceNote: skip ? "" : observeOnly ? "观察参考价" : sig.auctionPrice != null && sig.auctionPrice > 0 ? "竞价执行价" : "策略参考价",
        why: sig.order?.skipReason ?? sig.order?.basis ?? sig.reason,
        executionReason: sig.order?.skipReason ?? (sig.verdict === "ok" && !(sig.auctionPrice != null && sig.auctionPrice > 0)
          ? "缺有效竞价成交价 · 当前显示的是策略参考价"
          : undefined),
        approval: sig.verdict === "ok" ? "审核通过" : sig.verdict === "warn" ? "需留意" : "未通过",
        approvalTone: sig.verdict === "ok" ? "ok" : sig.verdict === "warn" ? "wait" : "no",
        // 日 K 推算与真实账本分列，不能用账本成交回写成理论状态。
        status: observeOnly
          ? "观察·不建仓"
          : skip
            ? "放弃"
            : sig.fill?.status === "filled"
              ? "理论触价"
              : sig.fill?.status === "missed"
                ? "理论未触价"
                : "待日 K 结算",
        statusTone: observeOnly
          ? "wait"
          : skip
            ? "no"
            : sig.fill?.status === "filled"
              ? "ok"
              : sig.fill?.status === "missed"
                ? "no"
                : "wait",
        dead: skip,
        exit: sig.holdDays ? `第 ${sig.holdDays} 日` : "按纪律",
        ...bookCell(sig.code),
        plan: planByCode.get(sixDigitCode(sig.code)),
        alreadyHeld: holdingByCode.has(sixDigitCode(sig.code)),
        observeOnly: observeOnly || undefined,
      });
    }
  }
  // 2026-11-17 加：账本买了但本页没提的票（挑战者腿、名单截断的第 9 名之后）
  // 补成一行——原来只在脚注写个数，用户在策略跟踪页看到持仓却在本页找不到，对不上。
  for (const t of reconcile.bookOnly) {
    const key = sixDigitCode(t.code);
    const held = holdingByCode.get(key);
    rows.push({
      path: "账本补充",
      pathTone: "text-muted",
      strategy: STYLES.find((style) => style.id === t.style)?.name ?? (t.variant ? `挑战者 ${t.variant}` : "账本策略"),
      name: t.name, code: t.code, id: (t as { id?: string }).id ?? key,
      price: t.entry.toFixed(2),
      priceNote: "买入价",
      why: t.variant ? (t.variant === "foresight" ? "前瞻验证腿" : `挑战者 ${t.variant}`) : "冠军腿 · 本页名单未列",
      approval: "本页未列",
      approvalTone: "wait",
      status: held != null ? "已成交" : "已平仓",
      statusTone: "ok",
      dead: false,
      exit: "按纪律",
      book: `已买 ${t.entry.toFixed(2)}`,
      bookTone: "ok",
    });
  }
  const matrixRows = splitMatrixRows(rows.filter((row) => row.path !== "账本补充"));
  const bookOnlyRows = rows.filter((row) => row.path === "账本补充");
  const signalEmptyState = todaySignalEmptyState({
    date: reviewed.date || null,
    issue: reviewed.issue,
    candidateCount: reviewed.signals.length,
    actionableCount: matrixRows.actionable.length,
    observingCount: matrixRows.observing.length,
  });
  const actionPriorityText = todayActionPriorityText({
    modeKey: mode.key,
    modeTitle: mode.title,
    executableCount: followPlan?.plan?.executableCount,
  });
  const unmatchedHeldCount = reconcile.signalOnly.filter((signal) => holdingByCode.has(sixDigitCode(signal.code))).length;
  const unmatchedNoOpenCount = reconcile.signalOnly.length - unmatchedHeldCount;
  const promo1 = (() => {
    const ds = ladder3.dates;
    const d = ds[ds.length - 1];
    const p = d ? (ladder3.promotion as Record<string, Record<string, { total: number; promoted: number }>>)[d] : null;
    const one = p?.["1"];
    return one && one.total > 0 ? `${((one.promoted / one.total) * 100).toFixed(0)}%` : "—";
  })();

  const executionFallback = (row: Row): string => {
    // 已知的逐票原因优先；不能把账户方案不可用或策略参考价误说成缺执行价。
    return todayExecutionFallbackReason({
      observeOnly: row.observeOnly,
      path: row.path,
      approval: row.approval,
      planAvailable: followPlan?.plan != null,
      ledgerAvailable: !reconcile.missing,
      alreadyHeld: row.alreadyHeld ?? false,
      executionReason: row.executionReason,
    });
  };
  // 阶段名全站统一：这里只说「执行检查」，不和历史表现混成一个「可跟」。
  const executionPassLabel = executionConditionLabel(followPlan?.plan?.mode);

  return (
    <>
    <Frame wide>
      <div className="px-noise flex flex-col gap-3">
        <AdvisorPanel />
        <GroupRoomPanel />
        {/* ── 顶栏：阶段 + 当前模式（熊市=竞价买单 / 牛市=拿住）── */}
        <div className="px-mod4 border border-line bg-surface px-4 py-3">
          <div className="flex flex-wrap items-baseline justify-between gap-3">
            <div className="flex flex-wrap items-baseline gap-3">
              <span className="text-xl font-bold tracking-tight">今天<b className="text-brand">·</b>怎么做</span>
              <span className="px-num text-xs text-muted">
                市场快照 {pool?.date ?? "—"} · {pool?.sealed ? "收盘封印" : "盘中未定"} · <a href="/weather" className="text-brand">市场天气→</a>
              </span>
            </div>
            <span className={"px-st " + (mode.key === "hold_etf" ? "ok" : mode.key === "attack_signal" ? "wait" : "no")}>
              {describeEnvironment(routerInput)}
            </span>
          </div>
          {/* 摘要数字块（2026-12-24 UI 审查）：原来六个数字挤一行小字，现在数字大、标签小，一眼扫完 */}
          <div className="mt-3 grid grid-cols-3 gap-px border border-line bg-line lg:grid-cols-6">
            {[
              { label: "情绪", value: mood.band },
              { label: "候选", value: `${reviewCounts.candidateCount ?? "—"} 只` },
              { label: "审核通过", value: `${reviewCounts.approvedCount ?? "—"} 只`, title: "只按竞价审核通过计数；是否有有效竞价价另看逐票状态" },
              { label: executionConditionLabel(followPlan?.plan?.mode), value: `${followPlan?.plan?.executableCount ?? "—"} 只` },
              { label: "账本成交", value: reconcile.missing ? "不可确认" : `${reconcile.bookTradeCount ?? "—"} 笔`, warn: Boolean(reconcile.missing) },
              { label: "日K理论触价", value: `${reviewed.date ? theoryTouchCount : "—"} 只` },
            ].map((stat) => (
              <div key={stat.label} className="bg-surface px-3 py-2" title={stat.title}>
                <div className="text-[12px] text-muted">{stat.label}</div>
                <div className={"px-num mt-0.5 text-lg font-semibold leading-tight " + (stat.warn ? "text-warn" : "text-fg")}>{stat.value}</div>
              </div>
            ))}
          </div>
        </div>

        <nav aria-label="今日页面快捷入口" className="sticky top-20 z-20 -mx-1 flex gap-1 overflow-x-auto border-b border-line bg-bg/95 px-1 py-1 backdrop-blur md:top-12">
          <a href="#signal-list" className="inline-flex min-h-11 shrink-0 items-center rounded border border-brand/40 bg-brand-soft px-3 py-2 text-[13px] font-medium text-brand-text">逐票执行台</a>
          <a href="#follow-plan" className="inline-flex min-h-11 shrink-0 items-center rounded border border-line px-3 py-2 text-[13px] text-muted hover:bg-surface-2 hover:text-fg">方案与风控</a>
          <a href="#market-context" className="inline-flex min-h-11 shrink-0 items-center rounded border border-line px-3 py-2 text-[13px] text-muted hover:bg-surface-2 hover:text-fg">市场背景</a>
          <a href="#exit-rules" className="inline-flex min-h-11 shrink-0 items-center rounded border border-line px-3 py-2 text-[13px] text-muted hover:bg-surface-2 hover:text-fg">卖出与盯盘</a>
        </nav>

        {/* ── ① 当前模式决策卡：整页第一焦点，一眼知道「现在该干什么」── */}
        <div className={"px-mod4 border px-4 py-4 " + (mode.key === "hold_etf" ? "border-up/50 bg-up-soft" : mode.key === "attack_signal" ? "border-brand/50 bg-surface" : "border-line bg-surface")}>
          <div className="flex flex-wrap items-baseline justify-between gap-2">
            <div>
              <span className="px-num text-[12px] tracking-widest text-brand">当前打法</span>
              <div className="mt-1 text-2xl font-bold tracking-tight">{mode.title}</div>
            </div>
            <div className="flex flex-col items-end gap-1">
              <span className="px-num text-[12px] text-muted">{modeBasis}</span>
              {/* 资金性质切换：写入持久化偏好（推送也读它），同时改URL */}
              <div className="flex items-center gap-1 border border-line px-1 py-0.5">
                <Link
                  to="/today" search={{ horizon: "short" }}
                  onClick={() => void setHorizonPref({ data: { horizon: "short" } })}
                  className={"px-num inline-flex min-h-9 items-center px-3 py-1 text-[13px] " + (horizon === "short" ? "bg-brand font-medium text-bg" : "text-muted hover:text-fg")}
                >短线资金</Link>
                <Link
                  to="/today" search={{ horizon: "long" }}
                  onClick={() => void setHorizonPref({ data: { horizon: "long" } })}
                  className={"px-num inline-flex min-h-9 items-center px-3 py-1 text-[13px] " + (horizon === "long" ? "bg-brand font-medium text-bg" : "text-muted hover:text-fg")}
                >长期资金</Link>
              </div>
            </div>
          </div>
          <p className="mt-2 max-w-[70ch] text-sm leading-relaxed text-fg">{mode.action}</p>
          <div role="status" className="mt-2 border-l-2 border-brand/60 bg-surface2 px-3 py-2 text-[13px] leading-relaxed text-muted">
            <b className="text-fg">行动优先级：</b>{actionPriorityText}
          </div>

          {mode.key === "attack_signal" ? (
            /* 有 t≥2 信号：过判决的真机会，顶到最前 */
            <div className="mt-3 border border-brand/50 bg-surface2 px-3 py-3">
              <div className="px-num text-[12px] tracking-widest text-brand">通过验证的信号</div>
              <div className="mt-2 grid gap-px border border-line bg-line sm:grid-cols-2 lg:grid-cols-3">
                {mode && (dailySignal?.passed ?? []).map((s) => (
                  <div key={s.name} className="bg-surface px-3 py-2.5">
                    <div className="text-[13px] font-semibold">{s.name}</div>
                    <div className="px-num mt-1 text-[12px] text-muted">
                      +{s.meanPct.toFixed(2)}%/笔 · t={s.t.toFixed(2)} · n={s.n}
                    </div>
                  </div>
                ))}
              </div>
              <div className="mt-2 text-[12px] leading-relaxed text-muted">
                {dailySignal?.verdict ?? "判决结果读取中"}。单笔≤20%、按信号规则下单、止损写死。
              </div>
            </div>
          ) : mode.key === "hold_etf" ? (
            <div className="mt-3 border border-line bg-surface2 px-3 py-3 text-[13px] leading-relaxed">
              拿住模式：主力分批买入宽基 ETF（沪深300 / 中证500）后<b className="text-fg">拿住不动</b>，让趋势替你赚钱。温度计跌回空仓区（趋势破坏）才减仓。
            </div>
          ) : mode.key === "dca_bear" ? (
            /* 长期资金定投：不复权口径的全历史回测数据，具体到每只ETF */
            <div className="mt-3 border border-line bg-surface2 px-3 py-3">
              <div className="px-num text-[12px] tracking-widest text-muted">DCA PLAN // 定投计划 · 月投1000元 · 不复权口径IRR · 全历史</div>
              {dcaPlan?.plans?.length ? (
                <table className="px-tbl mt-2">
                  <thead>
                    <tr><th>标的</th><th style={{ textAlign: "right" }}>年限</th><th style={{ textAlign: "right" }}>年化IRR</th><th style={{ textAlign: "right" }}>最大回撤</th><th style={{ textAlign: "right" }}>3年最差</th><th style={{ textAlign: "right" }}>3年最好</th></tr>
                  </thead>
                  <tbody>
                    {dcaPlan.plans.map((p) => (
                      <tr key={p.code}>
                        <td>
                          <button type="button" onClick={() => void openDetail(p.code.startsWith("5") ? "sh" + p.code : "sz" + p.code, p.name)} className="px-name hover:underline">{p.name}</button>
                          <span className="px-code">{p.code}</span>
                        </td>
                        <td className="px-num" style={{ textAlign: "right" }}>{p.years}</td>
                        <td className={"px-num " + ((p.annualPct ?? 0) >= 10 ? "text-up font-bold" : (p.annualPct ?? 0) >= 5 ? "text-up" : "text-muted")} style={{ textAlign: "right" }}>{p.annualPct != null ? `${p.annualPct.toFixed(2)}%` : "—"}</td>
                        <td className="px-num text-down" style={{ textAlign: "right" }}>{p.maxDrawdownPct.toFixed(1)}%</td>
                        <td className={"px-num " + ((p.rolling3yWorstPct ?? 0) >= 0 ? "text-up" : "text-warn")} style={{ textAlign: "right" }}>{p.rolling3yWorstPct != null ? `${p.rolling3yWorstPct.toFixed(1)}%` : "—"}</td>
                        <td className="px-num text-up" style={{ textAlign: "right" }}>{p.rolling3yBestPct != null ? `${p.rolling3yBestPct.toFixed(1)}%` : "—"}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              ) : (
                <div className="mt-2 text-[13px] text-muted">定投计划数据还没生成（收盘后 dca-plan 跑）。</div>
              )}
              <div className="mt-2 border-t border-line pt-2 text-[12px] leading-relaxed text-muted">
                {dcaPlan?.warning ?? "历史回测不代表未来"} · 3年最差为负=定投短期会亏，必须熬3年+；最大回撤-36%~-67%是真实的心理考验。
              </div>
            </div>
          ) : (
            /* 空仓 / 筑底：固定池买单降级为「参考底仓」，筑底期给唯一最优单 */
            (() => {
              // 唯一最优：市盈率最低（估值保护最强）且竞价可成交的那只——
              // 又回到"一个答案"原则，不把11只甩给用户自己选。
              const best = [...actionableBuys].sort((a, b) => {
                const peA = parseFloat(a.reason?.match(/市盈率 ([\d.]+)/)?.[1] ?? "999");
                const peB = parseFloat(b.reason?.match(/市盈率 ([\d.]+)/)?.[1] ?? "999");
                return peA - peB;
              })[0];
              return (
                <div className="mt-3 border border-line bg-surface2 px-3 py-3">
                  {mode.key === "bottom_hold" && best ? (
                    <>
                      <div className="px-num text-[12px] tracking-widest text-muted">筑底底仓 · 若要开始建仓，只选这只（PE最低=估值保护最强）</div>
                      <div className="mt-1.5 flex flex-wrap items-baseline gap-x-4 gap-y-1">
                        <button type="button" onClick={() => void openDetail(best.id, best.name)} className="text-[15px] font-bold hover:underline">{best.name} <span className="px-code">{best.code}</span></button>
                        <span className="px-num text-[13px]">挂 <b className="text-brand">¥{best.auctionPrice!.toFixed(2)}</b></span>
                        <span className="px-num text-[12px] text-muted">{best.reason?.slice(0, 24)}</span>
                      </div>
                      <div className="px-num mt-1 text-[12px] text-muted">
                        小仓≤总资金20% · 一次性建仓即可（名单几乎不变，不用天天换）· 跌破 {best.stop?.toFixed(2) ?? (best.auctionPrice! * 0.9).toFixed(2)} 走
                      </div>
                      <div className="mt-1 text-[12px] leading-relaxed text-warn">
                        ⚠ 个股底仓 vs 宽基ETF（历史实测）：PE最低个股长期年化可跑赢宽基（上峰材料11.9年+7.73%/年 vs 沪深300ETF +3.29%），但最大回撤 -71.8% 远深于 ETF 的 -46.3%——高收益伴随深回撤，且近5年alpha已衰减(+2.21%)，不保证延续。怕深回撤就用定投宽基。
                      </div>
                    </>
                  ) : (
                    <>
                      <div className="px-num text-[12px] tracking-widest text-muted">参考底仓 · 低估值固定池（非每日新机会）</div>
                      <div className="mt-1 text-[12px] leading-relaxed text-muted">
                        这 {actionableBuys.length} 只名单天天几乎一样（PE≤18/PB≤2/市值≥100亿），本质银行beta。只在名单变化时提醒，别为了「每天有票买」反复交易。
                      </div>
                    </>
                  )}
                  {actionableBuys.length > 1 ? (
                    <div className="mt-2 flex flex-wrap gap-x-5 gap-y-1.5 text-[13px]">
                      {actionableBuys.slice(0, 6).map((s) => (
                        <span key={s.id} className="px-num">
                          <button type="button" onClick={() => void openDetail(s.id, s.name)} className="hover:underline">{s.name}</button>
                          <span className="text-muted"> ¥{s.auctionPrice!.toFixed(2)}</span>
                        </span>
                      ))}
                    </div>
                  ) : null}
                  <div className="mt-2 border-t border-line pt-2 text-[12px] leading-relaxed text-muted">
                    {dailySignal?.verdict ?? "判决读取中"}
                  </div>
                </div>
              );
            })()
          )}
        </div>

        {/* ── 今日跟单方案：账户预算 × 未结持仓 × 09:26 审核通过的信号 ──
            回答「按我的资金，今天买什么、买多少股、最多亏多少、什么规则」。 */}
        <div id="follow-plan" className="scroll-mt-24 md:scroll-mt-16">
          <FollowPlanPanel result={followPlan} />
        </div>

        <ZoneHeader
          no="②"
          title="今晨定价"
          when="今日 09:26 竞价审核"
          canAct={stageAfter532()}
          statusLabel={stageAfter532() ? "审核结果已落档" : "等待当日审核"}
          warn="这一区的价是今早竞价定的；开盘后才拿到开盘价，收盘后它就不再变"
        />

        {/* ── 两批票的来历：折叠进矩阵上方的一行说明（2026-11-14 第 13 轮）──
            原来是一整块 143px 的说明 + 标题条，排在矩阵前面：用户打开「今天买什么」
            要先读两段「两条链是什么」才看到票。信息不删，改成折叠。 */}
        <details className="border border-line bg-surface">
          <summary className="cursor-pointer select-none px-3 py-2 text-[12px] text-muted hover:text-fg">
            <span className="px-num tracking-widest text-brand">信号来源</span>
            <span className="ml-2">两套独立扫描 · 重合是巧合不是联动（点开看两条链的来历）</span>
          </summary>
        <div className="grid gap-2 border-t border-line p-2 sm:grid-cols-2">
          <div className="border border-line bg-surface px-3 py-2">
            <div className="flex items-baseline gap-2">
              <span className="px-path text-muted"><PxIcon kind="rocket" color="#22e6ff" /> 前瞻链</span>
              <span className="px-num text-[12px] text-muted">连板 / 封单 · 昨收落档</span>
            </div>
            <p className="mt-1 text-[12px] leading-relaxed text-muted">
              来自昨收后的落档（隔夜持仓），落档之后不改——「昨天定好、开盘前就挂着」的那批，不进竞价审核名单。
            </p>
          </div>
          <div className="border border-line bg-surface px-3 py-2">
            <div className="flex items-baseline gap-2">
              <span className="px-path text-brand-text"><PxIcon kind="blade" color="#22e6ff" /> 信号链</span>
              <span className="px-num text-[12px] text-muted">低估值 / 题材补涨 · 今早 09:26 竞价审核</span>
            </div>
            <p className="mt-1 text-[12px] leading-relaxed text-muted">
              来自今早竞价审核：短线跟题材、中长线跟低估值。和前瞻链是两套独立扫描，没有谁复选谁。
            </p>
            <p className="mt-1 text-[12px] leading-relaxed text-warn">
              短线（题材补涨）一套<b className="text-fg">已淘汰、只结算历史仓</b>，记账进程不会为它建仓
              。所以短线那几行是<b className="text-fg">观察名单</b>，
              不是今天的买入计划——看到它们没进账本，不是丢单。
            </p>
          </div>
        </div>
        </details>

        {/* ── 买入矩阵 ── */}
        <div className="flex flex-wrap items-center gap-3">
          <span className="px-slash">今日候选信号</span>
          <span className="px-st ok">今晨 09:26 竞价审核</span>
          <span className="px-num text-[12px] text-muted">交易日 {reviewed.date || "未知"} · 今晨竞价审核名单</span>
          <span className="h-px flex-1 bg-line" />
          <span className="px-num text-[12px] text-muted">参考价用于对照；可执行触发价与仓位见逐票方案</span>
        </div>

        <div id="signal-list" className="px-mod4 scroll-mt-24 border border-line bg-surface md:scroll-mt-16">
          {!reviewed.date || reviewed.signals.length === 0 || matrixRows.actionable.length === 0 ? (
            <div role={signalEmptyState.tone === "warn" ? "alert" : "status"} className={"m-2 border px-3 py-3 " + (signalEmptyState.tone === "warn" ? "border-warn/50 bg-warn/5" : "border-line bg-surface-2")}>
              <div className={"text-[13px] font-semibold " + (signalEmptyState.tone === "warn" ? "text-warn" : "text-fg")}>{signalEmptyState.title}</div>
              <p className="mt-1 text-[12px] leading-relaxed text-muted">{signalEmptyState.detail}</p>
              {signalEmptyState.tone === "warn" ? <a href="/settings#system-health" className="mt-2 inline-flex text-[12px] text-brand-text underline">查看数据与系统状态 →</a> : null}
            </div>
          ) : null}
          <div className="grid gap-2 p-2 md:hidden">
            {matrixRows.actionable.map((r) => (
              <article key={r.path + r.code} className="border border-line bg-surface-2 p-3">
                <div className="flex flex-wrap items-start justify-between gap-2">
                  <div>
                    <button type="button" onClick={() => void openDetail(r.id, r.name)} className="font-semibold hover:underline">{r.name}</button>
                    <span className="px-code ml-1 text-muted">{r.code}</span>
                    <div className="mt-0.5 text-[12px] text-muted">{r.path} · 策略 {r.strategy} · {r.why}</div>
                  </div>
                  <span className="px-num text-sm font-semibold text-brand">{r.price} {r.priceNote}</span>
                </div>
                <div className="mt-2 grid grid-cols-2 gap-2 border-t border-line pt-2 text-[12px]">
                  <div><span className="text-muted">审核 </span><span className={r.approvalTone === "ok" ? "text-up" : r.approvalTone === "no" ? "text-down" : "text-warn"}>{r.approval}</span></div>
                  <div><span className="text-muted">账本 </span><span className={r.bookTone === "ok" ? "text-up" : r.bookTone === "warn" ? "text-warn" : "text-muted"}>{r.book}</span></div>
                  <div className="col-span-2">
                    <span className="text-muted">执行 </span>
                    {r.plan ? (
                      <div>
                        <div className={"font-medium " + (r.plan.allowed ? "text-up" : "text-warn")}>
                          {r.plan.allowed ? executionPassLabel : `执行检查未通过 · ${r.plan.blockReason ?? "执行检查拦截"}`}
                        </div>
                        <div className="mt-1 grid grid-cols-2 gap-x-3 gap-y-1 text-muted">
                          <span>触发价 ¥{r.plan.entry.toFixed(2)}</span>
                          <span>计划仓位 {r.plan.shares} 股</span>
                          <span>计划金额 ¥{Math.round(r.plan.amount)}</span>
                          <span>止损 ¥{r.plan.stop?.toFixed(2) ?? "—"}</span>
                          <span>目标 ¥{r.plan.target?.toFixed(2) ?? "—"}</span>
                          <span>持有 {r.plan.holdDays ?? "—"} 天</span>
                          <span className="col-span-2">最大亏损 {r.plan.maxLoss != null ? `¥${Math.round(r.plan.maxLoss)}` : "暂不可计算"}</span>
                        </div>
                      </div>
                    ) : <span className="text-muted">{executionFallback(r)}</span>}
                    {r.plan?.trigger ? <details className="col-span-2 mt-1 text-[12px] text-muted"><summary className="cursor-pointer">触发条件</summary><div className="mt-1">{r.plan.trigger}</div></details> : null}
                  </div>
                  <div className="col-span-2 text-muted">日 K 理论状态：{r.status} · {r.exit}</div>
                </div>
              </article>
            ))}
            {matrixRows.observing.length > 0 ? (
              <details className="border border-line px-3 py-2">
                <summary className="cursor-pointer text-[12px] text-muted">观察名单 · {matrixRows.observing.length} 只（只跟踪，不建仓）</summary>
                <div className="mt-2 grid gap-2">
                  {matrixRows.observing.map((r) => (
                    <div key={r.path + r.code} className="border border-line bg-surface-2 p-2.5">
                      <button type="button" onClick={() => void openDetail(r.id, r.name)} className="font-medium hover:underline">{r.name}</button>
                      <span className="px-code ml-1 text-muted">{r.code}</span>
                      <div className="mt-1 text-[12px] text-muted">{r.approval} · 不建仓 · {r.book}</div>
                    </div>
                  ))}
                </div>
              </details>
            ) : null}
            {bookOnlyRows.length > 0 ? (
              <details className="border border-line px-3 py-2">
                <summary className="cursor-pointer text-[12px] text-muted">账本独有成交 · {bookOnlyRows.length} 笔（策略来源与今日审核名单不同）</summary>
                <div className="mt-2 grid gap-2">
                  {bookOnlyRows.map((r) => (
                    <div key={r.path + r.code} className="border border-line bg-surface-2 p-2.5">
                      <button type="button" onClick={() => void openDetail(r.id, r.name)} className="font-medium hover:underline">{r.name}</button>
                      <span className="px-code ml-1 text-muted">{r.code}</span>
                      <div className="mt-1 text-[12px] text-muted">{r.strategy} · {r.why} · 真实成交 {r.book}</div>
                    </div>
                  ))}
                </div>
              </details>
            ) : null}
          </div>
          <div className="hidden overflow-x-auto md:block">
          <p className="hidden px-num py-1 text-[11px] text-muted md:block xl:hidden">表格可横向滚动查看全部列 →</p>
          <table className="px-tbl">
            <thead>
              <tr>
                <th>路 / 策略</th><th>标的</th><th style={{ textAlign: "right" }}>显示价格 / 来源</th><th>依据</th><th>审核</th><th>执行 / 仓位 / 风控</th><th>真实账本</th><th>日 K 理论状态</th>
              </tr>
            </thead>
            <tbody>
              {/* 主矩阵只放「今天可能成交的」：前瞻 + 中长线 + 未放弃的短线。
                  观察行（短线·已淘汰策略）单独折叠在后面——它们永远不建仓，
                  却原先和可买标的同优先级占 8 行 528px（38% 矩阵高度），
                  用户打开「今天买什么」先看到一堆买不了的票（2026-11-14 实测）。 */}
              {matrixRows.actionable.map((r) => (
                <tr key={r.path + r.code} className={(r.dead ? "is-dead " : "") + "px-jitter"}>
                  <td className={"px-path " + r.pathTone}>
                    <span className="inline-flex items-center gap-1.5">
                      <PxIcon
                        kind={r.path === "前瞻" ? "rocket" : r.path === "短线" ? "blade" : "shield"}
                        color={r.dead ? "#ff6ea4" : r.path === "中长线" ? "#a6ff3d" : "#22e6ff"}
                      />
                    {r.path}<small className="block text-[11px] font-normal text-muted">{r.strategy}</small>
                    </span>
                  </td>
                  <td>
                    <button type="button" onClick={() => void openDetail(r.id, r.name)} className="px-name hover:underline">{r.name}</button>
                    <span className="px-code">{r.code}</span>
                  </td>
                  <td className="px-price text-brand">
                    {r.price}
                    {r.priceNote ? <small className="block text-[12px] font-normal text-muted">{r.priceNote}</small> : null}
                  </td>
                  <td className="px-why">{r.why}</td>
                  <td><span className={"px-st " + r.approvalTone}>{r.approval}</span></td>
                  <td className="px-why">
                    {r.plan ? (
                      <>
                        <span className={r.plan.allowed ? "text-up" : "text-warn"}>{r.plan.allowed ? executionPassLabel : "执行检查未通过"}</span>
                        <span className="px-num text-fg"> · {r.plan.allowed ? `触发 ${r.plan.entry.toFixed(2)} · ${r.plan.shares} 股 / ¥${Math.round(r.plan.amount)}` : (r.plan.blockReason ?? "执行检查拦截")}</span>
                        <span className="block text-muted">止损 {r.plan.stop?.toFixed(2) ?? "—"} · 目标 {r.plan.target?.toFixed(2) ?? "—"} · 持有 {r.plan.holdDays ?? "—"} 日 · 最大亏损 {r.plan.maxLoss != null ? `¥${Math.round(r.plan.maxLoss)}` : "—"}</span>
                        {r.plan.trigger ? <details className="mt-1 text-[12px] text-muted"><summary className="cursor-pointer">查看触发条件</summary><div className="mt-1">{r.plan.trigger}</div></details> : null}
                      </>
                    ) : <span className="text-muted">{executionFallback(r)}</span>}
                  </td>
                  <td>
                    <span className={"px-num text-[12px] " + (r.bookTone === "ok" ? "text-brand" : r.bookTone === "warn" ? "text-warn" : "text-muted")}>
                      {r.book}
                    </span>
                  </td>
                  <td className="px-why"><span className={"px-st " + r.statusTone}>{r.status}</span><span className="block text-muted">日 K 推算 · {r.exit}</span></td>
                </tr>
              ))}
              {/* 观察名单：短线腿（已淘汰策略）的票，永远不建仓，折叠起来不占核心位置。
                  用 <details> 保留全部信息——想看的人展开，不看的人不受干扰。 */}
              {matrixRows.observing.length > 0 ? (
                <tr>
                  <td colSpan={8} style={{ padding: 0 }}>
                    <details className="border-t border-line">
                      <summary className="cursor-pointer select-none px-3 py-2 text-[12px] text-muted hover:text-fg">
                        观察名单 · {matrixRows.observing.length} 只（短线腿已淘汰，只跟踪不建仓 · 点开）
                      </summary>
                      <table className="px-tbl w-full">
                        <tbody>
                          {matrixRows.observing.map((r) => (
                            <tr key={r.path + r.code} className="is-dead px-jitter">
                              <td className={"px-path " + r.pathTone}>
                                <span className="inline-flex items-center gap-1.5">
                                  <PxIcon kind="blade" color="#ff6ea4" />
                                  {r.path}
                                </span>
                              </td>
                              <td>
                                <button type="button" onClick={() => void openDetail(r.id, r.name)} className="px-name hover:underline">{r.name}</button>
                                <span className="px-code">{r.code}</span>
                              </td>
                              <td className="px-price text-brand">{r.price}</td>
                              <td className="px-why">{r.why}</td>
                              <td><span className={"px-st " + r.approvalTone}>{r.approval}</span></td>
                              <td className="px-why">观察 · 不建仓</td>
                              <td><span className="px-num text-[12px] text-muted">{r.book}</span></td>
                              <td className="px-why">{r.status} · {r.exit}</td>
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    </details>
                  </td>
                </tr>
              ) : null}
              {bookOnlyRows.length > 0 ? (
                <tr>
                  <td colSpan={8} className="p-0">
                    <details className="border-t border-line">
                        <summary className="cursor-pointer select-none px-3 py-2 text-[12px] text-muted hover:text-fg">账本独有成交 · {bookOnlyRows.length} 笔（策略来源与今日审核名单不同，点开查看）</summary>
                      <table className="px-tbl w-full">
                        <tbody>
                          {bookOnlyRows.map((r) => (
                            <tr key={r.path + r.code}>
                              <td className="px-path text-muted">{r.strategy}</td>
                              <td><button type="button" onClick={() => void openDetail(r.id, r.name)} className="px-name hover:underline">{r.name}</button><span className="px-code">{r.code}</span></td>
                              <td className="px-price text-brand">{r.book}</td>
                              <td className="px-why">{r.why}</td>
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    </details>
                  </td>
                </tr>
              ) : null}
            </tbody>
          </table>
          </div>
          <div className="border-t border-line px-3 py-2 text-[12px] leading-relaxed text-muted">
            前瞻命中 49.1%（基准 46.0%）· 追买 87.9% 跑输 94.4% · 8.3% 一字板买不进 · 低估值线上 20 笔 +3.33pp 但从未回测验证 · 题材补涨 +0.06% 无超额。<b className="text-fg">能买到 ≠ 更能赚。</b>
          </div>
          {/* 对账：把「今天说了什么」和账本「真买了什么」摆在一起，两边不再各说各的。 */}
          <div className="flex flex-wrap items-baseline gap-x-3 gap-y-1 border-t border-line px-3 py-2 text-[12px] leading-relaxed text-muted">
            <span className="px-num tracking-widest text-brand">对账 // {reconcile.date || "日期未知"}</span>
            <span className="text-fg">{reconcileSummary(reconcile)}</span>
            <span>· 未匹配当日成交 {reconcile.signalOnly.length} 只（当前仍持有 {unmatchedHeldCount} · 无未平仓 {unmatchedNoOpenCount}）· 账本独有 {reconcile.bookOnly.length} 笔</span>
            {reconcile.missing ? <span className="text-warn">{reconcile.missing}，「未买」不可信</span> : null}
            <span className="text-muted">「未匹配」只表示当天无同代码成交，不代表当前没持仓；账本独有按笔计。</span>
            <Link to="/strategies/positions" className={scopeNoteLinkClass}>策略追踪 →</Link>
          </div>
          <div className="border-t border-line px-3 py-2 text-[12px] leading-relaxed text-muted">
            「日 K 理论状态」是按当天日 K <b className="text-fg">事后重算的触价情况</b>；「真实账本」是记账进程
            <b className="text-fg">当时记下的真实成交</b>。两者口径不同，列在一起只为对得上号，
            本页不拿理论价冒充成交价，也不改任何买卖。
          </div>
        </div>

        {/* ── 指标带：等宽大数字 ── */}
        <div id="market-context" className="scroll-mt-24 grid grid-cols-3 gap-px overflow-hidden border border-line bg-line sm:grid-cols-6 md:scroll-mt-16">
          {[
            { label: "涨停", value: String(limitUpCount), delta: prev ? delta(limitUpCount, prev.yTotal) : null, tone: "text-fg" },
            { label: "连板", value: String(ladderCount), delta: prev ? delta(ladderCount, prev.yLadder) : null, tone: "text-fg" },
            { label: "最高板", value: String(maxStreak), delta: prev ? delta(maxStreak, prev.yTop) : null, tone: "text-brand" },
            { label: "炸板率", value: breakRate != null ? `${(breakRate * 100).toFixed(0)}%` : "—", delta: null, tone: "text-warn" },
            { label: "封板率", value: sealRate != null ? `${(sealRate * 100).toFixed(0)}%` : "—", delta: null, tone: "text-fg" },
            { label: "涨停情绪(当日)", value: mood.band, delta: null, tone: "text-warn" },
          ].map((k) => (
            <div key={k.label} className="relative bg-surface px-3 pb-3 pt-4">
              <span className="px-ticks" aria-hidden="true" />
              <div className="px-num text-[12px] tracking-widest text-muted">{k.label}</div>
              <div className={"px-num px-chroma px-reel mt-1 text-4xl font-bold leading-none " + k.tone}>{k.value}</div>
              {k.delta ? <div className="px-num mt-1 text-[12px] text-muted">较前值 {k.delta}</div> : null}
            </div>
          ))}
        </div>

        {/* 口径说明：/cycle 的「周期阶段」是另一套量纲。不写清楚，用户会拿
            「今日情绪档 温和」去对「周期阶段 冰点」，以为同一个指标自相矛盾。 */}
        <ScopeNote
          label="今日情绪档"
          collapsible
          link={
            <Link to="/cycle" className={scopeNoteLinkClass}>
              /cycle 周期阶段 →
            </Link>
          }
          after="按 250 日温度分位算、只在收盘后更新；两边口径不同，同名的「冰点 / 退潮」定义也不同。"
        >
          {pool?.date ?? "—"} {pool?.sealed ? "收盘定格" : "盘中快取（收盘前还会变）"} ·
          按炸板率 / 最高板 / 连板数的绝对阈值分五档；四条阈值都不命中就落默认「温和」，不是判出了温和。
        </ScopeNote>

        <details className="scroll-mt-16 border border-line bg-surface">
          <summary className="cursor-pointer select-none px-2 py-1 hover:bg-surface-2">
            <ZoneHeader
              no="①"
              title="昨收依据与历史验证"
              when="昨日 15:10–15:15 写入"
              canAct={false}
              warn="盘面主线、策略战绩和前瞻回验；供复盘参考，不改变今天的执行计划"
            />
          </summary>

        {/* ── 当日主线 + 题材强度（2026-11-12 从总览 / 搬回：合并时漏了这两块）── */}
        <div className="flex flex-wrap items-center gap-3">
          <span className="px-slash">题材强度</span>
          <span className="px-st wait">昨日 15:10</span>
          <span className="h-px flex-1 bg-line" />
          <span className="px-num text-[12px] text-muted">涨停家数多的在前 · 龙头 = 板内涨幅最高且没涨停的那只</span>
        </div>

        <div className="px-mod4 grid gap-0 border border-line bg-surface md:grid-cols-[minmax(0,240px)_1fr]">
          {/* 当日主线：只写一个答案，不给备选 */}
          <div className="border-b border-line px-4 py-3 md:border-b-0 md:border-r">
            <div className="px-num text-[12px] tracking-widest text-brand">昨日主线</div>
            {hotThemes[0] ? (
              <>
                <div className="mt-1 text-xl font-bold leading-tight">{hotThemes[0].name}</div>
                <div className="px-num mt-1 text-3xl font-bold text-brand">{hotThemes[0].limitUp}<span className="ml-1 text-[12px] font-normal text-muted">涨停</span></div>
                <div className="mt-1 text-[12px] text-muted">
                  均涨 {hotThemes[0].avg >= 0 ? "+" : ""}{hotThemes[0].avg.toFixed(1)}% · 成员 {hotThemes[0].n}
                  {hotThemes[0].leader ? <> · 龙头 {hotThemes[0].leader.id ? <StockName id={hotThemes[0].leader.id} name={hotThemes[0].leader.name} source={null} className="text-fg" /> : <b className="text-fg">{hotThemes[0].leader.name}</b>} {hotThemes[0].leader.chg >= 0 ? "+" : ""}{hotThemes[0].leader.chg.toFixed(1)}%</> : null}
                </div>
              </>
            ) : (
              <div className="mt-2 text-sm text-muted">今天没有烧起来的题材。</div>
            )}
          </div>

          {/* 题材强度：一格一只涨停，横条按最强题材归一化 */}
          <div className="px-4 py-3">
            <div className="px-num mb-1 text-[12px] tracking-widest text-brand">题材热度对比</div>
            {hotThemes.length === 0 ? (
              <div className="py-2 text-sm text-muted">题材热度还没算（theme-heat 收盘后跑）。</div>
            ) : (
              hotThemes.map((t) => {
                const max = Math.max(1, ...hotThemes.map((x) => x.limitUp));
                return (
                  <div key={t.name} className="flex items-center gap-3 border-b border-dashed border-line py-1.5 last:border-0">
                    <span className="w-28 shrink-0 truncate text-sm">{t.name}</span>
                    <span className="h-2 min-w-0 flex-1 bg-line">
                      <span className="block h-full bg-brand" style={{ width: `${(t.limitUp / max) * 100}%` }} />
                    </span>
                    <span className="px-num w-8 shrink-0 text-right text-sm text-fg">{t.limitUp}</span>
                    <span className="px-num w-24 shrink-0 truncate text-right text-[12px] text-muted">{t.leader?.id ? <StockName id={t.leader.id} name={t.leader.name} source={null} /> : (t.leader?.name ?? "—")}</span>
                  </div>
                );
              })
            )}
          </div>
        </div>


        {/* ── ② 策略战绩：只显示在跑的（当日有选股落档）策略 ── */}
        {(perf?.perfs?.length ?? 0) > 0 ? (
          <div className="px-mod4 border border-line bg-surface px-4 py-3">
            <div className="flex flex-wrap items-baseline justify-between gap-2">
              <div>
                <span className="px-num text-[12px] tracking-widest text-brand">策略实盘表现</span>
                <span className="ml-2 text-[13px] text-muted">近 5 个交易日真在下单的 {perf!.perfs.length} 个策略 · 账本未平仓 {openTradeCount} 笔</span>
              </div>
              <Link to="/strategies/positions" className={scopeNoteLinkClass}>持仓与收益明细 →</Link>
            </div>
            <div className="mt-2 grid gap-px overflow-hidden border border-line bg-line sm:grid-cols-2 lg:grid-cols-3">
              {perf!.perfs.map((p) => {
                // 全部从账本实测：近 5 日真在下单才算「在跑」，变体是独立策略各占一格。
                const positive = (p.cumRet ?? 0) > 0;
                const winPct = p.winRate == null ? null : Math.round(p.winRate * 100);
                return (
                  <div key={p.id} className="bg-surface px-3 py-2.5">
                    <div className="flex items-baseline justify-between gap-2">
                      <span className="text-[13px] font-semibold">{p.name}</span>
                      <span className="px-num text-[12px] text-brand">近5日 {p.recentN} 笔</span>
                    </div>
                    <div className={"px-num mt-1.5 text-lg font-bold " + (p.cumRet == null ? "text-muted" : positive ? "text-up" : "text-down")}>
                      {p.cumRet == null ? "—" : `${p.cumRet >= 0 ? "+" : ""}${(p.cumRet * 100).toFixed(1)}%`}
                      <span className="ml-1 text-[12px] font-normal text-muted">累计</span>
                    </div>
                    <div className="px-num mt-1 text-[12px] text-muted">
                      胜率 {winPct == null ? "—" : `${winPct}%`} · {p.closed} 笔已平
                      {p.holding > 0 ? ` · 持仓 ${p.holding}` : ""}
                    </div>
                    {p.params ? <div className="px-num mt-0.5 text-[11px] text-muted">参数 {p.params}</div> : null}
                  </div>
                );
              })}
            </div>
            <div className="mt-2 text-[12px] leading-relaxed text-muted">
              // 全部从账本实测：近 5 个交易日真在下单才算「在跑」，不看配置文件。
              变体是独立策略，各占一格——与「账本与持仓」页的策略榜同一口径。
            </div>
          </div>
        ) : null}

        {/* ── ③ 前瞻自证：当时说了什么 → 次日真涨没涨（只留核心落档对照+命中率）── */}
        <div id="proof" className="px-mod4 border border-line bg-surface px-4 py-3">
          <div className="flex flex-wrap items-baseline justify-between gap-2">
            <div>
              <span className="px-num text-[12px] tracking-widest text-brand">前瞻结果回看</span>
              <span className="ml-2 text-[13px] text-muted">收盘后落档、落档不改；次日开盘买、收盘结算，不含未来函数</span>
            </div>
            <span className="px-num text-[12px] text-muted">
              累计落档 {proofPicks} 只 · 命中 {proofHits} · 命中率 <b className={proofRate != null && proofRate >= 50 ? "text-up" : "text-down"}>{proofRate ?? "—"}%</b>
            </span>
          </div>
          {fp ? (
            <div className="mt-2 grid gap-px overflow-hidden border border-line bg-line sm:grid-cols-3">
              {fp.picks.map((k) => {
                const lr = (fp.live?.rows ?? []).find((x) => x.code === k.code);
                const noBuy = lr?.buyFilled === false;
                const gain = lr?.pctFromBuy;
                return (
                  <div key={k.code} className="bg-surface px-3 py-2.5">
                    <div className="flex items-baseline justify-between gap-2">
                      <StockName id={idFromSixDigit(k.code)} name={k.name} source={null} className={"truncate text-[13px] font-semibold " + (noBuy ? "text-muted line-through" : "")} />
                      <span className="px-num text-[12px] text-muted">{k.code}</span>
                    </div>
                    <div className="px-num mt-1.5 text-[12px] leading-relaxed text-muted">
                      选股 {k.basis.close} → 今开 {lr?.buyPrice ?? "—"} → 现价
                    </div>
                    <div className="px-num mt-1 text-sm font-bold">
                      {gain != null ? (
                        <span className={gain >= 0 ? "text-up" : "text-down"}>{gain >= 0 ? "+" : ""}{(gain * 100).toFixed(2)}%</span>
                      ) : (
                        <span className="text-muted">{noBuy ? "一字板·买不进" : "待结算"}</span>
                      )}
                    </div>
                  </div>
                );
              })}
            </div>
          ) : (
            <div className="mt-2 text-[13px] text-muted">还没有落档记录，收盘后会生成。</div>
          )}
          <div className="mt-2 text-[12px] leading-relaxed text-muted">
            // 最近一期落档 {fp?.date ?? "—"} · 命中率须与全市场基准比才有意义；这里只展示自证，不构成推荐。
          </div>
        </div>
        </details>

        <div id="exit-rules" className="scroll-mt-24 md:scroll-mt-16">
        <ZoneHeader
          no="③"
          title="执行与卖出"
          when="买入后每一刻"
          canAct
          warn="这里管的是「什么时候走」，不看它就会忘记止损和到期"
        />

        {/* ── 作战块：纪律 + 盯什么 ── */}
        <div className="flex flex-wrap items-center gap-3">
          <span className="px-slash">执行规则与盘中关注</span>
          <span className="px-st wait">昨日 15:15</span>
          <span className="h-px flex-1 bg-line" />
          <span className="px-num text-[12px] text-muted">纪律写死，盘中不改</span>
        </div>

        <div className="px-mod4 grid gap-0 border border-line bg-surface sm:grid-cols-2">
          <div className="px-4 py-3">
            <div className="px-num mb-2 text-[12px] tracking-widest text-brand">什么时候卖</div>
            <div className="flex gap-2 border-b border-dashed border-line py-1.5 text-sm"><span className="px-num w-16 shrink-0 text-[12px] text-muted">SHORT</span><span>断板，或炸板率升到 40% 以上 → 走。<b className="text-warn">今天 {breakRate != null ? (breakRate * 100).toFixed(0) : "—"}%</b></span></div>
            <div className="flex gap-2 border-b border-dashed border-line py-1.5 text-sm"><span className="px-num w-16 shrink-0 text-[12px] text-muted">LONG</span><span>跌破止损 −8% / 到目标 +10% / 20 日线破位 → 走，先到先走。</span></div>
            <div className="flex gap-2 py-1.5 text-sm"><span className="px-num w-16 shrink-0 text-[12px] text-muted">T+1</span><span>买入当天不卖；第 N 个交易日收盘卖（短线 5 / 中长线 8）。</span></div>
          </div>
          <div className="border-t border-line px-4 py-3 sm:border-l sm:border-t-0">
            <div className="px-num mb-2 text-[12px] tracking-widest text-brand">盘中盯什么</div>
            <div className="flex justify-between gap-3 border-b border-dashed border-line py-1.5 text-sm"><span className="text-muted">监管异动 · 已达线</span><span className="px-num text-warn">{reg.rows.filter((r) => r.level === "已达").length} 只</span></div>
            <div className="flex justify-between gap-3 border-b border-dashed border-line py-1.5 text-sm"><span className="text-muted">题材 · 最热</span><span className="px-num">{hotThemes[0] ? `${hotThemes[0].name} ${hotThemes[0].limitUp}` : "—"}</span></div>
            <div className="flex justify-between gap-3 py-1.5 text-sm"><span className="text-muted">1→2 晋级率</span><span className="px-num">{promo1}</span></div>
          </div>
        </div>
        </div>

        {/* 手机端固定结论条：默认收起成一行的当前打法，点开看详情。 */}
        <details className="px-mobile-bar sm:hidden">
          <summary>
            <span className="px-num text-[12px] text-muted">
              <b className={mode.key === "hold_etf" ? "text-up" : mode.key === "attack_signal" ? "text-brand" : "text-warn"}>{mode.title}</b>
            </span>
            <span className="px-num whitespace-nowrap text-[12px] text-brand">看当前打法 ▾</span>
          </summary>
          <div className="mt-2 border-t border-line pt-2 text-[12px] leading-relaxed text-fg">{mode.action}</div>
        </details>

        <div className="px-ticks-x" aria-hidden="true" />
        <div className="px-barcode" aria-hidden="true" />

        <div className="px-num text-[12px] leading-relaxed text-muted">
          // 买价＝竞价价（能成交）。高开超出该股近 5 日振幅的一半就放弃，不给买不到的挂单价。<br />
          // 前瞻 3 只为自证记录，落档之后不改。本页只陈述已测到的数字，不构成投资建议。
        </div>

      </div>
    </Frame>
    {modal}
    </>
  );
}
