/**
 * 这个文件是干什么的：
 * 持仓页。按交易日期分组，每天一块：上面是当天的汇总（开仓笔数、合计数量和
 * 金额、盈亏），下面是这一天的每一笔明细。页头还有一条所有天的合计。
 *
 * 你需要知道的：
 * 原来持仓表是塞在选股页底下的，和策略切换、精选表挤在一起——盯盘时真正要盯的
 * 持仓被压在第三屏。这里把它拆成独立页面，选股页只留一个入口。
 *
 * 金额口径见 lib/market/positions.ts 的注释：**不记仓位大小，每笔按一手（100 股）
 * 折算名义金额**，不是投入的钱。收益率一律扣费。已实现和浮动分开显示。
 */
import { useEffect, useMemo, useState } from "react";
import { createFileRoute, Link, useNavigate } from "@tanstack/react-router";
import { FlaskConical, MoreHorizontal } from "lucide-react";
import { Bar, BarChart, Cell, Line, LineChart, ResponsiveContainer, Tooltip, XAxis, YAxis } from "recharts";
import { StockName } from "@/components/screener/stock-name";
import { Frame } from "@/components/screener/nav";
import { DataStatusBadge, AccountStatus } from "@/components/screener/data-status";
import { StateBlock } from "@/components/state-block";
import { RowMenuPortal, useRowMenu, type RowMenuItem } from "@/components/row-menu";
import { Panel, Stat, Tag, Prog, Table, tdClass, thClass, pctClass } from "@/components/terminal";
import { signedPct, fmtPrice, fmtMoney, toneClass } from "@/lib/market/format";
import { dayReliable, liveGate, recentMean } from "@/lib/market/journal-book";
import { TRACK_NEED } from "@/lib/market/model";
import { planExit } from "@/lib/market/model";
import { dayHeading, groupByDay, needsAction, overallOf, rowReturn, sortByUrgency, tradeState, type PositionRow } from "@/lib/market/positions";
import { ACTIVE_STYLES, STYLES, styleOf } from "@/lib/market/strategies";
import { MAX_RUNNING_PER_STYLE } from "@/lib/market/challenger";
import { Term } from "@/components/term";
import { DEFAULT_RULES, type EarlyRules } from "@/lib/market/rules";
import { shanghaiDate } from "@/lib/market/session";
import { getChallengerRobustness, getChallengerSamples, getChallengers, getDeepValleyPaperView, getGenomeView, getNavHistory, getServerJournal, getUniverse, getSignalCandidates, getSignalLogCodes, getSignalReviewed, getSignalTracking, getShortForms, getStrategyGates, type NavPoint, type SignalCandidate, type SignalReviewed, type SignalTrackItem, type SignalTrackSummary, type ShortFormsData } from "@/lib/market/quotes.functions";
import { reconcileDay, reconcileSummary, sixDigitCode, attributeBookOnlyAll, BOOK_ONLY_LABEL, type ReconcileDay, type ReconcileSignal, type BookOnlyReason } from "@/lib/market/daily-reconcile";
import { SignalFollowBoard, type SignalBoardData } from "@/components/strategy/signal-board";
import { LedgerBoard } from "@/components/strategy/ledger-board";
import { StrategyBoard } from "@/components/strategy/strategy-board";
import type { Challenger } from "@/lib/market/challenger";
import type { ChallengerRobustReport } from "@/lib/market/challenger-robust";
import { CollapsibleSection } from "@/components/collapsible";
import { PageTabs } from "@/components/page-tabs";
import { usePaper, type PaperDay } from "@/lib/paper";
import { useSymbolUi } from "@/lib/ui/symbol-store";
import type { Universe } from "@/lib/market/types";
import { journalTradeIds, slimUniverse } from "@/lib/market/slim-universe";
import { loadIndustry } from "@/lib/market/industry-store";
import { finestIndustry } from "@/lib/market/industry";
import { loadValuationHistory, valuationPosition } from "@/lib/market/pe-history";
import { healthChecks } from "@/lib/market/portfolio-health";
import { PixelHeader } from "@/components/pixel-header";
import { ScopeNote, scopeNoteLinkClass } from "@/components/scope-note";
import { strategyNameOf, type VariantDef } from "@/lib/market/hub";

export const Route = createFileRoute("/strategies/positions")({
  loader: async () => {
    const [universe, journal, nav, chal, samples, robust, sigC, sigR, sigT, sigF, genome, deepValleyPaper, gates] = await Promise.all([
      getUniverse({ data: { refresh: false } }).catch(() => null),
      getServerJournal(),
      // 净值史是收盘后记账进程沉淀的，读不到就当空的——页面显示空态而不是打不开。
      getNavHistory().catch(() => ({ points: [] as NavPoint[] })),
      getChallengers().catch(() => ({ list: [] as Challenger[], champions: {} as Record<string, string>, rule: null })),
      getChallengerSamples().catch(() => ({}) as Record<string, { n: number; target: number; champN: number }>),
      getChallengerRobustness().catch(() => ({}) as Record<string, ChallengerRobustReport>),
      getSignalCandidates().catch(() => ({ signals: [] as SignalCandidate[] })),
      getSignalReviewed().catch(() => ({ signals: [] as SignalReviewed[] })),
      getSignalTracking().catch(() => ({ signalDate: "", trackedDate: "", summary: null as SignalTrackSummary | null, signals: [] as SignalTrackItem[] })),
      getShortForms().catch(() => null as ShortFormsData | null),
      // 策略基因组：给账本入口计数，并在独立纸面面板显示回测/纸面阶段与成交分账。
      // 读不到时空数组不阻断正式账本；链接仍可进入基因组看完整候选档案。
      getGenomeView().catch(() => ({ candidates: [] as import("@/lib/market/strategy-genome").GenomeCandidate[], strategyVerdicts: {} })),
      getDeepValleyPaperView().catch(() => null),
      // 策略闸门停用记录——账本总览的状态登记簿要靠它判断母策略是否已淘汰。
      getStrategyGates().catch(() => ({ gates: {} as Record<string, import("@/lib/market/quotes.functions").StrategyGate> })),
    ]);
    // 组合体检（portfolio-health.ts）要行业归属和 PE 分位：只对未平仓的票查，
    // 数量很小（盯盘上限 10 只），逐只读文件可接受；查不到就 null，检查项如实降级。
    const openTrades = journal.days.flatMap((day) => day.trades).filter((trade) => trade.exit == null && !(trade as { strategyId?: string }).strategyId);
    const [industry, ...valuationHistories] = await Promise.all([
      loadIndustry().catch(() => null),
      ...openTrades.map((trade) => loadValuationHistory(trade.code).catch(() => null)),
    ]);
    const peRanks: Record<string, number> = {};
    openTrades.forEach((trade, index) => {
      const position = valuationPosition(valuationHistories[index] ?? null);
      if (position?.peRank != null) peRanks[trade.id] = position.peRank;
    });
    return {
      // 快照只留账本里出现过的股票（页面只用 byId 查持仓现价），
      // 全量 ~5300 只进 SSR HTML 会让手机端卡死。
      universe: slimUniverse(universe, journalTradeIds(journal)),
      journal,
      nav: nav.points,
      rules: DEFAULT_RULES,
      date: shanghaiDate(),
      chal: chal.list,
      champions: chal.champions,
      chalRule: chal.rule,
      samples,
      robust,
      industry,
      peRanks,
      signals: {
        date: (sigR as { date?: string }).date,
        candidates: sigC.signals,
        reviewed: sigR.signals,
        tracking: sigT,
        forms: sigF,
      } satisfies SignalBoardData,
      // 「今天 /today 说了什么」回看区用的对账数据：只传精简字段，不把整本账塞进 SSR。
      reconcile: reconcileDay({
        date: ("date" in sigR ? sigR.date : "") || shanghaiDate(),
        signals: sigR.signals.map((s): ReconcileSignal => ({
          code: s.code, name: s.name, leg: s.leg, strategy: s.strategy,
          orderPrice: s.order?.price ?? null,
          fillStatus: s.fill?.status,
          verdict: s.verdict,
        })),
        days: journal.days.map((d): ReconcileDay => ({
          date: d.date,
          trades: d.trades.filter((t) => !(t as typeof t & { strategyId?: string }).strategyId).map((t) => ({
            code: t.code, name: t.name, entry: t.entry,
            style: t.style, variant: t.variant, deepScan: t.deepScan, exit: t.exit,
          })),
        })),
        journalWhy: journal.why,
      }),
      // 策略基因组候选数：只给页头入口显示徽标用，不进任何买卖逻辑。
      genomeCount: genome.candidates.length,
      genomeCandidates: genome.candidates.map(({ id, name, status, paperStatus, paperVerdict }) => ({
        id,
        name,
        status,
        paperStatus,
        paperVerdict: paperVerdict ? { reason: paperVerdict.reason } : null,
      })),
      deepValleyPaper,
      // 闸门停用记录：给账本总览判「哪些已淘汰」。
      gates: gates.gates,
      // 「账本买了、/today 没提」的归因依据：当天 signals.jsonl 里出现过的代码。
      // 读不到就是 null → 页面如实标「未留痕」，不替用户猜（P2 报告 §5-①）。
      signalLog: await getSignalLogCodes({
        data: ("date" in sigR ? sigR.date : "") || shanghaiDate(),
      }).catch(() => ({ codes: null as string[] | null, why: "信号日志读不到" })),
    };
  },
  component: Positions,
});
const WEEKDAYS: Record<string, string> = { Mon: "周一", Tue: "周二", Wed: "周三", Thu: "周四", Fri: "周五", Sat: "周六", Sun: "周日" };
const GENOME_STATUS_LABEL: Record<string, string> = {
  proposed: "待回测",
  testing: "样本积累中",
  promoted: "回测通过",
  rejected: "回测未过",
  tombstone: "已退役",
};
const PAPER_STATUS_LABEL: Record<string, string> = {
  queued: "等待纸面名额",
  running: "纸面验证中",
  qualified: "纸面通过·待单独授权",
  rejected: "纸面验证未过",
};

function weekdayOf(date: string): string {
  const match = date.match(/(\d{4})-(\d{2})-(\d{2})/);
  if (!match) return "";
  const d = new Date(`${match[1]}-${match[2]}-${match[3]}T12:00:00+08:00`);
  return WEEKDAYS[new Intl.DateTimeFormat("en-US", { timeZone: "Asia/Shanghai", weekday: "short" }).format(d)] ?? "";
}

/** 把账本摊平成带收益率的行。未卖的去快照里找现价。 */
function buildRows(days: PaperDay[], universe: Universe | null, rules: EarlyRules): PositionRow[] {
  const byId = new Map((universe?.quotes ?? []).map((q) => [q.id, q]));
  const today = shanghaiDate();
  const rows: PositionRow[] = [];
  for (const day of days) {
    for (const trade of day.trades) {
      const live = byId.get(trade.id) ?? null;
      const price = live?.price ?? null;
      const ret = rowReturn(trade.entry, trade.exit, price);
      const exitPrice = trade.exit ?? price;
      // state 判定搬去了 lib/market/positions.ts 的 tradeState()——个股抽屉要用同一份，
      // 两处各写一份迟早出现「持仓页说止损、抽屉说持有」。
      const state = tradeState(trade, day.date, live, today, rules);
      rows.push({
        id: trade.id,
        code: trade.code,
        name: trade.name,
        style: trade.style,
        strategyId: (trade as typeof trade & { strategyId?: string }).strategyId,
        strategyName: (trade as typeof trade & { strategyName?: string }).strategyName,
        variant: trade.variant ?? undefined,
        entry: trade.entry,
        stop: trade.stop,
        target: trade.target,
        hold: trade.hold,
        exit: trade.exit,
        exitDate: trade.exitDate,
        day: day.date,
        signalTime: day.signalTime ?? "",
        live: live ? { price: live.price, chg: live.chg } : null,
        ret,
        state,
        pnl: exitPrice == null ? null : exitPrice - trade.entry,
        // 同期沪深300，用来算有没有跑赢指数
        indexRet: day.indexEntry && day.indexExit ? day.indexExit / day.indexEntry - 1 : null,
      });
    }
  }
  return rows;
}

function TradeTable({
  rows,
  rules,
  caption,
  variants,
}: {
  rows: PositionRow[];
  rules: EarlyRules;
  /** 给读屏器的表格名字。同一张表在「需处理」和各日期分组里都用到，名字要跟着变 */
  caption: string;
  /** challengers.json 的变体定义：变体是独立策略，策略列要显示它自己的名字。 */
  variants: VariantDef[];
}) {
  const navigate = useNavigate();
  const openSymbol = useSymbolUi((s) => s.open);
  const rowMenu = useRowMenu();
  // 和选股页结果表同一套右键菜单：看个股 / 看资金流向 / 复制代码。
  const menuFor = (row: PositionRow): RowMenuItem[] => [
    { label: "看个股", onClick: () => openSymbol(row.id, "positions") },
    { label: "看资金流向", onClick: () => void navigate({ to: "/flow/stocks" }) },
    { label: "复制代码", onClick: () => void navigator.clipboard?.writeText(row.code) },
  ];
  return (
    <>
      <Table className="data-table" caption={caption}>
      <thead>
        <tr className="border-b border-line">
          <th className={thClass("sticky left-0 bg-surface px-2.5 py-1.5 text-left font-normal")}>名称</th>
          <th className={thClass()}>现价</th>
          <th className={thClass()}>涨跌幅</th>
          <th className={thClass()}>买入价</th>
          <th className={thClass()}>收益率</th>
          <th className={thClass()}>盈亏/股</th>
          <th className={thClass()}>卖出价</th>
          <th className={thClass("hidden md:table-cell")}>卖出/止损</th>
          <th className={thClass("hidden md:table-cell")}>策略</th>
        </tr>
      </thead>
      <tbody>
        {rows.map((row) => {
          const levels = row.stop && row.target ? { stop: row.stop, target: row.target } : planExit(row.entry, null, rules);
          const tone = row.state === "止损" ? "down" : row.state === "卖出" ? "up" : "muted";
          return (
            <tr
              key={`${row.day}-${row.id}-${row.exit ?? "open"}`}
              className="border-b border-line last:border-0 hover:bg-surface-2"
              onContextMenu={(event) => rowMenu.openFor(event, menuFor(row))}
            >
              <td data-l="名称" className="sticky left-0 bg-surface px-2.5 py-1.5 text-left">
                <div className="flex items-start justify-between gap-2">
                  <div className="min-w-0">
                    <StockName id={row.id} name={row.name} source="positions" className="font-medium" />
                    <div className="text-xs text-muted">
                      {row.code} · <Tag tone={tone}>{row.state}</Tag>
                    </div>
                  </div>
                  <button
                    type="button"
                    aria-label={`${row.name}更多操作`}
                    aria-haspopup="menu"
                    onClick={(event) => {
                      const rect = event.currentTarget.getBoundingClientRect();
                      rowMenu.openAt(rect.right, rect.bottom, menuFor(row));
                    }}
                    className="shrink-0 rounded p-1 text-muted hover:bg-surface-2 hover:text-fg"
                  >
                    <MoreHorizontal className="size-4" aria-hidden />
                  </button>
                </div>
              </td>
              <td data-l="现价" className={tdClass("font-medium")}>{row.live ? fmtPrice(row.live.price) : "—"}</td>
              <td data-l="涨跌幅" className={tdClass(pctClass(row.live?.chg))}>{row.live ? signedPct(row.live.chg) : "—"}</td>
              <td data-l="买入价" className={tdClass()}>{fmtPrice(row.entry)}</td>
              <td data-l="收益率" className={tdClass(row.ret == null ? "text-muted" : pctClass(row.ret * 100))}>
                {row.ret == null ? "—" : signedPct(row.ret * 100)}
              </td>
              <td data-l="盈亏/股" className={tdClass(row.pnl == null ? "text-muted" : pctClass(row.pnl))}>
                {row.pnl == null ? "—" : row.pnl.toFixed(2)}
              </td>
              <td data-l="卖出价" data-opt className={tdClass("text-muted")}>
                {row.exit != null ? fmtPrice(row.exit) : "—"}
                {row.exitDate ? <div className="text-xs">{row.exitDate.slice(5)}</div> : null}
              </td>
              <td data-l="卖出/止损" data-opt className={tdClass("hidden text-muted md:table-cell")}>
                {fmtPrice(levels.target)} / {fmtPrice(levels.stop)}
              </td>
              <td data-l="策略" data-opt className={tdClass("hidden text-muted md:table-cell")}>
                {strategyNameOf(row as never, variants)}
              </td>
            </tr>
          );
        })}
      </tbody>
      </Table>
      <RowMenuPortal menu={rowMenu.menu} onClose={rowMenu.close} />
    </>
  );
}
const CHAL_STATUS: Record<Challenger["status"], { label: string; className: string }> = {
  running: { label: "在跑", className: "text-fg" },
  promoted: { label: "已转正", className: "text-up" },
  rejected: { label: "已淘汰", className: "text-down" },
  inconclusive: { label: "停跑·未分胜负", className: "text-muted" },
};

/**
 * 冠军-挑战者 + AI 提名面板。挑战者和冠军同一套选股名单、只改出场参数，
 * 攒够 minTrades 笔已平仓后 Welch t 判决（阈值读运行时规则，见面板标题）——判决是记账进程里
 * 预先登记的函数算的，AI 只许提名，不许任命。
 */
function ChallengerPanel({
  list,
  champions,
  samples,
  robust,
  rule,
}: {
  list: Challenger[];
  champions: Record<string, string>;
  samples: Record<string, { n: number; target: number; champN: number }>;
  /** VT3 判决旁路的参数敏感度报告（按挑战者 id），没有评估过的就没有 entry。 */
  robust: Record<string, ChallengerRobustReport>;
  /** 运行时真实生效的判决规则（2026-11-14）：阈值可被 challenger-rule.json 覆盖，
   *  不许在文案里写死——原先写「30 笔 / t≤-2」，实际是 12 笔 / t≤-1.5。 */
  rule: { minTrades: number; promoteT: number; rejectT: number } | null;
}) {
  const styleName = (id: string) => STYLES.find((s) => s.id === id)?.name ?? id;
  const runningCount = list.filter((c) => c.status === "running" || c.status === "promoted").length;
  // 失效的（已淘汰/停跑）不和在跑的混排——用户 2026-10-16：失效的东西单独放。
  const alive = list.filter((c) => c.status === "running" || c.status === "promoted");
  const dead = list.filter((c) => c.status === "rejected" || c.status === "inconclusive");
  const renderRow = (c: Challenger) => {
    const st = CHAL_STATUS[c.status];
    const isChampion = champions[c.style] === c.id;
    const sample = samples[c.id];
    const rb = robust[c.id];
    return (
      <li key={c.id} className="py-1">
        <div className="flex flex-wrap items-baseline gap-x-2 text-xs">
          <span className={`shrink-0 ${st.className}`}>{st.label}</span>
          <span className="font-medium">
            {c.name}
            {isChampion ? <span className="ml-1 text-[12px] text-brand-text">现任冠军</span> : null}
          </span>
          <span className="text-muted">
            {styleName(c.style)} · 持有{c.holdDays ?? "沿用冠军"}天 · 止损{c.stopPct ?? "沿用冠军"}% · 目标
            {c.targetPct ?? "沿用冠军"}%
          </span>
          {rb ? (
            <span
              className={
                rb.fragile === true
                  ? "text-amber-600 dark:text-amber-400"
                  : "text-muted"
              }
              title={rb.note}
            >
              {rb.fragile === true ? "⚠️ 参数悬崖" : rb.fragile === false ? "参数平台" : "敏感度样本不足"}
            </span>
          ) : null}
          {rb?.pbo != null ? (
            <span
              className={rb.pbo >= 0.5 ? "text-amber-600 dark:text-amber-400" : "text-muted"}
              title={`PBO（回测过拟合概率，CSCV ${rb.pboSplits} 切分）：这套参数是数据挖掘出来的运气成分占比。越低越好，≥50% 说明参数大概率是拟合出来的，转正判决要打个问号。只标注，不改判决。`}
            >
              PBO {Math.round(rb.pbo * 100)}%
            </span>
          ) : null}
          {c.note ? <span className="w-full text-[12px] text-muted">{c.note}</span> : null}
        </div>
        {/* 挑战者进化进度条：用真实样本数 / 目标数，和上面「样本 n/target」同一口径。
            没攒到样本的挑战者不画条（样本本身就是空，画 0 条是假进度）。 */}
        {sample ? (
          <div className="mt-1.5 flex items-center gap-2">
            <Prog value={sample.n / sample.target} />
            <span className="num shrink-0 text-[12px] text-muted">样本 {sample.n}/{sample.target} · 冠军 {sample.champN}/{sample.target}</span>
          </div>
        ) : null}
      </li>
    );
  };
  return (
    <Panel
      title="冠军-挑战者"
      note={`${runningCount} 个在跑 · 转正要 Welch t ≥ ${rule?.promoteT ?? "?"}（${rule?.minTrades ?? "?"} 笔已平仓）`}
      bodyClassName="px-3 py-2"
    >
      {alive.length > 0 ? (
        <ul className="space-y-1">{alive.map(renderRow)}</ul>
      ) : (
        <p className="text-xs text-muted">还没有在跑的挑战者，这一块暂时是空的。等自动进化或手动跑一轮完整进化后，这里会列出新的候选。</p>
      )}
      {/* 判决功效提醒（2026-11-14）：光有「样本 n/12」会让人以为攒够就能判。
          实测单笔收益标准差 ~10%，12 笔只能检出 ≥11.5pp 的差异，而这类调整
          典型效果只有 3pp——攒够也判不出来。这句必须写在进度条旁边，
          否则用户会一直等一个永远不来的判决。 */}
      <p className="mt-2 border-t border-line pt-2 text-[11px] leading-relaxed text-muted">
        判决功效提醒：单笔收益标准差约 10%，每侧 {rule?.minTrades ?? "?"} 笔只能检出
        <b className="text-fg"> ≥11.5pp </b>的差异，而改止损/持有期这类调整的典型效果约 3pp。
        <b className="text-warn">所以样本攒够了也大概率判不出来</b>——这里的「样本 n/{rule?.minTrades ?? "?"}」
        只能说明在攒，不等于判得准。完整的功效数与所需样本量见「设置与状态」的系统体检。
      </p>
      {dead.length > 0 ? (
        <CollapsibleSection
          className="mt-2"
          storageKey="ch-collapse-dead-challengers"
          defaultOpen={false}
          headerClassName="bg-surface-2"
          header={
            <>
              <h2 className="text-xs font-medium">已出结果（不再在跑）</h2>
              <p className="text-[12px] text-muted">{dead.length} 个 · 淘汰或停跑，记录保留</p>
            </>
          }
        >
          <ul className="space-y-1 px-3 py-2">{dead.map(renderRow)}</ul>
        </CollapsibleSection>
      ) : null}
      <p className="mt-2 border-t border-line pt-2 text-xs">
        <Link to="/ai" className="text-brand hover:underline">小机</Link>
          （AI 提名挑战者、配接口 → 小机的岗位/大脑页）
      </p>
    </Panel>
  );
}

/**
 * 持仓结构（X-ray）：两个图把「钱在哪、哪天赚的」一眼铺开（学 Vibe-Research
 * 的 portfolio X-ray 思路，图表用本页已有的 recharts）。
 * ① 每日盈亏柱：按开仓日分组的总收益率，红赚绿亏。
 * ② 未平仓按策略分布：只数笔数——这套模拟盘不记仓位大小，按金额分是假精确。
 * 规则层面的组合风险看上面的「组合体检」面板，这个面板只看结构。
 */
function XrayPanel({ groups, openRows, variants }: { groups: ReturnType<typeof groupByDay>; openRows: PositionRow[]; variants: VariantDef[] }) {
  const daily = groups
    .filter((group) => group.total != null)
    .map((group) => ({ date: group.date.slice(5), pct: (group.total ?? 0) * 100 }))
    .reverse();
  const buckets = new Map<string, { name: string; count: number; chgSum: number; chgN: number }>();
  for (const row of openRows) {
    const style = styleOf(row as never);
    if (!style) continue;
    // foresight 借用 relay 的 style，但统计上必须单列（否则混进「次日补涨」桶）。
    const name = strategyNameOf(row as never, variants);
    const bucket = buckets.get(name) ?? { name, count: 0, chgSum: 0, chgN: 0 };
    bucket.count += 1;
    if (row.live?.chg != null) {
      bucket.chgSum += row.live.chg;
      bucket.chgN += 1;
    }
    buckets.set(name, bucket);
  }
  const styles = [...buckets.values()].sort((a, b) => b.count - a.count);
  const maxCount = Math.max(1, ...styles.map((bucket) => bucket.count));

  return (
    <Panel
      title="持仓结构"
      note={<span>每天盈亏 + 未平仓策略分布 · 口径和上面分组一致</span>}
      bodyClassName="px-3.5 py-3"
    >
      {daily.length >= 2 ? (
        <div className="h-44">
          <ResponsiveContainer width="100%" height="100%">
            <BarChart data={daily} margin={{ top: 4, right: 0, bottom: 0, left: 0 }}>
              <XAxis
                dataKey="date"
                tick={{ fontSize: 10, fill: "var(--color-muted)" }}
                tickLine={false}
                axisLine={false}
                minTickGap={32}
              />
              <YAxis
                tick={{ fontSize: 10, fill: "var(--color-muted)" }}
                tickLine={false}
                axisLine={false}
                width={44}
                tickFormatter={(v: number) => `${v.toFixed(1)}%`}
              />
              <Tooltip
                cursor={{ fill: "var(--color-surface-2)" }}
                contentStyle={{ background: "var(--color-surface)", border: "1px solid var(--color-line)", borderRadius: 6, fontSize: 12 }}
                labelStyle={{ color: "var(--color-muted)" }}
                formatter={(value) => [typeof value === "number" ? signedPct(value) : "—", "当天合计盈亏"]}
              />
              <Bar dataKey="pct" radius={[2, 2, 0, 0]}>
                {daily.map((row) => (
                  <Cell key={row.date} fill={row.pct >= 0 ? "var(--color-up)" : "var(--color-down)"} />
                ))}
              </Bar>
            </BarChart>
          </ResponsiveContainer>
        </div>
      ) : (
        <p className="text-xs text-muted">攒够两个开仓日才画每日盈亏柱。</p>
      )}

      {styles.length > 0 ? (
        <div className="mt-3 border-t border-line pt-3">
          <h3 className="mb-2 text-xs text-muted">未平仓 {openRows.length} 只 · 按策略（按笔数，不按金额）</h3>
          <ul className="flex flex-col gap-1.5">
            {styles.map((bucket) => (
              <li key={bucket.name} className="flex items-baseline gap-2 text-xs">
                <span className="w-16 shrink-0 truncate">{bucket.name}</span>
                <span className="h-2.5 shrink-0 rounded bg-brand/70" style={{ width: `${(bucket.count / maxCount) * 40 + 8}%` }} aria-hidden />
                <span className="tabular-nums text-muted">{bucket.count} 只</span>
                <span className={bucket.chgN > 0 ? pctClass(bucket.chgSum / bucket.chgN) : "text-muted"}>
                  今日均值 {bucket.chgN > 0 ? signedPct(bucket.chgSum / bucket.chgN) : "—"}
                </span>
              </li>
            ))}
          </ul>
        </div>
      ) : (
        <p className="mt-3 border-t border-line pt-3 text-xs text-muted">当前没有未平仓的票。</p>
      )}
    </Panel>
  );
}

/**
 * 组合体检（学 Vibe-Research 的 portfolio health check）：六条规则检查持仓组合——
 * 只数、集中度、行业暴露、行情缺口、估值分位、连亏。全是确定性规则，不依赖 AI；
 * 口径和 positions.ts 一致（每笔按一手 100 股折算名义金额，不是投入的真钱）。
 * 放在「体检」tab 最上面：先读文字结论，再展开下面的图看细节。
 */
function HealthPanel({
  rows,
  priceOf,
  industry,
  peRanks,
  dayNet,
}: {
  rows: PositionRow[];
  priceOf: (id: string) => number | null;
  industry: import("@/lib/market/industry").IndustryIndex | null;
  peRanks: Record<string, number>;
  /** 按开仓日先后排的合计盈亏（已实现+浮动），旧在前。null 的天被调用方剔掉。 */
  dayNet: number[];
}) {
  const checks = useMemo(
    () =>
      healthChecks({
        rows,
        priceOf,
        // 行业/估值查不到就传 undefined——对应检查项安静跳过，不装成「查过了」。
        industryNameOf: industry ? (id) => finestIndustry(industry, id)[0]?.name ?? null : undefined,
        peRankOf: Object.keys(peRanks).length > 0 ? (id) => peRanks[id] ?? null : undefined,
        dayNet,
      }),
    [rows, priceOf, industry, peRanks, dayNet],
  );
  const toneOf = { ok: "muted", info: "brand", warn: "warn" } as const;
  const labelOf = { ok: "正常", info: "留意", warn: "注意" } as const;
  return (
    <Panel
      title="组合体检"
      note={<span>六条规则 · 全确定性，不依赖 AI · 阈值可在 portfolio-health.ts 调</span>}
      bodyClassName="px-3.5 py-3"
    >
      <ul className="flex flex-col gap-1.5">
        {checks.map((check) => (
          <li key={check.title} className="flex items-baseline gap-2 text-xs">
            <Tag tone={toneOf[check.level]}>{labelOf[check.level]}</Tag>
            <span className="shrink-0 font-medium">{check.title}</span>
            <span className="text-muted">{check.detail}</span>
          </li>
        ))}
      </ul>
      <p className="mt-2 border-t border-line pt-2 text-[12px] leading-relaxed text-muted">
        占比用的是名义金额：这套模拟盘不记仓位大小，每笔按一手（100 股）折算，不是投入的钱。
        「连亏」按开仓日算，不是日历日。规则只摆事实，不给买卖建议。
      </p>
    </Panel>
  );
}

/** 收益归因的一行。现役表和「已下线」折叠区共用同一渲染，口径不可能跑偏。 */type AttrRow = {
  style: string;
  name: string;
  count: number;
  winRate: number;
  avg: number;
  best: number;
  worst: number;
};

function attrRow(row: AttrRow) {
  return (
    <tr key={row.name} className="border-b border-line last:border-0 hover:bg-surface-2">
      <td data-l="策略" className="sticky left-0 bg-surface px-2.5 py-1.5 text-left font-medium">{row.name}</td>
      <td data-l="笔数" className={tdClass("tabular-nums")}>{row.count}</td>
      <td data-l="胜率" className={tdClass()}>{(row.winRate * 100).toFixed(1)}%</td>
      <td data-l="平均盈亏" className={tdClass(pctClass(row.avg * 100))}>{signedPct(row.avg * 100)}</td>
      <td data-l="最佳" className={tdClass(pctClass(row.best * 100))}>{signedPct(row.best * 100)}</td>
      <td data-l="最差" className={tdClass(pctClass(row.worst * 100))}>{signedPct(row.worst * 100)}</td>
    </tr>
  );
}

/**
 * 回测结论速览的判定行。数字逐字抄自 data/backtest/baseline-2026-10-25.txt
 * （回测管道三口径修复后重跑的基线），不许手改——下次重跑基线时整表替换。
 * alpha = 同期全池超额（百分点）；t = Welch t；null = 本基线测不了。
 * ⚠️ 旧口径结论（中期反转 +1.03%、t=5.06）已被这份基线推翻，别再引用。
 * 2026-11-05 二代换代（STRATEGY-GEN2）：现役只剩 breakout+value 两套，其余四套按一代
 * 判决书淘汰——表里保留它们是历史对照，不是"还在跑"。
 */
type BaselineRow = { name: string; kind: "live" | "variant" | "retired"; alpha: number | null; t: number | null; count?: number; note?: string };
const BASELINE_2026_10_25: BaselineRow[] = [
  { name: "启动前期", kind: "retired", alpha: 0.19, t: 1.26, count: 1145 },
  { name: "趋势回踩", kind: "retired", alpha: -0.08, t: -0.39, count: 1293 },
  { name: "放量突破", kind: "live", alpha: 0.8, t: 1.85, count: 177 },
  { name: "低估值", kind: "live", alpha: null, t: null, note: "回测期几乎买不到，无样本" },
  { name: "中期反转", kind: "retired", alpha: 0.14, t: 1.1, count: 2234, note: "旧口径 +1.03%/t=5.06 已被管道修复推翻" },
  { name: "次日补涨", kind: "retired", alpha: null, t: null, note: "尾盘冻结机制，不在本基线表内" },
  { name: "突破·早期版", kind: "variant", alpha: 1.24, t: 2.57, count: 154 },
  { name: "突破·排天量", kind: "variant", alpha: 0.82, t: 2.03, count: 198 },
  { name: "反转·加收阳", kind: "variant", alpha: -1.04, t: -2.53, count: 129 },
  { name: "反转·企稳版", kind: "variant", alpha: -1.41, t: -1.32, count: 9 },
];

/** 判定和回测页同一把尺：|t| ≥ 2 才算测出超额，|t| < 2 等于没测出来。 */
function verdictOf(t: number | null): { label: string; tone: "up" | "down" | "muted" } {
  if (t == null) return { label: "—", tone: "muted" };
  if (t >= 2) return { label: "过线", tone: "up" };
  if (t <= -2) return { label: "反向显著", tone: "down" };
  return { label: "未测出", tone: "muted" };
}

/**
 * 「今日对照」回看区：把 /today 的信号名单和本页的账本成交摆在一起。
 * 只展示，不提供补买/同步按钮 —— P0 阶段一律不写账本。
 * 账本成交价只用 entry；理论成交(fill)是事后按日 K 重算的，不进这一列。
 */
function TodayReconcilePanel({
  r,
  logCodes,
  logWhy,
}: {
  r: import("@/lib/market/daily-reconcile").ReconcileResult;
  logCodes: string[] | null;
  logWhy: string | null;
}) {
  // 归因：把「账本买了、/today 没提」逐笔分类，用户不用自己猜为什么没对上。
  const codeSet = logCodes ? new Set(logCodes) : null;
  const reasons = attributeBookOnlyAll(r.bookOnly, codeSet);
  const reasonTone: Record<BookOnlyReason, string> = {
    foresight: "text-brand",
    experiment: "text-warn",
    retired: "text-muted",
    intraday: "text-brand",
    unknown: "text-muted",
  };
  const signalOutcome = (signal: ReconcileSignal): string => {
    if (r.missing) return "账本不可核";
    if (signal.leg === "short") return "观察 · 不建仓";
    if (signal.verdict === "skip") return "审核未通过";
    if (signal.verdict === "warn") return "审核需留意";
    if (signal.orderPrice == null) return "不追高 · 放弃";
    return "未见账本成交";
  };
  const Line = ({ id, name, code, strategy, tail, tone }: { id: string; name: string; code: string; strategy?: string; tail: string; tone: string }) => (
    <div className="flex flex-wrap items-baseline gap-x-2 gap-y-0.5 border-b border-dashed border-line py-1.5 last:border-0 text-[13px]">
      <StockName id={id} name={name} source="positions" className="text-fg" />
      <span className="px-num text-[12px] text-muted">{code}</span>
      {strategy ? <span className="text-[11px] text-muted">{strategy}</span> : null}
      <span className={"px-num ml-auto text-[12px] " + tone}>{tail}</span>
    </div>
  );
  return (
    <Panel title={`今日对照 · ${r.date || "日期未知"}`} note="只看对得上对不上，不改任何买卖">
      <div className="px-3 py-2">
        <div className="px-num text-[13px] text-fg">{reconcileSummary(r)}</div>
        <div className="mt-1 text-[12px] text-muted">
          交易日 {r.date || "未知"} · 信号源为 09:26 竞价审核（reviewed.json） · 账本源为 getServerJournal ·
          按六位代码对齐；「未匹配当日成交」不代表当前无持仓。账户执行检查在「今日行动」，本页只核对真实成交与持仓。
        </div>
        {r.missing ? <div className="mt-1 text-[12px] text-warn">{r.missing}</div> : null}
        <div className="mt-2 grid gap-3 sm:grid-cols-3">
          <div>
            <div className="px-num mb-1 text-[12px] tracking-widest text-brand">两边都有 · {r.matched.length}</div>
            {r.matched.length === 0 ? <div className="text-[12px] text-muted">今天没有重合的票</div> : null}
            {r.signalRows.filter((x) => x.bookTrade != null).map((x) => (
              <Line key={x.signal.code} id={x.signal.code} name={x.signal.name} code={sixDigitCode(x.signal.code)} strategy={x.signal.strategy} tail={`账本 ${x.bookTrade!.entry.toFixed(2)}`} tone="text-brand" />
            ))}
          </div>
          <div>
            <div className="px-num mb-1 text-[12px] tracking-widest text-muted">审核信号未匹配当日成交 · {r.signalOnly.length}</div>
            {r.signalOnly.length === 0 ? <div className="text-[12px] text-muted">无</div> : null}
            {r.signalOnly.slice(0, 5).map((s) => (
              <Line key={s.code} id={s.code} name={s.name} code={sixDigitCode(s.code)} strategy={s.strategy} tail={signalOutcome(s)} tone="text-muted" />
            ))}
            {r.signalOnly.length > 5 ? (
              <details className="mt-1 text-[12px] text-muted">
                <summary className="cursor-pointer">展开其余 {r.signalOnly.length - 5} 只</summary>
                <div className="mt-1">
                  {r.signalOnly.slice(5).map((s) => (
                    <Line key={s.code} id={s.code} name={s.name} code={sixDigitCode(s.code)} strategy={s.strategy} tail={signalOutcome(s)} tone="text-muted" />
                  ))}
                </div>
              </details>
            ) : null}
          </div>
          <div>
            <div className="px-num mb-1 text-[12px] tracking-widest text-warn">账本独有成交 · {r.bookOnly.length} 笔</div>
            {r.bookOnly.length === 0 ? <div className="text-[12px] text-muted">无</div> : null}
            {r.bookOnly.slice(0, 5).map((t, i) => (
              <Line key={t.code + i} id={t.code} name={t.name} code={sixDigitCode(t.code)} strategy={t.variant ?? t.style} tail={`${BOOK_ONLY_LABEL[reasons[i]]} · ${t.entry.toFixed(2)}`} tone={reasonTone[reasons[i]]} />
            ))}
            {r.bookOnly.length > 5 ? (
              <details className="mt-1 text-[12px] text-muted">
                <summary className="cursor-pointer">展开其余 {r.bookOnly.length - 5} 笔</summary>
                <div className="mt-1">
                  {r.bookOnly.slice(5).map((t, i) => {
                    const reasonIndex = i + 5;
                    return <Line key={t.code + reasonIndex} id={t.code} name={t.name} code={sixDigitCode(t.code)} strategy={t.variant ?? t.style} tail={`${BOOK_ONLY_LABEL[reasons[reasonIndex]]} · ${t.entry.toFixed(2)}`} tone={reasonTone[reasons[reasonIndex]]} />;
                  })}
                </div>
              </details>
            ) : null}
            {r.bookOnly.length > 0 && codeSet == null ? (
              <div className="mt-1 text-[12px] text-muted">归因读不到信号日志：{logWhy ?? "未知原因"}，一律标「未留痕」</div>
            ) : null}
          </div>
        </div>
        <ScopeNote
          label="理论成交与真实成交"
          variant="footnote"
          className="mt-3"
          link={
            <Link to="/today" hash="signal-list" className={scopeNoteLinkClass}>去 /today 看名单 →</Link>
          }
        >
          「账本」是记账进程当时记下的真实成交；/today 页面上的「成交」是按当日日 K
          <b className="text-fg">事后重算的理论成交</b>，两者口径不同，不互相冒充。本页数字来自账本；
          候选数、审核通过数和账户执行条件通过数不合并成一个「可跟」总数。
        </ScopeNote>
      </div>
    </Panel>
  );
}

function Positions() {
  const { universe, journal, nav, rules, date, chal, champions, samples, robust, industry, peRanks, signals, reconcile, genomeCount, genomeCandidates, deepValleyPaper, signalLog, chalRule, gates } = Route.useLoaderData();
  const [ready, setReady] = useState(false);
  useEffect(() => {
    // rehydrate() 有时返回 void、有时返回 Promise，两种都当成「读完了」
    const done = usePaper.persist.rehydrate();
    if (done instanceof Promise) void done.then(() => setReady(true));
    else setReady(true);
  }, []);


  // 2026-10-25 两本账对齐后：服务端账是唯一正账，读不到就明示空态+原因，
  // 不再拿本机浏览器账顶替。顶替过一次的代价见 quotes.functions.ts
  // getServerJournal 头注（2026-10-05：页面显示成「账本全是 0」，
  // 真实原因是没登录，服务端那边 71 笔好好地躺着）。
  const onServer = journal.personal;
  const journalDays = journal.days;
  const days = journalDays
    .map((day) => ({ ...day, trades: day.trades.filter((trade) => !(trade as typeof trade & { strategyId?: string }).strategyId) }))
    .filter((day) => day.trades.length > 0);
  const rows = useMemo(() => buildRows(days, universe, rules), [days, universe, rules]);
  const genomeRows = useMemo(
    () => buildRows(journalDays, universe, rules).filter((row) => Boolean(row.strategyId)),
    [journalDays, universe, rules],
  );
  const genomePaperCounts = useMemo(() => {
    const counts: Record<string, { open: number; closed: number }> = {};
    for (const row of genomeRows) {
      const id = row.strategyId ?? "";
      if (!id) continue;
      const count = counts[id] ?? { open: 0, closed: 0 };
      if (row.exit == null) count.open++;
      else count.closed++;
      counts[id] = count;
    }
    return counts;
  }, [genomeRows]);
  const formalOpenByStrategy = useMemo(() => {
    const counts: Record<string, number> = {};
    for (const row of rows) {
      if (row.exit == null && row.strategyId) counts[row.strategyId] = (counts[row.strategyId] ?? 0) + 1;
    }
    return counts;
  }, [rows]);
  const genomePaperCandidates = genomeCandidates.filter((candidate) => candidate.status === "promoted" || candidate.paperStatus != null);
  // 全量台账要现价算浮动收益——持仓行从快照取价，口径与上面 buildRows 完全一致。
  const ledgerPriceById = useMemo(
    () => new Map((universe?.quotes ?? []).flatMap((q) => (q.price != null ? [[q.id, q.price] as const] : []))),
    [universe],
  );
  // 卖出原因在账本原始字段里（PaperTrade 类型没声明全），按宽松形状读出来给台账用。
  const ledgerExtra = useMemo(() => {
    const m: Record<string, { exitReason?: string; exitKind?: string }> = {};
    for (const day of days) {
      for (const t of day.trades as unknown as { id: string; exitReason?: string; exitKind?: string }[]) {
        if (t.exitReason || t.exitKind) {
          m[`${day.date}|${t.id}`] = { exitReason: t.exitReason, exitKind: t.exitKind };
        }
      }
    }
    return m;
  }, [days]);
  const groups = useMemo(() => groupByDay(rows), [rows]);
  const total = useMemo(() => overallOf(groups), [groups]);
  // 盘中第 ② 步是最高频动作：每 60 秒扫一眼「谁到止损/目标价了」。
  // 这些票散落在各个日期分组里，合并到最上面，省得在一屏 60 行里自己找。
  const urgent = useMemo(() => sortByUrgency(rows.filter(needsAction)), [rows]);
  // 组内也按紧迫度排，逻辑跟上面一致
  const sortedGroups = useMemo(
    () => groups.map((group) => ({ ...group, open: sortByUrgency(group.open), closed: sortByUrgency(group.closed) })),
    [groups],
  );

  // ── 页头装饰用：未平仓笔数（从本页已有的 rows 算，不额外拉接口）──
  const openCount = rows.filter((row) => row.exit == null).length;
  // 在跑的挑战者（status === "running"）。promoted/rejected 是历史，不算"在跑"。
  // 2026-12-15：promoted 的变体仍独立建仓，也是在跑策略（不是历史）。
  const runningChals = chal.filter((c) => c.status === "running" || c.status === "promoted");

  // 组合体检的输入：现价查询、按开仓日排的合计盈亏（null 天剔除，旧在前）。
  const priceOf = useMemo(() => {
    const byId = new Map((universe?.quotes ?? []).map((quote) => [quote.id, quote]));
    return (id: string) => byId.get(id)?.price ?? null;
  }, [universe]);
  const dayNet = useMemo(
    () => groups.map((group) => group.total).filter((value): value is number => value != null).reverse(),
    [groups],
  );

  // 历史战绩：收盘后补记的那天不算成绩（价格是拿休市后的快照倒推的）。
  // 持仓列表照常显示——那几笔确实拿着，只是不进统计。
  const closed = rows.filter((row) => row.exit != null);
  const scored = closed.filter((row) => dayReliable({ signalTime: row.signalTime }));
  const wins = scored.filter((row) => row.ret != null && row.ret > 0).length;
  const cum = scored.reduce((sum, row) => sum + (row.ret ?? 0), 0);
  // 指数只在账本记了 indexEntry/indexExit 的那些天上才有，全都没有就显示「—」
  const indexRows = scored.filter((row) => row.indexRet != null);
  const indexCum =
    indexRows.length === 0 ? null : indexRows.reduce((sum, row) => sum + (row.indexRet ?? 0), 0);
  const recent = recentMean(scored.map((row) => row.ret).filter((v): v is number => v != null), 20);
  const gate = liveGate(groups.length, scored, scored.filter((r) => r.ret != null).map((r) => ({ date: r.exitDate ?? r.day, ret: r.ret! })), rules);
  // 收益归因：按策略拆已平仓且计入统计的那几笔（和「历史战绩」同一口径，不各说各话）。
  const attribution = useMemo(() => {
    const buckets = new Map<string, { name: string; rets: number[] }>();
    for (const row of scored) {
      if (row.ret == null) continue;
      const style = styleOf(row as never);
      if (!style) continue;
      // 变体是独立策略：按变体自己的名字分桶，不混进母策略（2026-12-11 用户口径）。
      const name = strategyNameOf(row as never, chal as never);
      const bucket = buckets.get(name) ?? { name, rets: [] };
      bucket.rets.push(row.ret);
      buckets.set(name, bucket);
    }
    return [...buckets.entries()].map(([style, { name, rets }]) => {
      const wins = rets.filter((ret) => ret > 0).length;
      return {
        style,
        name,
        count: rets.length,
        winRate: wins / rets.length,
        avg: rets.reduce((sum, ret) => sum + ret, 0) / rets.length,
        best: Math.max(...rets),
        worst: Math.min(...rets),
      };
    });
  }, [scored, chal]);

  // 2026-10-21：下线策略（不在 ACTIVE_STYLES 里）的归因默认收起——不再开新仓，
  // 历史战绩保留备查，不和现役策略混在一张表里抢注意力。
  const activeAttr = attribution.filter((row) => (ACTIVE_STYLES as string[]).includes(row.style));
  const retiredAttr = attribution.filter((row) => !(ACTIVE_STYLES as string[]).includes(row.style));

  const holdTab = (
    <div className="flex flex-col gap-2">

        {urgent.length > 0 ? (          <Panel
            title={
              <span className="flex items-baseline gap-2">
                需处理 <span className="num text-warn">{urgent.length}</span>
              </span>
            }
            note={<span>到价了能卖的排最前，跌停卖不出的也列出来</span>}
            bodyClassName="px-3.5 py-3"
          >
            {/*
              左边一条警示色，和消息页「利好 / 利空」两栏同一个手法：
              不读标题、只看色条就知道这块是要动手的，不是回顾用的。
              色条放在内容上而不是标题上——表格才是要被注意的东西，标题只是个名字。
            */}
            <div className="border-l-2 pl-3.5" style={{ borderLeftColor: "var(--color-warn)" }}>
              <TradeTable
                rows={urgent}
                rules={rules}
                variants={chal as never}
                caption={`需要现在处理的持仓，共 ${urgent.length} 笔`}
              />
            </div>
          </Panel>
        ) : null}


        {/* 合计用一格一格的排法：分隔线是 1px 的 gap 垫出来的（gap-px + bg-line），
            不加阴影。和「资金」页概览、策略卡同一套版式。 */}
        <Panel
          title="合计"
          note={
            <span>
              {total.openCount} 只在拿 · {total.closedCount} 只已卖
              {!onServer && ready ? " · 服务端账本读不到，下面是空账不是真空" : ""}
            </span>
          }
          bodyClassName="grid grid-cols-2 gap-px bg-line sm:grid-cols-3 lg:grid-cols-6"
        >
          <Stat label="开仓笔数" value={total.count} className="bg-surface" />
          <Stat label="合计数量" value={`${total.shares} 股`} hint={`${total.shares / 100} 手`} className="bg-surface" />
          <Stat label="合计金额" value={fmtMoney(total.amount)} hint="名义金额，每笔按一手" className="bg-surface" />
          <Stat
            label="已实现"
            value={total.realized == null ? "—" : signedPct(total.realized * 100)}
            tone={pctClass(total.realized == null ? null : total.realized * 100)}
            hint="每笔收益率相加，已扣费"
            className="bg-surface"
          />
          <Stat
            label="浮动"
            value={total.unrealized == null ? "—" : signedPct(total.unrealized * 100)}
            tone={pctClass(total.unrealized == null ? null : total.unrealized * 100)}
            hint="按现价算"
            className="bg-surface"
          />
          <Stat
            label="合计盈亏"
            value={total.total == null ? "—" : signedPct(total.total * 100)}
            tone={pctClass(total.total == null ? null : total.total * 100)}
            className="bg-surface"
          />
        </Panel>

        {/* 挑战者池（重设计效果图的「进化」页签名件）：在跑几个、容量多少、都是谁。
            容量 = 每套在跑上限 × 现役策略套数，真实可算，不抄效果图的 0/30。 */}
        <Panel
          title={<span><Term k="challenger">挑战者</Term>池</span>}
          note={<span>同一份选股名单只换出场参数，和<Term k="champion">冠军</Term>并行攒样本，<Term k="welchT">Welch 判决</Term>说了算</span>}
          action={<Tag tone="brand">诚实运行 · 不虚构盈利</Tag>}
          bodyClassName="px-3.5 py-3"
        >
          <div className="flex flex-wrap items-center gap-x-8 gap-y-3">
            <div className="flex items-baseline gap-2">
              <span className={"text-4xl font-light tabular-nums " + (runningChals.length > 0 ? "text-brand-text" : "text-muted")}>
                {runningChals.length}
              </span>
              <span className="text-xs text-muted">
                正在运行
                <span className="mx-1.5 text-line">|</span>
                {runningChals.length}/{MAX_RUNNING_PER_STYLE * ACTIVE_STYLES.length} 容量
              </span>
            </div>
            <ul className="flex min-w-0 flex-1 flex-wrap gap-1.5">
              {runningChals.map((c) => (
                <li
                  key={c.id}
                  className="rounded border border-line bg-surface-2/60 px-2 py-1 text-xs"
                  title={`${c.name} · ${c.style} · ${c.since} 起跑`}
                >
                  <span className="text-fg">{c.name}</span>
                  <span className="ml-1.5 text-muted">{STYLES.find((s) => s.id === c.style)?.name ?? c.style}</span>
                </li>
              ))}
              {runningChals.length === 0 ? <li className="text-xs text-muted">空——等 AI 下一轮提名或冷启动播种</li> : null}
            </ul>
          </div>
        </Panel>

        {genomePaperCandidates.length > 0 || genomeRows.length > 0 || deepValleyPaper ? (
          <Panel title="策略候选 · 独立纸面验证" note="回测候选、纸面成交与正式模拟盘分开统计">
            <div className="space-y-1 px-3 py-2">
              <div className="grid grid-cols-2 gap-px border border-line bg-line sm:grid-cols-4">
                <Stat label="通过策略回测" value={genomePaperCandidates.filter((c) => c.status === "promoted").length} className="bg-surface" />
                <Stat label="纸面排队 / 验证中" value={genomePaperCandidates.filter((c) => c.paperStatus === "queued" || c.paperStatus === "running").length} className="bg-surface" />
                <Stat label="纸面持仓" value={genomeRows.filter((row) => row.exit == null).length} className="bg-surface" />
                <Stat label="正式模拟盘持仓" value={openCount} className="bg-surface" />
              </div>
              {genomePaperCandidates.length > 0 ? (
                <div className="border-b border-line py-2">
                  <div className="mb-1 text-[12px] font-medium">候选去向</div>
                  <ul className="space-y-1">
                    {genomePaperCandidates.map((candidate) => {
                      const paper = candidate.paperStatus
                        ? PAPER_STATUS_LABEL[candidate.paperStatus] ?? candidate.paperStatus
                        : "等待纸面验证状态";
                      const paperCounts = genomePaperCounts[candidate.id] ?? { open: 0, closed: 0 };
                      const formalOpen = formalOpenByStrategy[candidate.id] ?? 0;
                      return (
                        <li key={candidate.id} className="flex flex-wrap items-baseline gap-x-2 gap-y-1 border-t border-line py-1.5 text-xs first:border-0">
                          <span className="font-medium">{candidate.name ?? candidate.id}</span>
                          <span className="text-muted">{GENOME_STATUS_LABEL[candidate.status ?? ""] ?? candidate.status ?? "候选状态未知"}</span>
                          <span className="rounded bg-surface-2 px-1.5 py-0.5">{paper}</span>
                          <span className="ml-auto tabular-nums text-muted">
                            纸面 {paperCounts.open} 持仓 / {paperCounts.closed} 已平 · 正式模拟盘 {formalOpen} 持仓
                          </span>
                        </li>
                      );
                    })}
                  </ul>
                  <Link to="/strategies/genome" className="mt-1 inline-flex text-[12px] text-brand hover:underline">
                    查看全部候选、回测判决与纸面判决 →
                  </Link>
                </div>
              ) : null}
              {deepValleyPaper ? (
                <div className="mb-2 flex flex-wrap items-center gap-2 border-b border-line pb-2 text-xs">
                  <Tag tone={deepValleyPaper.status === "qualified" ? "up" : deepValleyPaper.status === "rejected" ? "down" : "warn"}>
                    深谷 MA5 v1 · {deepValleyPaper.status === "qualified" ? "纸面通过" : deepValleyPaper.status === "rejected" ? "纸面未通过" : "纸面验证中"}
                  </Tag>
                  <span className="text-muted">
                    {deepValleyPaper.paperVerdict
                      ? `${deepValleyPaper.paperVerdict.trades} 笔 / ${deepValleyPaper.paperVerdict.exitDays} 个平仓日 · ${deepValleyPaper.paperVerdict.reason}`
                      : `开始于 ${deepValleyPaper.startedAt?.slice(0, 10) ?? "日期未知"}；样本不足，等待平仓数据`}
                  </span>
                </div>
              ) : null}
              {genomeRows.map((row) => (
                <div key={`${row.day}|${row.strategyId}|${row.id}|${row.exit ?? "open"}`} className="flex flex-wrap items-baseline gap-x-2 border-b border-line py-1.5 last:border-0 text-xs">
                  <span className={row.exit == null ? "text-brand" : "text-muted"}>{row.exit == null ? "纸面持有" : "纸面已平"}</span>
                  <span className="font-medium">{row.name}</span>
                  <span className="text-muted">{row.code} · {row.strategyName ?? row.strategyId}</span>
                  <span className="ml-auto tabular-nums text-muted">买 {row.entry.toFixed(2)} · 止损 {row.stop?.toFixed(2) ?? "—"} · 卖 {row.exit?.toFixed(2) ?? row.target?.toFixed(2) ?? "—"} · {row.hold ?? "—"} 天 · {row.ret == null ? "收益待算" : signedPct(row.ret * 100)}</span>
                </div>
              ))}
              <p className="pt-1 text-[11px] text-muted">纸面试验使用独立策略版本和账本；不会推送跟单提醒，也不进入正式净值、持仓统计或停手判定。</p>
            </div>
          </Panel>
        ) : null}

        {groups.length === 0 ? (
          <Panel>
            <StateBlock
              kind="empty"
              title={
                !onServer && ready
                  ? "服务端账本读不到"
                  : ready || onServer
                    ? "还没有开过仓"
                    : "正在读取记录"
              }
              hint={
                !onServer && ready
                  ? `${journal.why ?? "原因未知"}。本机浏览器那份旧账已停写，不拿来顶替——2026-10-05 顶替过一次，页面显示成「账本全是 0」，真实原因是没登录。登录状态恢复后自然就有数据。`
                  : "打到买入价才记一笔。名额按天算，每套策略每天最多 10 只；当天不能卖，跌停卖不出会顺延。"
              }
            />
          </Panel>
        ) : (
          sortedGroups.map((group) => (
            // 一天一块。日期条用 surface-2 垫底：往下滚的时候，靠这一条深色就能分出
            // 「换了一天」，不用回去找标题。这是持仓页唯一需要扫读的边界。
            // 过去的天默认折起来（要看哪天的盈亏点开就是），今天的默认展开；
            // 用户点过的状态记在 localStorage，刷新保持。
            <CollapsibleSection
              key={group.date}
              storageKey={`ch-collapse-pos-${group.date}`}
              defaultOpen={group.date === date}
              headerClassName="flex-wrap justify-between gap-x-3 gap-y-1 bg-surface-2"
              header={
                <>
                  <h2 className="text-sm font-medium">{dayHeading(group.date, weekdayOf(group.date))}</h2>
                  <p className="text-xs text-muted">
                    {group.count} 笔 · {group.shares} 股 · 金额 {fmtMoney(group.amount)} ·{" "}
                    {group.total == null ? (
                      "盈亏 —"
                    ) : (
                      <span className={pctClass(group.total * 100)}>盈亏 {signedPct(group.total * 100)}</span>
                    )}
                  </p>
                </>
              }
            >
              <div className="grid grid-cols-2 gap-px border-b border-line bg-line sm:grid-cols-4">
                <Stat
                  label="开仓笔数"
                  value={group.count}
                  className="bg-surface"
                  hint={group.open.length > 0 ? `${group.open.length} 只在拿` : "都卖了"}
                />
                <Stat label="合计数量" value={`${group.shares} 股`} className="bg-surface" hint={`${group.shares / 100} 手`} />
                <Stat
                  label="已实现"
                  value={group.realized == null ? "—" : signedPct(group.realized * 100)}
                  tone={pctClass(group.realized == null ? null : group.realized * 100)}
                  className="bg-surface"
                  hint={group.pnlAmount == null ? "当天没卖出" : `${group.pnlAmount > 0 ? "+" : ""}${group.pnlAmount} 元`}
                />
                <Stat
                  label="浮动"
                  value={group.unrealized == null ? "—" : signedPct(group.unrealized * 100)}
                  tone={pctClass(group.unrealized == null ? null : group.unrealized * 100)}
                  className="bg-surface"
                  hint={
                    group.openPnlAmount == null
                      ? group.open.length > 0 ? "有持仓拿不到现价" : "没有持仓"
                      : `${group.openPnlAmount > 0 ? "+" : ""}${group.openPnlAmount} 元`
                  }
                />
              </div>
              <TradeTable
                rows={[...group.closed, ...group.open]}
                rules={rules}
                variants={chal as never}
                caption={`${dayHeading(group.date, weekdayOf(group.date))} 开仓的 ${group.count} 笔`}
              />
            </CollapsibleSection>
          ))
        )}

        {/* 两处口径不一样，得写出来，不然会以为哪边算错了。
            这里照常列已卖的盈亏，下面「历史战绩」却可能少几笔——少的那几笔
            记在收盘后补记的那天（signalTime ≥ 15:00），整天不进统计。 */}
        {closed.length > scored.length ? (
          <p className="px-1 text-xs leading-relaxed text-muted">
            下面「历史战绩」会比这里的已卖少 {closed.length - scored.length} 笔：那几笔记在收盘后补记的
            交易日（signalTime ≥ 15:00），按口径整天不进统计。持仓列表照常显示它们的盈亏。
          </p>
        ) : null}
    </div>
  );

  {/* 体检 tab：当前状态——挑战者赛马、净值曲线、持仓结构。 */}
  const checkTab = (
    <div className="flex flex-col gap-2">
        <ChallengerPanel list={chal} champions={champions} samples={samples} robust={robust} rule={chalRule} />

        {/* 净值曲线：收盘后记账进程逐日沉淀（record-journal.ts），这里只画不造数。
            不足两个点不出图——首日只有孤立一点，连不成线，硬画是误导。 */}
        {nav.length >= 2 ? (
          <Panel
            title="净值曲线"
            note={
              <span className="flex items-center gap-3">
                <span className="flex items-center gap-1"><span className="h-2 w-2 rounded-full bg-fg" aria-hidden /> 策略净值</span>
                <span className="flex items-center gap-1"><span className="h-2 w-2 rounded-full bg-muted" aria-hidden /> 沪深300</span>
              </span>
            }
            bodyClassName="px-3 py-3"
          >
            <div className="h-56">
              <ResponsiveContainer width="100%" height="100%">
                <LineChart data={nav} margin={{ top: 4, right: 8, bottom: 0, left: 0 }}>
                  <XAxis
                    dataKey="date"
                    tick={{ fontSize: 10, fill: "var(--color-muted)" }}
                    tickLine={false}
                    axisLine={false}
                    minTickGap={48}
                    tickFormatter={(d: string) => d.slice(5)}
                  />
                  <YAxis
                    domain={["dataMin", "dataMax"]}
                    tick={{ fontSize: 10, fill: "var(--color-muted)" }}
                    tickLine={false}
                    axisLine={false}
                    width={48}
                    tickFormatter={(v: number) => `${((v - 1) * 100).toFixed(1)}%`}
                  />
                  <Tooltip
                    contentStyle={{ background: "var(--color-surface)", border: "1px solid var(--color-line)", borderRadius: 6, fontSize: 12 }}
                    labelStyle={{ color: "var(--color-muted)" }}
                    formatter={(value, name) => [
                      typeof value === "number" ? `${((value - 1) * 100).toFixed(2)}%` : "—",
                      name,
                    ]}
                  />
                  <Line type="monotone" dataKey="nav" name="策略净值" stroke="var(--color-fg)" strokeWidth={1.5} dot={false} isAnimationActive={false} />
                  <Line type="monotone" dataKey="benchmark" name="沪深300" stroke="var(--color-muted)" strokeWidth={1} strokeDasharray="4 3" dot={false} isAnimationActive={false} />
                </LineChart>
              </ResponsiveContainer>
            </div>
            <p className="border-t border-line pt-2 text-xs leading-relaxed text-muted">
              策略净值 = 1 + 全部逐笔收益的平均（已平仓按卖出价、持仓按收盘现价）；沪深300 对首个记录交易日归一。每个收盘记一个点，由记账进程写入。
            </p>
          </Panel>
        ) : (
          <Panel title="净值曲线">
            <StateBlock
              kind="empty"
              title="净值曲线从今天开始沉淀"
              hint="每个收盘记一个点：策略净值是全部逐笔收益的平均，对照沪深300。攒够两个交易日自动出图，数据由记账进程写入，这里不估算。"
            />
          </Panel>
        )}

        {/* 规则体检放最前：先读六条结论，再展开图看细节。 */}
        <HealthPanel
          rows={rows}
          priceOf={priceOf}
          industry={industry}
          peRanks={peRanks}
          dayNet={dayNet}
        />

        {/* 体检图放在净值曲线下面：先看见「跑得怎么样」，再展开看「为什么」。 */}
        <XrayPanel groups={sortedGroups} openRows={rows.filter((row) => row.exit == null)} variants={chal as never} />
    </div>
  );

  {/* 战绩 tab：回头看的统计——历史战绩、按策略归因、口径说明。 */}
  const recordTab = (
    <div className="flex flex-col gap-2">
        <Panel title="历史战绩" note={<span>{closed.length === 0 ? "还没有卖出" : `${closed.length} 笔已卖`}</span>}>
          <div className="grid grid-cols-2 gap-px bg-line sm:grid-cols-4">
            <Stat
              label="上涨占比"
              value={scored.length === 0 ? "—" : `${((wins / scored.length) * 100).toFixed(2)}%`}
              className="bg-surface"
            />
            <Stat
              label="累计收益"
              value={scored.length === 0 ? "—" : signedPct(cum * 100)}
              tone={toneClass(scored.length ? cum * 100 : null)}
              className="bg-surface"
            />
            <Stat
              label="最近 20 笔均值"
              value={recent == null ? "—" : signedPct(recent * 100)}
              className="bg-surface"
            />
            <Stat
              label="沪深300"
              value={indexCum == null ? "—" : signedPct(indexCum * 100)}
              tone={toneClass(indexCum == null ? null : indexCum * 100)}
              className="bg-surface"
            />
          </div>
          <p className="border-t border-line px-3 py-2 text-xs leading-relaxed text-muted">
            卖出看目标价，不看 60 天。{gate.reason}。累计收益是每笔扣费后收益相加。
            不满 {TRACK_NEED} 个交易日时，上涨占比还只是样本。
          </p>
        </Panel>

        {/* 收益归因：同一批 scored 按策略拆开，看钱是在哪套赚的、哪套在亏。
            样本太少的策略不单独成行——一两笔撑不起「归因」两个字，混在合计里更诚实。
            下线策略的归因折进「已下线」区（默认收起）：不再开新仓，历史保留备查。 */}
        {attribution.length > 0 ? (
          <Panel title="收益归因 · 按策略" note={<span>已平仓且计入统计的 {scored.length} 笔</span>}>
            <Table className="data-table" caption="按策略分组的已平仓收益归因">
              <thead>
                <tr className="border-b border-line">
                  <th className={thClass("sticky left-0 bg-surface px-2.5 py-1.5 text-left font-normal")}>策略</th>
                  <th className={thClass()}>笔数</th>
                  <th className={thClass()}>胜率</th>
                  <th className={thClass()}>平均盈亏</th>
                  <th className={thClass()}>最佳</th>
                  <th className={thClass()}>最差</th>
                </tr>
              </thead>
              <tbody>
                {activeAttr.map(attrRow)}
                {activeAttr.length === 0 ? (
                  <tr className="border-b border-line last:border-0">
                    <td colSpan={6} className="px-3 py-3 text-xs text-muted">
                      现役策略（{ACTIVE_STYLES.map((s) => STYLES.find((item) => item.id === s)?.name ?? s).join("、")}）还没有已平仓的样本。
                    </td>
                  </tr>
                ) : null}
              </tbody>
            </Table>
            {retiredAttr.length > 0 ? (
              <CollapsibleSection
                className="border-t border-line"
                storageKey="ch-collapse-retired-attr"
                defaultOpen={false}
                header={
                  <>
                    <h2 className="text-xs font-medium">已下线策略的历史归因</h2>
                    <p className="text-[12px] text-muted">{retiredAttr.length} 套 · 不再开新仓，战绩保留备查</p>
                  </>
                }
              >
                <Table className="data-table" caption="已下线策略的已平仓收益归因（历史保留）">
                  <thead>
                    <tr className="border-b border-line">
                      <th className={thClass("sticky left-0 bg-surface px-2.5 py-1.5 text-left font-normal")}>策略</th>
                      <th className={thClass()}>笔数</th>
                      <th className={thClass()}>胜率</th>
                      <th className={thClass()}>平均盈亏</th>
                      <th className={thClass()}>最佳</th>
                      <th className={thClass()}>最差</th>
                    </tr>
                  </thead>
                  <tbody>{retiredAttr.map(attrRow)}</tbody>
                </Table>
              </CollapsibleSection>
            ) : null}
            <p className="border-t border-line px-3 py-2 text-xs leading-relaxed text-muted">
              和「历史战绩」同一口径：收盘后补记的信号日不进统计。每笔收益率已扣费，是简单平均、不按金额加权。
              {retiredAttr.length > 0 ? " 折起来的几套已下线，不再开新仓，历史战绩留在这里对照。" : ""}
            </p>
          </Panel>
        ) : null}

        {/* 回测结论速览：实盘归因看的是几十笔的样本，这边是几百笔的同尺对照——
            两边数字打架时先信样本大的。放归因正下方，看实盘之前先扫一眼回测怎么说。 */}
        <Panel title="回测结论 · 速览" note={<span>2026-10-25 基线 · 二代现役：突破+低估值（其余四套已按一代判决书淘汰）</span>}>
          <Table className="data-table" caption="各策略与变体在 2026-10-25 修复版基线里的判定">
            <thead>
              <tr className="border-b border-line">
                <th className={thClass("sticky left-0 bg-surface px-2.5 py-1.5 text-left font-normal")}>策略 / 变体</th>
                <th className={thClass()}>样本</th>
                <th className={thClass()}>超额</th>
                <th className={thClass()}>信噪比</th>
                <th className={thClass()}>判定</th>
              </tr>
            </thead>
            <tbody>
              {BASELINE_2026_10_25.map((row) => {
                const verdict = verdictOf(row.t);
                return (
                  <tr key={row.name} className={`border-b border-line last:border-0 hover:bg-surface-2${row.kind !== "live" ? " text-muted" : ""}`}>
                    <td data-l="策略" className={`sticky left-0 bg-surface px-2.5 py-1.5 text-left${row.kind === "variant" || row.kind === "retired" ? "" : " font-medium"}`}>
                      {row.kind === "variant" ? `▸ ${row.name}` : row.name}
                      {row.kind === "retired" ? <Tag tone="muted">已淘汰</Tag> : null}
                      {row.note ? <span className="ml-1.5 text-[12px] text-muted">（{row.note}）</span> : null}
                    </td>
                    <td data-l="样本" className={tdClass("tabular-nums")}>{row.count ? `${row.count} 笔` : "—"}</td>
                    <td data-l="超额" className={tdClass(row.alpha == null ? "" : pctClass(row.alpha))}>
                      {row.alpha == null ? "—" : signedPct(row.alpha)}
                    </td>
                    <td data-l="信噪比" className={tdClass("tabular-nums")}>{row.t == null ? "—" : row.t.toFixed(2)}</td>
                    <td data-l="判定" className={tdClass()}>
                      <Tag tone={verdict.tone}>{verdict.label}</Tag>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </Table>
          <p className="border-t border-line px-3 py-2 text-xs leading-relaxed text-muted">
            判定和回测页同一把尺：|t| ≥ 2 才算测出超额，|t| &lt; 2 等于没测出来；超额是减同期全池的值。
            出处 data/backtest/baseline-2026-10-25.txt（管道三口径修复后重跑，引用时连窗口一起引）。
            变体是挑战者在测的参数方向——全表只有突破系两个变体过线。
          </p>
        </Panel>

        <p className="px-1 text-xs leading-relaxed text-muted">
          金额是名义金额：这套模拟盘不记仓位大小、每笔按满仓记，所以这里按每笔一手（100 股）折算，不是投入的钱。
          收益率已扣佣金和印花税，汇总是每笔收益率相加，不是按金额加权。
        </p>
    </div>
  );

  return (
    <Frame decorHeader={false}
      wide
      ornamentContent={
        // **真实数据**：在跑的挑战者数量 + 它们挑战哪套策略。
        // 没挑战者就是"现在没有在跑的挑战"——不是"0 场对决"。
        runningChals.length > 0 ? (
          <span className="text-[12px] tabular-nums">
            {runningChals.length} 个挑战者在跑 ·{" "}
            {[...new Set(runningChals.map((c) => c.style))].join(" / ")}
          </span>
        ) : (
          <span className="text-[12px]">现在没有在跑的挑战者</span>
        )
      }
      aside={
        <div className="flex flex-wrap items-baseline gap-x-2 text-xs text-muted">
          <span className="text-fg">持仓</span>
          <span className="tabular-nums">{date}</span>
          <AccountStatus personal={journal.personal} why={journal.why} />
          <DataStatusBadge universe={universe} onRefresh={() => window.location.reload()} />
        </div>
      }
    >
      <PixelHeader
        label="STRATEGY // POSITIONS"
        meta={
          <>
            跟单 / 持仓 / 体检 / 战绩 · 止损先到先走，买入当天不卖
            {/* 原 DecorHeader 的状态药丸（真实数据：未平仓笔数）随页头收编到这里，
                删两套页头后信息不丢（2026-11-13 用户标注）。 */}
            <span className="ml-3 inline-flex items-center gap-1 rounded-full border border-brand/40 bg-brand-soft px-2 py-0.5 text-brand-text">
              在跟 <span className="font-medium tabular-nums">{openCount} 只</span>
            </span>
          </>
        }
      />
      {/* 策略基因组入口（P1-2）：解决「融合策略找不着」。
          同一份 loader 数据（genomeCount），不额外拉接口、不进任何买卖逻辑；
          候选数为 0 时显示「0 候选」也是真实状态，不藏。 */}
      <Link
        to="/strategies/genome"
        className="inline-flex max-w-full flex-wrap items-center gap-2 rounded border border-line bg-surface px-3 py-1.5 text-sm text-muted transition-colors hover:bg-surface-2 hover:text-fg"
      >
        <FlaskConical size={14} className="shrink-0 text-brand" />
        <span className="whitespace-nowrap font-medium text-fg">策略基因组</span>
        <span className="whitespace-nowrap px-num rounded bg-brand-soft px-1.5 py-0.5 text-[12px] font-medium text-brand-text">{genomeCount} 候选</span>
        <span className="whitespace-nowrap text-[12px] text-muted">AI 提的策略候选 + 回测判决 →</span>
      </Link>
      {/* 6 个 tab 合并成 4 个（2026-12-11 用户「整理一下，哪些能整合」）：
          今天 = 跟单 + 今日对照（都是「今天的信号 vs 成交」）
          持仓 = 按日分组 + 全量台账（都是「手上有什么」，台账是它的多维视图）
          体检与战绩 = 体检 + 战绩（都是「回头看的统计」）
          内容一个没删，只重新归组。 */}
      <PageTabs
        storageKey={urgent.length > 0 ? undefined : "chiheng-pos-tab"}
        initial={urgent.length > 0 ? "hold" : undefined}
        tabs={[
          {
            key: "board",
            label: `账本总览 ${days.reduce((n, d) => n + d.trades.length, 0)}`,
            content: <StrategyBoard days={days as never} variants={chal as never} priceById={ledgerPriceById} gates={gates} genomeCandidates={genomeCandidates} />,
          },
          {
            key: "today",
            label: "今天",
            content: (
              <div className="flex flex-col gap-4">
                <SignalFollowBoard data={signals} />
                <TodayReconcilePanel r={reconcile} logCodes={signalLog.codes} logWhy={signalLog.why} />
              </div>
            ),
          },
          {
            key: "hold",
            label: urgent.length > 0 ? `持仓 · 需处理 ${urgent.length}` : "持仓",
            content: (
              <div className="flex flex-col gap-4">
                {holdTab}
                <div>
                  <h2 className="mb-2 text-sm font-medium text-fg">
                    全量台账 · {days.reduce((n, d) => n + d.trades.length, 0)} 笔
                    <span className="ml-2 text-xs font-normal text-muted">每一笔都能按检查方法 / 策略 / 变体 / 日期 / 已卖持仓筛出来</span>
                  </h2>
                  <LedgerBoard days={days} priceById={ledgerPriceById} extra={ledgerExtra} challengers={chal} />
                </div>
              </div>
            ),
          },
          {
            key: "review",
            label: "体检与战绩",
            content: (
              <div className="flex flex-col gap-4">
                {checkTab}
                {recordTab}
              </div>
            ),
          },
        ]}
      />
      <div className="px-mobile-bar">
        <div className="px-num text-[12px] text-muted">持仓 · 止损先走</div>
        <div className="px-num text-[12px] text-brand">看持仓 ▾</div>
      </div>

    </Frame>
  );
}
