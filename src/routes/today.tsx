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
import { Panel, Tag, thClass, tdClass } from "@/components/terminal";
import { StateBlock } from "@/components/state-block";
import { getMarketSnapshot } from "@/lib/market/limit-up.functions";
import { getRegulatoryRadar, getLadder3Day, type RegulatoryRow, type LadderRow } from "@/lib/market/quotes.functions";
import { getThemeHeat, getLimitUpReasons, getSignalReviewed, getServerJournal, getRegimeThermometer, getDabanSignals, getStrategyPerf, getDailySignal, getDcaPlan, setHorizonPref, type ThemeHeatItem, type SignalReviewed, type LimitUpReasonsPayload } from "@/lib/market/quotes.functions";
import { routeStrategy, describeEnvironment } from "@/lib/market/strategy-router";
import { getForecast, type ForecastPeriod } from "@/lib/market/archive.functions";
import { getFlow } from "@/lib/market/quotes.functions";
import { ScopeNote, scopeNoteLinkClass } from "@/components/scope-note";
import { splitMatrixRows } from "@/lib/market/matrix-split";
import { FILL_STATUS_LABEL, fillStatusTone, type FilledStatus } from "@/lib/market/fill-status";
import { reconcileDay, reconcileSummary, sixDigitCode, type ReconcileDay, type ReconcileSignal } from "@/lib/market/daily-reconcile";
import { StockName } from "@/components/screener/stock-name";
import { idFromSixDigit } from "@/lib/market/markets";


export const Route = createFileRoute("/today")({
  validateSearch: (search: Record<string, unknown>): { horizon?: "long" | "short" } => ({
    horizon: search.horizon === "long" || search.horizon === "short" ? search.horizon : undefined,
  }),
  loader: async () => {
    const [snap, themes, reasons, reviewed, reg, ladder3, forecast, flow, journal, regime, daban, perf, dailySignal, dcaPlan] = await Promise.all([
      getMarketSnapshot().catch(() => ({ snapshot: null, why: "快照读不到" })),
      getThemeHeat().catch(() => ({ date: "", hot: [] as ThemeHeatItem[] })),
      getLimitUpReasons().catch(() => ({ date: "", reasons: {}, sectors: {} }) as LimitUpReasonsPayload),
      getSignalReviewed().catch(() => ({ date: "", ok: 0, warn: 0, skip: 0, signals: [] as SignalReviewed[] })),
      getRegulatoryRadar().catch(() => ({ date: "", rows: [] as RegulatoryRow[] })),
      getLadder3Day().catch(() => ({ dates: [] as string[], ladder: {} as Record<string, Record<string, LadderRow[]>>, promotion: {} })),
      getForecast().catch(() => ({ locked: [] as ForecastPeriod[], backtest: null })),
      getFlow().catch(() => null),
      // 账本只取对账要用的精简字段，不把整本账（22 天 354 笔）塞进 SSR HTML。
      getServerJournal().catch(() => null),
      getRegimeThermometer().catch(() => null),
      getDabanSignals().catch(() => null),
      getStrategyPerf().catch(() => null),
      getDailySignal().catch(() => null),
      getDcaPlan().catch(() => null),
    ]);
    const journalDays: ReconcileDay[] | null = journal
      ? journal.days.map((d) => ({
          date: d.date,
          trades: d.trades.map((t) => ({
            code: t.code, name: t.name, entry: t.entry,
            style: t.style, exit: t.exit,
          })),
        }))
      : null;
    return {
      snap, themes, reasons, reviewed, reg, ladder3, forecast, flow,
      regime,
      daban,
      perf,
      dailySignal,
      dcaPlan,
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


/**
 * 一天的时间轴：每一段写清「什么时候发生、数据什么时候到位」。
 *
 * 为什么要有这个：/today 上同时摆着三种时态的数据——
 *   昨天的落档（15:12 写入，今天开盘才可买）
 *   今早的竞价审核（09:26 写入，决定挂什么价）
 *   盘中的资金（约 1 分钟一更）
 * 不标时间，用户会以为「买 244.80」是现在能挂的价，其实那是今早 9:26 的竞价价。
 *
 * 所以每个节点写两行：上面是动作（几点干什么），下面是数据（几点到哪份文件）。
 */
const DAY_STAGES = [
  { key: "pre", at: "09:15", action: "集合竞价开始", data: "盘中三池开始每 3 分钟采" },
  { key: "auction", at: "09:26", action: "竞价审核 → 定买价", data: "reviewed.json 落盘" },
  { key: "live", at: "09:30", action: "开盘，按价挂单", data: "竞价价即开盘价" },
  { key: "live", at: "15:00", action: "收盘", data: "盘中数据作废，等定盘" },
  { key: "post", at: "15:12", action: "收盘封印", data: "涨停池 / K线落档" },
  { key: "post", at: "15:15", action: "算明天", data: "题材热度 / 监管雷达" },
  { key: "post", at: "次日 09:20", action: "推送明天买什么", data: "读昨日落档" },
];

/** 上海时间 0-1439 分钟数。全仓只认上海时间（session.ts 同口径），不用浏览器本地时区。 */
function shanghaiMinutes(): number {
  const fmt = new Intl.DateTimeFormat("en-GB", { timeZone: "Asia/Shanghai", hour: "2-digit", minute: "2-digit", hourCycle: "h23" });
  const [h, m] = fmt.format(new Date()).split(":").map(Number);
  return h * 60 + m;
}

/** 现在处在一天的哪一段。用来在时间轴上高亮，并决定「现在」区该怎么说。 */
function stageNow(): { key: string; label: string; hint: string } {
  const hm = shanghaiMinutes();
  if (hm < 9 * 60 + 15) return { key: "pre", label: "盘前", hint: "还没有竞价价，矩阵里是待开盘" };
  if (hm < 9 * 60 + 30) return { key: "auction", label: "竞价中", hint: "9:26 审核刚出，价还会跳" };
  if (hm < 15 * 60) return { key: "live", label: "盘中", hint: "挂单价=今早竞价价，成交与否看现价" };
  return { key: "post", label: "盘后", hint: "今天已经结束，下面是明天的依据" };
}

function StageBar({ now }: { now: string }) {
  const st = stageNow();
  return (
    <div className="px-mod4 border border-line bg-surface px-4 py-3">
      <div className="flex flex-wrap items-baseline justify-between gap-2">
        <span className="px-num text-[12px] tracking-widest text-brand">DAY // TIMELINE</span>
        <span className="px-num text-[12px] text-muted">
          数据现状 {now} · 下面每块都标了它是什么时候的
        </span>
      </div>
      <div className="mt-2 grid gap-x-4 gap-y-2 sm:grid-cols-3 lg:grid-cols-7">
        {DAY_STAGES.map((s) => {
          const on = s.key === st.key;
          return (
            <div key={s.at} className={"min-w-0 border-l-2 pl-2 " + (on ? "border-brand" : "border-line")}>
              <div className={"px-num text-[12px] tracking-wider " + (on ? "text-brand" : "text-muted")}>
                {s.at}{on ? " ← 现在" : ""}
              </div>
              <div className={"text-[13px] leading-snug " + (on ? "font-medium text-fg" : "text-muted")}>{s.action}</div>
              <div className="px-num mt-0.5 text-[12px] leading-snug text-muted">{s.data}</div>
            </div>
          );
        })}
      </div>
    </div>
  );
}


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
  warn,
}: {
  no: string;
  title: string;
  when: string;
  canAct: boolean;
  warn: string;
}) {
  return (
    <div className={"flex flex-wrap items-baseline gap-x-3 gap-y-1 border-l-2 py-1 pl-3 " + (canAct ? "border-brand" : "border-line")}>
      <span className="px-num text-[12px] tracking-widest text-brand">{no}</span>
      <span className="text-[15px] font-bold tracking-tight">{title}</span>
      <span className="px-st wait">{when}</span>
      <span className={"px-num text-[12px] " + (canAct ? "text-up" : "text-muted")}>
        {canAct ? "现在可以照着做" : "只作参考，现在不动手"}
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
  const { snap, themes, reasons, reviewed, reg, ladder3, forecast, flow, journalDays, journalWhy, regime, daban, perf, dailySignal, dcaPlan } = Route.useLoaderData();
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
  // 中长线：低估值长腿
  const longSignals = reviewed.signals.filter((s) => s.leg === "long").slice(0, 8);
  const shortSignals = reviewed.signals.filter((s) => s.leg === "short").slice(0, 8);

  // 把「今天说了什么」和账本「后来真买了什么」对上账。
  // 只做展示对齐：signals 用竞价审核名单，账本用 getServerJournal 的精简字段，
  // 关联键是六位 code + 当天日期。理论成交(fill)刻意不传 —— 它不能冒充账本成交价。
  const daySignals: ReconcileSignal[] = reviewed.signals.map((s) => ({
    code: s.code, name: s.name, leg: s.leg,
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
  for (const day of journalDays ?? []) {
    for (const t of day.trades) {
      const key = sixDigitCode(t.code);
      if (t.exit == null && t.entry > 0 && !holdingByCode.has(key)) {
        holdingByCode.set(key, t.entry);
      }
    }
  }

  // ── 三路信号合成一张矩阵（前瞻 / 短线 / 中长线）──
  // 为什么要合成一张：三条腿的价格在同一列，才比得出「今天到底哪几笔能成交」。
  type Row = {
    path: string; pathTone: string; name: string; code: string; id: string;
    price: string; priceNote: string; why: string;
    status: string; statusTone: "ok" | "no" | "wait"; dead?: boolean; exit: string;
    /** 账本真实成交状态；只用账本 entry，绝不用理论成交 fillPrice。 */
    book: string; bookTone: "ok" | "muted" | "warn";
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
      path: "前瞻", pathTone: "text-muted",
      name: k.name, code: k.code.replace(/^(sh|sz|bj)/, ""), id: k.code,
      price: lr?.buyPrice != null ? lr.buyPrice.toFixed(2) : k.basis.close.toFixed(2),
      priceNote: lr?.buyPrice != null ? "今开" : st === "suspended" ? "停牌" : st === "missing" ? "无数据" : "选股价",
      why: `${k.rule} · ${k.basis.streak}板${lr?.fillNote ? ` · ${lr.fillNote}` : ""}`,
      status: statusText,
      statusTone,
      dead: noBuy || st === "suspended" || st === "missing", exit: "当日收盘",
      ...bookCell(k.code),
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
        name: sig.name, code: sig.code, id: sig.id,
        price: skip ? "不追高·放弃" : String(sig.order?.price ?? sig.buyPrice),
        priceNote: skip ? "" : observeOnly ? "观察" : sig.fill?.status === "filled" ? "竞价价" : "可买",
        why: sig.order?.basis ?? sig.order?.skipReason ?? sig.reason.slice(0, 28),
        // 2026-11-17 修：信号快照是 09:26 冻结的，账本后来真买了它不回填——
        // 同一行「待判定」+「已买」自相矛盾。账本有这笔时状态列以账本为准。
        status: observeOnly
          ? "观察·不建仓"
          : skip
            ? "放弃"
            : (bookByCode.get(sixDigitCode(sig.code)) || (holdingByCode.get(sixDigitCode(sig.code)) != null))
              ? "已成交"
              : sig.fill?.status === "filled"
                ? "成交"
                : sig.fill?.status === "missed"
                  ? "未成交"
                  : "待判定",
        statusTone: observeOnly
          ? "wait"
          : skip
            ? "no"
            : (bookByCode.get(sixDigitCode(sig.code)) || (holdingByCode.get(sixDigitCode(sig.code)) != null))
              ? "ok"
              : sig.fill?.status === "filled"
                ? "ok"
                : sig.fill?.status === "missed"
                  ? "no"
                  : "wait",
        dead: skip,
        exit: sig.holdDays ? `第 ${sig.holdDays} 日` : "按纪律",
        ...bookCell(sig.code),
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
      name: t.name, code: t.code, id: (t as { id?: string }).id ?? key,
      price: t.entry.toFixed(2),
      priceNote: "买入价",
      why: t.variant ? (t.variant === "foresight" ? "前瞻验证腿" : `挑战者 ${t.variant}`) : "冠军腿 · 本页名单未列",
      status: held != null ? "已成交" : "已平仓",
      statusTone: "ok",
      dead: false,
      exit: "按纪律",
      book: `已买 ${t.entry.toFixed(2)}`,
      bookTone: "ok",
    });
  }
  // 观察行（短线·已淘汰策略）既不算「可买」也不算「放弃」——它不是今天的买入计划。
  const buyable = rows.filter((r) => !r.dead && !r.observeOnly).length;
  const givenUp = rows.filter((r) => r.dead).length;
  const observing = rows.filter((r) => r.observeOnly).length;
  const promo1 = (() => {
    const ds = ladder3.dates;
    const d = ds[ds.length - 1];
    const p = d ? (ladder3.promotion as Record<string, Record<string, { total: number; promoted: number }>>)[d] : null;
    const one = p?.["1"];
    return one && one.total > 0 ? `${((one.promoted / one.total) * 100).toFixed(0)}%` : "—";
  })();

  return (
    <>
    <Frame wide>
      <div className="px-noise flex flex-col gap-3">
        {/* ═══ 01 今日简况 ═══ */}
        <div className="border-b border-line pb-2 pt-1">
          <span className="px-num text-[14px] tracking-widest text-brand">01 今日简况</span>
          <span className="px-num ml-3 text-[12px] text-muted">当前打法 · 一句话结论 · 前瞻命中</span>
        </div>
        {/* ── 顶栏：阶段 + 当前模式（熊市=竞价买单 / 牛市=拿住）── */}
        <div className="px-mod4 flex flex-wrap items-center justify-between gap-3 border border-line bg-surface px-4 py-3">
          <div className="flex flex-wrap items-baseline gap-3">
            <span className="px-num text-xs tracking-widest text-muted">SYS//TODAY</span>
            <span className="text-xl font-bold tracking-tight">今天<b className="text-brand">·</b>怎么做</span>
            <span className="px-num text-xs text-muted">
              {pool?.date ?? "—"} · {pool?.sealed ? "收盘封印" : "盘中未定"}
            </span>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <span className={"px-st " + (mode.key === "hold_etf" ? "ok" : mode.key === "attack_signal" ? "wait" : "no")}>
              {describeEnvironment(routerInput)}
            </span>
            <span className="px-num text-[12px] text-muted">情绪 {mood.band}</span>
            <span className="px-num text-[12px] text-muted">今日可挂单 {actionableBuys.length} 只</span>
            <span className="px-num text-[12px] text-muted">账本成交 {reconcile.bookTradeCount} 笔</span>
          </div>
        </div>
        <div className="px-hazard" aria-hidden="true" />

        {/* ── ① 当前模式决策卡：整页第一焦点，一眼知道「现在该干什么」── */}
        <div className={"px-mod4 border px-4 py-4 " + (mode.key === "hold_etf" ? "border-up/50 bg-up-soft" : mode.key === "attack_signal" ? "border-brand/50 bg-surface" : "border-line bg-surface")}>
          <div className="flex flex-wrap items-baseline justify-between gap-2">
            <div>
              <span className="px-num text-[12px] tracking-widest text-brand">MODE // 当前打法</span>
              <div className="mt-1 text-2xl font-bold tracking-tight">{mode.title}</div>
            </div>
            <div className="flex flex-col items-end gap-1">
              <span className="px-num text-[12px] text-muted">{modeBasis}</span>
              {/* 资金性质切换：写入持久化偏好（推送也读它），同时改URL */}
              <div className="flex items-center gap-1 border border-line px-1 py-0.5">
                <Link
                  to="/today" search={{ horizon: "short" }}
                  onClick={() => void setHorizonPref({ data: { horizon: "short" } })}
                  className={"px-num px-2 py-0.5 text-[12px] " + (horizon === "short" ? "bg-brand text-bg" : "text-muted hover:text-fg")}
                >短线资金</Link>
                <Link
                  to="/today" search={{ horizon: "long" }}
                  onClick={() => void setHorizonPref({ data: { horizon: "long" } })}
                  className={"px-num px-2 py-0.5 text-[12px] " + (horizon === "long" ? "bg-brand text-bg" : "text-muted hover:text-fg")}
                >长期资金</Link>
              </div>
            </div>
          </div>
          <p className="mt-2 max-w-[70ch] text-[13px] leading-relaxed text-fg">{mode.action}</p>

          {mode.key === "attack_signal" ? (
            /* 有 t≥2 信号：过判决的真机会，顶到最前 */
            <div className="mt-3 border border-brand/50 bg-surface2 px-3 py-3">
              <div className="px-num text-[12px] tracking-widest text-brand">VERIFIED SIGNAL // 过判决信号</div>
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
                    <div className="mt-2 flex flex-wrap gap-x-5 gap-y-1 text-[12px]">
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


        {/* ═══ 02 情绪周期 · 主线 ═══ */}
        <div className="border-b border-line pb-2 pt-1">
          <span className="px-num text-[14px] tracking-widest text-warn">02 情绪周期 · 主线</span>
          <span className="px-num ml-3 text-[12px] text-muted">涨停情绪 / 昨日题材主线</span>
        </div>
        <StageBar now={`${pool?.date ?? "—"} ${pool?.sealed ? "收盘封印" : "盘中未定"}`} />

        {/* ── 指标带：等宽大数字 ── */}
        <div className="grid grid-cols-3 gap-px overflow-hidden border border-line bg-line sm:grid-cols-6">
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

        <ZoneHeader
          no="①"
          title="昨收依据"
          when="昨日 15:10–15:15 写入"
          canAct={false}
          warn="说明昨天钱在哪个题材、哪些票触了异动线；它不进今天挂单价"
        />

        {/* ── 当日主线 + 题材强度（2026-11-12 从总览 / 搬回：合并时漏了这两块）── */}
        <div className="flex flex-wrap items-center gap-3">
          <span className="px-slash">THEMES // STRENGTH</span>
          <span className="px-st wait">昨日 15:10</span>
          <span className="h-px flex-1 bg-line" />
          <span className="px-num text-[12px] text-muted">涨停家数多的在前 · 龙头 = 板内涨幅最高且没涨停的那只</span>
        </div>

        <div className="px-mod4 grid gap-0 border border-line bg-surface md:grid-cols-[minmax(0,240px)_1fr]">
          {/* 当日主线：只写一个答案，不给备选 */}
          <div className="border-b border-line px-4 py-3 md:border-b-0 md:border-r">
            <div className="px-num text-[12px] tracking-widest text-brand">MAIN_LINE</div>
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
            <div className="px-num mb-1 text-[12px] tracking-widest text-brand">STRENGTH</div>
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


        {/* ═══ 03 在跑策略 · 策略持仓 · 策略收益 ═══ */}
        <div className="border-b border-line pb-2 pt-1">
          <span className="px-num text-[14px] tracking-widest text-up">03 在跑策略 · 策略持仓 · 策略收益</span>
          <span className="px-num ml-3 text-[12px] text-muted">战绩 / 挂单矩阵 / 执行纪律</span>
        </div>

        {/* 策略持仓摘要：账本未平仓的笔数 + 按策略分布；收益明细去持仓页看（口径统一，不在这里另算一套）。 */}
        {(() => {
          const openTrades = (journalDays ?? []).flatMap((d) => d.trades).filter((t) => t.exit == null && t.entry > 0);
          const byStyle: Record<string, number> = {};
          for (const t of openTrades) {
            const k = t.style ?? "未分类";
            byStyle[k] = (byStyle[k] ?? 0) + 1;
          }
          return (
            <div className="px-mod4 flex flex-wrap items-center gap-x-4 gap-y-1 border border-line bg-surface px-4 py-2.5">
              <span className="px-num text-[12px] tracking-widest text-brand">持仓</span>
              <span className="px-num text-[13px] text-fg">未平仓 <b className="text-brand">{openTrades.length}</b> 笔</span>
              {Object.entries(byStyle).map(([style, n]) => (
                <span key={style} className="px-num text-[12px] text-muted">{style} {n}</span>
              ))}
              {openTrades.length === 0 ? <span className="px-num text-[12px] text-muted">账本无未平仓</span> : null}
              <Link to="/strategies/positions" className={scopeNoteLinkClass}>持仓与收益明细 →</Link>
            </div>
          );
        })()}

        {/* ── ② 策略战绩：只显示在跑的（当日有选股落档）策略 ── */}
        {(perf?.perfs?.length ?? 0) > 0 ? (
          <div className="px-mod4 border border-line bg-surface px-4 py-3">
            <div className="flex flex-wrap items-baseline justify-between gap-2">
              <div>
                <span className="px-num text-[12px] tracking-widest text-brand">EVIDENCE // 在跑策略战绩</span>
                <span className="ml-2 text-[13px] text-muted">当日有选股落档的策略 · 战绩是它的论据</span>
              </div>
              <Link to="/strategies/positions" className={scopeNoteLinkClass}>持仓与收益明细 →</Link>
            </div>
            <div className="mt-2 grid gap-px overflow-hidden border border-line bg-line sm:grid-cols-2 lg:grid-cols-3">
              {perf!.perfs.map((p) => {
                const positive = p.avg > 0;
                const winPct = Math.round(p.win);
                return (
                  <div key={p.id} className="bg-surface px-3 py-2.5">
                    <div className="flex items-baseline justify-between gap-2">
                      <span className="text-[13px] font-semibold">{p.name}</span>
                      <span className="px-num text-[12px] text-muted">今日 {p.picks} 只</span>
                    </div>
                    <div className={"px-num mt-1.5 text-lg font-bold " + (positive ? "text-up" : "text-down")}>
                      {p.avg >= 0 ? "+" : ""}{p.avg.toFixed(2)}%<span className="ml-1 text-[12px] font-normal text-muted">/笔</span>
                    </div>
                    <div className="px-num mt-1 text-[12px] text-muted">胜率 {winPct}% · {p.n} 笔 · {p.rawName}</div>
                  </div>
                );
              })}
            </div>
          </div>
        ) : null}

        {/* ── ③ 前瞻自证：当时说了什么 → 次日真涨没涨（只留核心落档对照+命中率）── */}
        <div id="proof" className="px-mod4 border border-line bg-surface px-4 py-3">
          <div className="flex flex-wrap items-baseline justify-between gap-2">
            <div>
              <span className="px-num text-[12px] tracking-widest text-brand">PROOF // 前瞻自证</span>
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

        <ZoneHeader
          no="②"
          title="今晨定价"
          when="今日 09:26 竞价审核"
          canAct={stageAfter532()}
          warn="这一区的价是今早竞价定的；开盘后才拿到开盘价，收盘后它就不再变"
        />

        {/* ── 两批票的来历：折叠进矩阵上方的一行说明（2026-11-14 第 13 轮）──
            原来是一整块 143px 的说明 + 标题条，排在矩阵前面：用户打开「今天买什么」
            要先读两段「两条链是什么」才看到票。信息不删，改成折叠。 */}
        <details className="border border-line bg-surface">
          <summary className="cursor-pointer select-none px-3 py-2 text-[12px] text-muted hover:text-fg">
            <span className="px-num tracking-widest text-brand">TWO_CHAINS</span>
            <span className="ml-2">两套独立扫描 · 重合是巧合不是联动（点开看两条链的来历）</span>
          </summary>
        <div className="grid gap-2 border-t border-line p-2 sm:grid-cols-2">
          <div className="border border-line bg-surface px-3 py-2">
            <div className="flex items-baseline gap-2">
              <span className="px-path text-muted"><PxIcon kind="rocket" color="#22e6ff" /> 前瞻链</span>
              <span className="px-num text-[12px] text-muted">连板 / 封单 · 昨收落档</span>
            </div>
            <p className="mt-1 text-[12px] leading-relaxed text-muted">
              来自昨收后的落档（forecast.locked，隔夜持仓），落档之后不改——「昨天定好、开盘前就挂着」的那批，不进竞价审核名单。
            </p>
          </div>
          <div className="border border-line bg-surface px-3 py-2">
            <div className="flex items-baseline gap-2">
              <span className="px-path text-brand-text"><PxIcon kind="blade" color="#22e6ff" /> 信号链</span>
              <span className="px-num text-[12px] text-muted">低估值 / 题材补涨 · 今早 09:26 竞价审核</span>
            </div>
            <p className="mt-1 text-[12px] leading-relaxed text-muted">
              来自今早竞价审核（reviewed.json）：短线跟题材、中长线跟低估值。和前瞻链是两套独立扫描，没有谁复选谁。
            </p>
            <p className="mt-1 text-[12px] leading-relaxed text-warn">
              短线（题材补涨）一套<b className="text-fg">已淘汰、只结算历史仓</b>，记账进程不会为它建仓
              （<code className="px-num">ACTIVE_STYLES=[&quot;value&quot;]</code>）。所以短线那几行是<b className="text-fg">观察名单</b>，
              不是今天的买入计划——看到它们没进账本，不是丢单。
            </p>
          </div>
        </div>
        </details>

        {/* ── 买入矩阵 ── */}
        <div className="flex flex-wrap items-center gap-3">
          <span className="px-slash">BUY_MATRIX</span>
          <span className="px-st ok">今晨 09:26 竞价审核</span>
          <span className="h-px flex-1 bg-line" />
          <span className="px-num text-[12px] text-muted">买价 = 能成交的价 · 高开超过自身振幅即放弃</span>
        </div>

        <div className="px-mod4 overflow-x-auto border border-line bg-surface">
          <table className="px-tbl">
            <thead>
              <tr>
                <th>路</th><th>标的</th><th style={{ textAlign: "right" }}>买价</th><th>依据</th><th>状态</th><th>账本</th><th>走</th>
              </tr>
            </thead>
            <tbody>
              {/* 主矩阵只放「今天可能成交的」：前瞻 + 中长线 + 未放弃的短线。
                  观察行（短线·已淘汰策略）单独折叠在后面——它们永远不建仓，
                  却原先和可买标的同优先级占 8 行 528px（38% 矩阵高度），
                  用户打开「今天买什么」先看到一堆买不了的票（2026-11-14 实测）。 */}
              {splitMatrixRows(rows).actionable.map((r) => (
                <tr key={r.path + r.code} className={(r.dead ? "is-dead " : "") + "px-jitter"}>
                  <td className={"px-path " + r.pathTone}>
                    <span className="inline-flex items-center gap-1.5">
                      <PxIcon
                        kind={r.path === "前瞻" ? "rocket" : r.path === "短线" ? "blade" : "shield"}
                        color={r.dead ? "#ff6ea4" : r.path === "中长线" ? "#a6ff3d" : "#22e6ff"}
                      />
                      {r.path}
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
                  <td><span className={"px-st " + r.statusTone}>{r.status}</span></td>
                  <td>
                    <span className={"px-num text-[12px] " + (r.bookTone === "ok" ? "text-brand" : r.bookTone === "warn" ? "text-warn" : "text-muted")}>
                      {r.book}
                    </span>
                  </td>
                  <td className="px-why">{r.exit}</td>
                </tr>
              ))}
              {splitMatrixRows(rows).actionable.length === 0 ? (
                <tr><td colSpan={7} className="px-why" style={{ padding: 16 }}>今天没有可成交的候选。</td></tr>
              ) : null}
              {/* 观察名单：短线腿（已淘汰策略）的票，永远不建仓，折叠起来不占核心位置。
                  用 <details> 保留全部信息——想看的人展开，不看的人不受干扰。 */}
              {splitMatrixRows(rows).observing.length > 0 ? (
                <tr>
                  <td colSpan={7} style={{ padding: 0 }}>
                    <details className="border-t border-line">
                      <summary className="cursor-pointer select-none px-3 py-2 text-[12px] text-muted hover:text-fg">
                        观察名单 · {splitMatrixRows(rows).observing.length} 只（短线腿已淘汰，只跟踪不建仓 · 点开）
                      </summary>
                      <table className="px-tbl w-full">
                        <tbody>
                          {splitMatrixRows(rows).observing.map((r) => (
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
                              <td><span className={"px-st " + r.statusTone}>{r.status}</span></td>
                              <td><span className="px-num text-[12px] text-muted">{r.book}</span></td>
                              <td className="px-why">{r.exit}</td>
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
          <div className="border-t border-line px-3 py-2 text-[12px] leading-relaxed text-muted">
            前瞻命中 49.1%（基准 46.0%）· 追买 87.9% 跑输 94.4% · 8.3% 一字板买不进 · 低估值线上 20 笔 +3.33pp 但从未回测验证 · 题材补涨 +0.06% 无超额。<b className="text-fg">能买到 ≠ 更能赚。</b>
          </div>
          {/* 对账：把「今天说了什么」和账本「真买了什么」摆在一起，两边不再各说各的。 */}
          <div className="flex flex-wrap items-baseline gap-x-3 gap-y-1 border-t border-line px-3 py-2 text-[12px] leading-relaxed text-muted">
            <span className="px-num tracking-widest text-brand">对账 // {reconcile.date || "日期未知"}</span>
            <span className="text-fg">{reconcileSummary(reconcile)}</span>
            <span>· /today 有账本没买 {reconcile.signalOnly.length} 只 · 账本买了本页没提 {reconcile.bookOnly.length} 笔</span>
            {reconcile.missing ? <span className="text-warn">{reconcile.missing}，「未买」不可信</span> : null}
            <Link to="/strategies/positions" className={scopeNoteLinkClass}>策略追踪 →</Link>
          </div>
          <div className="border-t border-line px-3 py-2 text-[12px] leading-relaxed text-muted">
            「状态」是按当天日 K <b className="text-fg">事后重算的理论成交</b>；「账本」是记账进程
            <b className="text-fg">当时记下的真实成交</b>。两者口径不同，列在一起只为对得上号，
            本页不拿理论价冒充成交价，也不改任何买卖。
          </div>
        </div>

        <ZoneHeader
          no="③"
          title="执行与卖出"
          when="买入后每一刻"
          canAct
          warn="这里管的是「什么时候走」，不看它就会忘记止损和到期"
        />

        {/* ── 作战块：纪律 + 盯什么 ── */}
        <div className="flex flex-wrap items-center gap-3">
          <span className="px-slash">OPS // EXIT · WATCH</span>
          <span className="px-st wait">昨日 15:15</span>
          <span className="h-px flex-1 bg-line" />
          <span className="px-num text-[12px] text-muted">纪律写死，盘中不改</span>
        </div>

        <div className="px-mod4 grid gap-0 border border-line bg-surface sm:grid-cols-2">
          <div className="px-4 py-3">
            <div className="px-num mb-2 text-[12px] tracking-widest text-brand">EXIT / 什么时候卖</div>
            <div className="flex gap-2 border-b border-dashed border-line py-1.5 text-sm"><span className="px-num w-16 shrink-0 text-[12px] text-muted">SHORT</span><span>断板，或炸板率升到 40% 以上 → 走。<b className="text-warn">今天 {breakRate != null ? (breakRate * 100).toFixed(0) : "—"}%</b></span></div>
            <div className="flex gap-2 border-b border-dashed border-line py-1.5 text-sm"><span className="px-num w-16 shrink-0 text-[12px] text-muted">LONG</span><span>跌破止损 −8% / 到目标 +10% / 20 日线破位 → 走，先到先走。</span></div>
            <div className="flex gap-2 py-1.5 text-sm"><span className="px-num w-16 shrink-0 text-[12px] text-muted">T+1</span><span>买入当天不卖；第 N 个交易日收盘卖（短线 5 / 中长线 8）。</span></div>
          </div>
          <div className="border-t border-line px-4 py-3 sm:border-l sm:border-t-0">
            <div className="px-num mb-2 text-[12px] tracking-widest text-brand">WATCH / 盯什么</div>
            <div className="flex justify-between gap-3 border-b border-dashed border-line py-1.5 text-sm"><span className="text-muted">监管异动 · 已达线</span><span className="px-num text-warn">{reg.rows.filter((r) => r.level === "已达").length} 只</span></div>
            <div className="flex justify-between gap-3 border-b border-dashed border-line py-1.5 text-sm"><span className="text-muted">题材 · 最热</span><span className="px-num">{hotThemes[0] ? `${hotThemes[0].name} ${hotThemes[0].limitUp}` : "—"}</span></div>
            <div className="flex justify-between gap-3 py-1.5 text-sm"><span className="text-muted">1→2 晋级率</span><span className="px-num">{promo1}</span></div>
          </div>
        </div>

        {/* 手机端固定结论条：跟双模式口径一致，一屏看完不用往上滚。 */}
        <div className="px-mobile-bar sm:hidden" aria-hidden="true">
          <div className="px-num text-[12px] text-muted">
            <b className={mode.key === "hold_etf" ? "text-up" : mode.key === "attack_signal" ? "text-brand" : "text-warn"}>{mode.title}</b>
          </div>
          <div className="px-num whitespace-nowrap text-[12px] text-brand">看当前打法 ▴</div>
        </div>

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
