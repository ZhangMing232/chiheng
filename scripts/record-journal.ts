/**
 * 这个文件是干什么的：
 * 纸面记账。交易时段里，现价碰到计划买入价才记一笔；之后碰到卖出价或止损价就结算。
 *
 * 你需要知道的：
 * 本机服务起来时会立刻跑一遍，之后大约每分钟再跑一遍（由 home-server.mjs 定时拉起）。
 * 只在交易日、行情对得上的时候才会按计划价记入新的买入。买入价写下后不再改。
 * 同一天卖出价和止损价都碰到，按止损结算；都没碰到，就等到第 8 个交易日收盘再结算。
 * 结果写在 data/books，并复制一份到用户目录下的 chiheng-backup。主人账号会收到 Mac 通知。
 * 收盘封印后还会每个交易日发一份每日复盘日报（诊断摘要/挑战者战况/明日验证），
 * 走 daily-digest.ts 分发：配了微信推送就推微信、配了邮箱就发信，都没配静默跳过。
 * 选股候选（含没成交的）每天留痕在 data/signals.jsonl——账本只有成交，
 * 那份日志补上「选了没买」的分母，用来量选择偏差。
 * 不会连接券商，不会下真实委托。改选股规则不要从这里下手。
 */

// 交易时段里，现价打到这只股票的买入价才记入。买入价写下后不再改。
// 之后碰到卖出价或止损价就结算；同一天两边都碰到按止损。否则等第 8 个交易日收盘。
import { access, mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { openSync } from "node:fs";
import { execFile, execFileSync, spawn } from "node:child_process";
import { homedir } from "node:os";
import { join } from "node:path";
import { BACKUP_KEEP_DAYS, backupJournal, pruneBackups } from "@/lib/market/journal-backup";
import { OWNER_ID, listUserIds, readUserBook, readUserBookWithVersion, writeUserBook, type StoredBook } from "../src/lib/market/book-file.ts";
import {
  collectPendingOpens,
  collectPendingExits,
  formatOpen,
  formatOpensBatch,
  formatOpensBatchTitle,
  formatExit,
  formatExitsBatch,
  type EventDay,
} from "../src/lib/market/trade-events.ts";
import { hardGate, nthClose, softGate, dayReliable, netReturn, benchReturn } from "../src/lib/market/journal-book.ts";
import { isStuck, settleOne } from "@/lib/market/settle";
import { evaluateGate, readStrategyGates, writeStrategyGates, readBacktestVerdicts, STRATEGY_GATE } from "../src/lib/market/strategy-gate.ts";
import {
  appendChampionLog,
  bucketReturns,
  CHALLENGER_BENCHMARK_KEY,
  isTradingChallenger,
  judgeChallenger,
  loadChallengerRule,
  readChallengers,
  readChampions,
  statusOfAction,
  tradingDaysSince,
  writeChallengers,
  writeChampions,
  type Challenger,
} from "../src/lib/market/challenger.ts";
import { appendChallengerVerdicts, attributeChallengerVerdict } from "../src/lib/market/loss-attrib.ts";
import { appendGateLog } from "../src/lib/market/gate-log.ts";
import { readCapitalBudget, budgetStatusOf, type BudgetStatus } from "../src/lib/market/capital-budget.ts";
import { countOpenSince, formatFollowOrderLine, isFollowAccountTrade, sizeFollowOrder } from "../src/lib/market/follow-plan.ts";
import { appendSignals } from "../src/lib/market/signal-log.ts";
import { readRules } from "../src/lib/market/rules-file.ts";
import { readPrefs } from "../src/lib/market/prefs-file.ts";
import { matchPrefs } from "../src/lib/market/prefs.ts";
import { loadIndices, loadKline, loadUniverse } from "../src/lib/market/quotes.functions.ts";
import { HOLD_SESSIONS, limitTag, planExit } from "../src/lib/market/model.ts";
import { ACTIVE_STYLES, LIVE_NEW_BUYS_ENABLED, PAUSED_VARIANTS, DEEP_SCAN_TOP, deepScanChallengerBuy, holdOf, specWatchList, STYLES, styleOf, takeBuys, takeChallengerBuy, watchList, type StyleId } from "../src/lib/market/strategies.ts";
import { planForesightBuys } from "../src/lib/market/foresight-book.ts";
import { loadAvoidIndex } from "../src/lib/market/lhb-avoid-index.server.ts";
import { loadRelay } from "../src/lib/market/sectors.ts";
import { formatClock, isTradingDay, sessionPhase, dayBarReady, shanghaiMinutes } from "../src/lib/market/session.ts";
import { intradayFill } from "../src/lib/market/intraday-fill.ts";
import { readPushToken, sendPushPlus } from "../src/lib/market/push.ts";
import {
  channelFromDigest,
  notePushDelivery,
  notePushSend,
  notePushSkip,
  type PushDeliveryTask,
} from "../src/lib/market/push-delivery.ts";
import { readAIPrefs } from "../src/lib/market/ai-prefs.ts";
import { readAILog } from "../src/lib/market/ai-log.ts";
import { readFactorRuns } from "../src/lib/market/factor-runs-file.ts";
import { readAIConfig, runFactorAILoop } from "../src/lib/market/factor-queue.ts";
import { runStrategyAILoop } from "../src/lib/market/strategy-ai.ts";
import { readGenome, runGenomeLoop, writeGenome } from "../src/lib/market/strategy-genome.ts";
import { MAX_OPEN_PER_GENOME, genomePaperCapacity, queueBacktestPassed, selectGenomePaperRows, startQueuedGenomeTrials } from "../src/lib/market/genome-paper.ts";
import { applyGenomePaperVerdict, verdictFromTrades } from "../src/lib/market/genome-verdict.ts";
import {
  canOpenDeepValleyPaper,
  deepValleyPaperCapacity,
  DEEP_VALLEY_STRATEGY_ID,
  DEEP_VALLEY_STRATEGY_NAME,
  judgeDeepValleyPaper,
  readDeepValleyPaperState,
  startDeepValleyPaper,
  writeDeepValleyPaperState,
  type DeepValleyPaperState,
} from "../src/lib/market/deep-valley-paper.ts";
import { robustnessReport, writeRobustness } from "../src/lib/market/challenger-robust.ts";
import { FACTORS } from "../src/lib/market/factors.ts";

type Trade = {
  id: string;
  code: string;
  name: string;
  entry: number;
  stop?: number;
  target?: number;
  style?: StyleId;
  hold?: number;
  exit: number | null;
  exitDate: string | null;
  /**
   * 退出原因（settle 的 verdict.reason）：stop 止损 / target 到价 / time 到期。
   * 2026-10-28 起落盘；老账没有这个字段 → 失败归因标「原因未定」，不反推。
   */
  exitReason?: "stop" | "target" | "time";
  /**
   * 卖出价是「盘中现价快照」还是「日线撮合」。没这个字段 = 2026-10-08 之前的旧账。
   *
   * 两者可信度不同：盘中只有触发那一刻的现价，没有开盘价也没有 high/low，跳空穿
   * 止损只能按现价记；日线才有完整的跳空修正。**不要把两者混在一起算统计**——
   * 旧账的卖出价一律是计划价、账面系统性偏乐观（见 data/books/PRE-FIX-NOTE.md）。
   */
  exitKind?: "intraday" | "daily";
  /** 挑战者 id。缺省 = 冠军参数。归因和判决按这个字段把两边分开。 */
  variant?: string;
  /** 独立纸面策略的版本 id；不会进入现役策略或挑战者的盈亏桶。 */
  strategyId?: string;
  strategyName?: string;
  parentStrategyId?: string;
  /**
   * 深扫样本标记（DECISIONS #4 方案 D）：主名单 top-10 全被已持仓挡死时从 11~20
   * 名买的。分数低于主名单，判决落地时必须注明含几笔——不分层等于把低分样本
   * 悄悄混进主样本，参数归因就脏了。
   */
  deepScan?: boolean;
  /** 买入说明（foresight 专用）：开盘涨停后开板能成交 / 正常开盘等。老账没有=不显示。 */
  note?: string;
};

type Day = {
  date: string;
  savedAt: number;
  signalTime: string;
  status?: "provisional" | "locked";
  ruleVersion?: number;
  indexEntry: number | null;
  indexExit: number | null;
  trades: Trade[];
};

type Book = StoredBook<Day>;

const dataRoot = process.env.CHIHENG_DATA_DIR ?? join(process.cwd(), "data");
const dataPath = (...parts: string[]) => join(dataRoot, ...parts);

const pulsePath = dataPath("recorder.json");
const alertPath = dataPath("sell-alerts.json");
const navPath = dataPath("nav-history.json");
const backupDir = join(homedir(), "chiheng-backup");

/**
 * 净值定义：等权逐笔平均。已平仓按 (exit-entry)/entry，持仓按 (现价-entry)/entry，
 * nav = 1 + 所有笔收益的平均。index 记当天沪深300原始点位，benchmark 由读取方
 * 对首个有记录交易日归一。按日去重（同一天重跑覆盖旧点），最多留 500 个交易日。
 */
type NavPoint = { date: string; nav: number; index: number | null };


/** 上海时区 HH:MM（补买写账时标 signalTime 用）。 */
function clockNow(): string {
  return new Date(Date.now() + 8 * 3_600_000).toISOString().slice(11, 16);
}

/**
 * 前瞻腿补买（2026-11-16）：补「买入日已过、但当时没买到账本」的前瞻票。
 * 为什么单独一个函数：主买入段被 `!phase.sealed` 包着，收盘后整段不跑；
 * 而功能上线当天已经过了买入时点，不补买这期 pick 就永远进不了账本。
 * 只在「买入日 ≤ 今天 ≤ 买入日+3 个交易日」内补，不做无限回溯。
 */
async function runForesightCatchup(userId: string, days: Day[], bookDate: string): Promise<{ days: Day[]; changed: boolean }> {
  if (!bookDate) return { days, changed: false };
  try {
    const { readFile, readdir } = await import("node:fs/promises");
    const fdir = dataPath("history", "forecast");
    const files = (await readdir(fdir).catch(() => [] as string[]))
      .filter((f) => /^\d{4}-\d{2}-\d{2}\.json$/.test(f))
      .sort()
      .reverse();
    const shiftDate = (d: string, back: number): string => {
      const dt = new Date(`${d}T00:00:00Z`);
      dt.setUTCDate(dt.getUTCDate() - back);
      return dt.toISOString().slice(0, 10);
    };
    // 2026-11-17 修：窗口按**交易日**倒推 3 天（原自然日跨周末/长假会漏补）。
    const { tradingDayCalendar } = await import("../src/lib/market/rule-change-effect.ts");
    const cal = tradingDayCalendar(shiftDate(bookDate, 15), bookDate); // 15 自然日窗口足够覆盖 3 交易日+长假
    const allowed = new Set(cal.slice(-4)); // 含买入日在内的最近 4 个交易日 = 买入日+3 交易日

    const alreadyHeld = new Set(days.flatMap((d) => d.trades).filter((t) => t.exit == null && !t.strategyId).map((t) => t.id));
    const alreadyTagged = new Set(
      days.flatMap((day) =>
        day.trades.filter((t) => t.variant === "foresight").map((t) => `${t.id}@${day.date}`),
      ),
    );

    let next = days;
    let changed = false;
    for (const f of files) {
      let period: { date?: string; nextDate?: string | null; picks?: { code: string; name: string; basis?: { close?: number } }[] };
      try {
        period = JSON.parse(await readFile(join(fdir, f), "utf8"));
      } catch {
        continue;
      }
      // 2026-11-17 修：落档文件的 nextDate 有时是 null（如 11-16 那期），
      // 但 live 衍生文件里已经算出 nextDate=11-17——以 live 为准，否则这期票
      // 「页面显示成交、账本永远不买」（用户截图发现的真问题）。
      let buyDate = period.nextDate;
      const livePath = join(fdir, "live", f);
      if (!buyDate) {
        try {
          const live = JSON.parse(await readFile(livePath, "utf8")) as { nextDate?: string | null };
          if (live.nextDate) buyDate = live.nextDate;
        } catch { /* 没有 live 就维持 null */ }
      }
      if (!buyDate || !allowed.has(buyDate)) continue;
      const picks = (period.picks ?? []).map((p) => ({ code: p.code, name: p.name, pickPrice: p.basis?.close ?? null }));
      if (picks.length === 0) continue;

      // 买入日完整 K 线 + 昨收（判一字板：开盘=涨停=全天最低 → 买不进，不记假成交）。
      const { loadKline } = await import("../src/lib/market/quotes.functions.ts");
      const { boardLimit } = await import("../src/lib/market/model.ts");
      const bars = new Map<string, import("../src/lib/market/foresight-book.ts").BuyDayBar | null>();
      for (const p of picks) {
        try {
          const kl = await loadKline(p.code);
          const i = kl.bars.findIndex((b) => b.date === buyDate);
          const bar = i >= 0 ? kl.bars[i] : null;
          const prev = i > 0 ? kl.bars[i - 1] : null;
          bars.set(p.code, bar && bar.o > 0
            ? { o: bar.o, h: bar.h, l: bar.l, c: bar.c, prevClose: prev && prev.c > 0 ? prev.c : null }
            : null);
        } catch {
          bars.set(p.code, null);
        }
      }
      const plans = planForesightBuys(picks, bars, (code) => boardLimit(code, picks.find((p) => p.code === code)?.name ?? "") ?? 10, alreadyHeld);
      for (const plan of plans) {
        const key = `${plan.id}@${buyDate}`;
        if (alreadyTagged.has(key)) continue;
        alreadyTagged.add(key);
        alreadyHeld.add(plan.id);
        const trade: Trade = {
          id: plan.id, code: plan.code, name: plan.name, entry: plan.entry,
          stop: plan.stop, target: plan.target, style: plan.style, hold: plan.hold,
          exit: null, exitDate: null, variant: plan.variant,
          note: plan.note ?? undefined,
        };
        const idx = next.findIndex((d) => d.date === buyDate);
        if (idx >= 0) {
          next = next.map((d, i) => (i === idx ? { ...d, trades: [...d.trades, trade] } : d));
        } else {
          next = [{ date: buyDate, savedAt: Date.now(), signalTime: clockNow(), status: "locked" as const, ruleVersion: 1, indexEntry: null, indexExit: null, trades: [trade] }, ...next].slice(0, 80);
        }
        changed = true;
        console.log(`bought-foresight-catchup ${userId} ${buyDate} ${trade.name} ${trade.code} @ ${trade.entry}（补买，买入日开盘价）`);
      }
      break; // 只补最近一期
    }
    return { days: next, changed };
  } catch (err) {
    console.error(`前瞻腿补买失败（不影响记账）:`, err);
    return { days, changed: false };
  }
}

async function appendNav(userId: string, point: NavPoint) {
  let all: Record<string, NavPoint[]> = {};
  try {
    const parsed = JSON.parse(await readFile(navPath, "utf8"));
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) all = parsed;
  } catch {
    all = {};
  }
  const mine = Array.isArray(all[userId]) ? all[userId] : [];
  all[userId] = [...mine.filter((item) => item.date !== point.date), point]
    .sort((a, b) => a.date.localeCompare(b.date))
    .slice(-500);
  await mkdir(dataRoot, { recursive: true });
  await writeFile(navPath, JSON.stringify(all));
}

/**
 * 微信推送（best-effort，但必须**等它真的发完**）。
 *
 * 2026-11-08 全量体检：这里原先 10 处写成 `void sendPushPlus(...)`，而 record-journal
 * 是每分钟新起的短命进程——fire-and-forget 的 HTTP 请求大概率在进程退出前没发出去，
 * 推送静默丢失；`push.ts` 头部注释记的「推没推出去是事实，不许猜」正是这个坑。
 * 更糟的是两处去重 stamp 在发送前/无条件写，失败也标成已推，当天再不重试。
 *
 * 所以：一律 await、返回是否真发出、绝不因为推送异常把记账带崩。
 */
const pendingPushes: Promise<boolean>[] = [];
type DeliveryHint = { task: PushDeliveryTask; failureReason: string; successReason?: string };
function pushBestEffort(
  title: string,
  content: string,
  template: "txt" | "markdown" = "txt",
  delivery?: DeliveryHint,
): Promise<boolean> {
  const startedAt = new Date().toISOString();
  // 非六类的「赤轨…」提醒也进账本，统一归为系统提醒；有明确分类的调用优先。
  const effectiveDelivery: DeliveryHint | undefined = delivery ?? (
    title.startsWith("赤轨")
      ? { task: "system-alert", failureReason: `${title}推送失败`, successReason: title }
      : undefined
  );
  const category = effectiveDelivery?.successReason ?? effectiveDelivery?.failureReason ?? "系统提醒";
  const noteFailed = async (reason: string | null) => {
    if (!effectiveDelivery) return;
    await notePushDelivery({
      task: effectiveDelivery.task,
      planDate: time.slice(0, 10),
      startedAt,
      result: "failed",
      channel: "wechat",
      reason: reason ?? effectiveDelivery.failureReason,
    });
  };
  const p = readPushToken()
    .catch(() => null)
    .then(async (token) => {
      const hasToken = Boolean(token);
      if (!hasToken) {
        console.error(`${time} 推送未发出（未配置 token）：${title}`);
        if (effectiveDelivery) {
          await notePushSend({
            task: effectiveDelivery.task,
            planDate: time.slice(0, 10),
            startedAt,
            sent: false,
            hasToken: false,
            category,
            failureReason: effectiveDelivery.failureReason,
          });
        }
        return false;
      }
      try {
        const sent = await sendPushPlus(title, content, template);
        if (!sent) console.error(`${time} 推送未发出（接口失败）：${title}`);
        // 发送函数返回 true 才算送达；账本写在 await 链里，短命进程不会截断。
        if (effectiveDelivery) {
          await notePushSend({
            task: effectiveDelivery.task,
            planDate: time.slice(0, 10),
            startedAt,
            sent,
            hasToken: true,
            category,
            failureReason: effectiveDelivery.failureReason,
          });
        }
        return sent;
      } catch (e) {
        console.error(`${time} 推送异常（不影响记账）：${title}`, e);
        await noteFailed(effectiveDelivery?.failureReason ?? "推送异常（原因未知）");
        return false;
      }
    });
  pendingPushes.push(p);
  return p;
}
/** 进程退出前把所有已排队的推送等完，避免短命进程截断请求。 */
async function flushPushes(): Promise<void> {
  await Promise.allSettled(pendingPushes);
}

async function writePushStamp(path: string, sent: Set<string>, fresh: boolean): Promise<void> {
  const tmp = `${path}.${process.pid}.tmp`;
  await writeFile(tmp, JSON.stringify({ sent: [...sent], ...(fresh ? { seededAt: time } : {}) }));
  await rename(tmp, path);
}

/**
 * 开仓实时推送（2026-12-14 用户「什么时候在什么价格买了什么，就要赶紧说，让我知道」）。
 *
 * 账本记入开仓的那一刻就推微信，不等日终汇总。去重 stamp 只在**真发出**后落账，
 * 失败下一轮（60 秒）自动重试——和闸门/日终同一口径：推没推出去是事实，不许猜。
 * 一次开多只时合并成一条（9:30 批量建仓别刷屏），单只给全明细（价格/止损/目标）。
 * 首次上线把**今天之前**的存量持仓记为已推不轰炸；今天开的仓立即补报——
 * 用户点名要「今天的什么时候什么价买了什么」。
 */
async function pushNewOpens(userId: string, days: Day[]): Promise<void> {
  try {
    // owner 闸：只给主人账本推微信，多账本（其它 userId）不推——免得别人的账本也发到你微信。
    if (userId !== OWNER_ID) return;
    const stampPath = join("data", `open-push-${userId}.json`);
    const today = time.slice(0, 10);
    let sent: Set<string>;
    let fresh = false;
    try {
      const raw = JSON.parse(await readFile(stampPath, "utf8")) as { sent?: unknown };
      sent = new Set(Array.isArray(raw.sent) ? raw.sent.filter((x): x is string => typeof x === "string") : []);
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "ENOENT") {
        console.error(`${time} 开仓推送去重文件损坏，停止发送以防重复轰炸`);
        return;
      }
      // 首次上线：只把今天之前的持仓记为已推，今天的照样补报。
      sent = new Set<string>();
      fresh = true;
    }
    const pushableDays = days.map((day) => ({ ...day, trades: day.trades.filter((trade) => !trade.strategyId) }));
    const { pending, seeded } = collectPendingOpens(pushableDays as EventDay[], sent, today, fresh);
    for (const key of seeded) sent.add(key);

    if (pending.length > 0) {
      const nameOf = (id?: string) => STYLES.find((s) => s.id === id)?.name ?? id ?? "未标";
      // 2026-12-17 统一推送模板：开仓和挂单同一套格式——能跟/名字代码/买价/卖价/止损/持多久/策略。
      // 战绩只算已落袋（浮仓不算），变体英文 id 换中文名——都在 follow-advice 纯函数里。
      let body: string;
      let title: string;
      try {
        const { makeTradeLineBuilder, variantNameMap } = await import("../src/lib/market/follow-advice.ts");
        const { renderTradeLinesMd } = await import("../src/lib/market/trade-line.ts");
        const chal = await readChallengers();
        const build = makeTradeLineBuilder(days as EventDay[], variantNameMap(chal.list), nameOf);
        const lines = pending.map((p) => {
          const t = p.trade;
          return build({
            name: t.name, code: t.code ?? "",
            style: t.style, variant: t.variant,
            buy: t.entry, sell: t.target ?? null, stop: t.stop ?? null, holdDays: t.hold ?? null,
          });
        });
        body = renderTradeLinesMd(lines);
        title = pending.length === 1 ? `赤轨开仓 · ${pending[0]!.trade.name} ${pending[0]!.trade.entry}` : formatOpensBatchTitle(pending);
      } catch {
        // 统一模板失败就退回旧文案，推送绝不因此中断。
        const msg = pending.length === 1
          ? formatOpen(pending[0]!, nameOf)
          : formatOpensBatch(pending, nameOf);
        body = msg.body;
        title = msg.title;
      }
      // 2026-12-16：配了资金预算（data/capital-budget.json）时，开仓推送附上「按账户预算该买多少」——
      // 股数/金额/最大亏损，和 /today 今日跟单方案同一口径（follow-plan.ts sizeFollowOrder）。
      // 没配预算（样本工厂模式）不追加任何内容，文案与旧版完全一致。
      try {
        const budget = await readCapitalBudget();
        if (budget) {
          const openNow = countOpenSince(days, budget.startedAt ?? null);
          const openBefore = Math.max(0, openNow - pending.length);
          let slotsLeft = Math.max(0, budget.maxOpenPositions - openBefore);
          let remaining = Math.max(0, budget.totalCapital - openBefore * budget.perTrade);
          const sizingLines: string[] = [];
          for (const p of pending) {
            const t = p.trade;
            const sizing = sizeFollowOrder({
              budget,
              entry: t.entry,
              stop: t.stop ?? null,
              target: t.target ?? null,
              slotsLeft,
              remainingCapital: remaining,
            });
            if (sizing.allowed) {
              slotsLeft -= 1;
              remaining = Math.max(0, remaining - sizing.amount);
              sizingLines.push(
                `  ${t.name}：${formatFollowOrderLine({ ...sizing, weightOfTotalPct: (sizing.amount / budget.totalCapital) * 100 })}`,
              );
            } else {
              sizingLines.push(`  ${t.name}：${sizing.blockReason ?? "预算拦下"}`);
            }
          }
          body = [
            body,
            `仓位（预算模式 · 总资金 ¥${budget.totalCapital} · 单笔上限 ¥${budget.perTrade}）`,
            ...sizingLines,
            `剩余可用 ¥${Math.round(remaining)} · 剩余名额 ${slotsLeft}`,
          ].join("\n");
        }
      } catch {
        /* 预算读不到就按旧文案推送，绝不因此漏推 */
      }
      const ok = await pushBestEffort(title, body, "markdown", {
        task: "open-event",
        failureReason: "开仓事件发送函数返回失败或异常",
        successReason: "开仓事件",
      });
      if (ok) for (const p of pending) sent.add(p.key);
    }
    if (fresh || seeded.size > 0 || pending.some((p) => sent.has(p.key))) await writePushStamp(stampPath, sent, fresh);
  } catch (e) {
    // 推送绝不把记账主流程带崩（任务书 002 铁律）。
    console.error(`${time} pushNewOpens 异常（不影响记账）:`, e);
  }
}

/**
 * 卖出结算实时推送（任务书 002）：覆盖全部结算路径——
 * intraday 止损/止盈、daily 跳空穿越 stop/target、到期 time。
 * 只要账本写了 exit 就是一个卖出事件，同轮多只合并一条，一事一报不刷屏。
 * 去重 stamp data/settle-push-${userId}.json，键 ${开仓日}|${trade.id}，
 * 口径同 pushNewOpens：真发出才记账、失败下轮重试、首次上线只把今天之前已结算的记为已推、
 * 今天的补报。
 */
async function pushNewExits(userId: string, days: Day[]): Promise<void> {
  try {
    // owner 闸：与 pushNewOpens 一致，只给主人账本推。
    if (userId !== OWNER_ID) return;
    const stampPath = join("data", `settle-push-${userId}.json`);
    const today = time.slice(0, 10);
    let sent: Set<string>;
    let fresh = false;
    try {
      const raw = JSON.parse(await readFile(stampPath, "utf8")) as { sent?: unknown };
      sent = new Set(Array.isArray(raw.sent) ? raw.sent.filter((x): x is string => typeof x === "string") : []);
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "ENOENT") {
        console.error(`${time} 卖出推送去重文件损坏，停止发送以防重复轰炸`);
        return;
      }
      sent = new Set<string>();
      fresh = true;
    }
    const pushableDays = days.map((day) => ({ ...day, trades: day.trades.filter((trade) => !trade.strategyId) }));
    const { pending, seeded } = collectPendingExits(pushableDays as EventDay[], sent, today, fresh);
    for (const key of seeded) sent.add(key);

    if (pending.length > 0) {
      const nameOf = (id?: string) => STYLES.find((s) => s.id === id)?.name ?? id ?? "未标";
      const msg = pending.length === 1
        ? formatExit(pending[0]!, nameOf)
        : formatExitsBatch(pending, nameOf);
      const ok = await pushBestEffort(msg.title, msg.body, "txt", {
        task: "exit-event",
        failureReason: "卖出事件发送函数返回失败或异常",
        successReason: "卖出事件",
      });
      if (ok) for (const p of pending) sent.add(p.key);
    }
    if (fresh || seeded.size > 0 || pending.some((p) => sent.has(p.key))) await writePushStamp(stampPath, sent, fresh);
  } catch (e) {
    console.error(`${time} pushNewExits 异常（不影响记账）:`, e);
  }
}

function notify(body: string) {
  if (process.platform !== "darwin") return;
  execFile("osascript", ["-e", `display notification ${JSON.stringify(body)} with title ${JSON.stringify("赤轨")}`], () => undefined);
}

function notifyNames(label: string, names: string[]) {
  if (names.length === 0) return;
  const shown = names.slice(0, 3);
  const more = names.length > shown.length ? `等 ${names.length} 只` : "";
  notify(`${shown.join("、")}${more} ${label}`);
}

async function readAlerts(): Promise<Set<string>> {
  try {
    const parsed = JSON.parse(await readFile(alertPath, "utf8")) as { sells?: unknown };
    return new Set(Array.isArray(parsed.sells) ? parsed.sells.filter((item) => typeof item === "string") : []);
  } catch {
    return new Set();
  }
}

async function writeAlerts(sells: Set<string>) {
  await mkdir(dataRoot, { recursive: true });
  await writeFile(alertPath, JSON.stringify({ sells: [...sells] }));
}

async function mark(ok: boolean) {
  await mkdir(dataRoot, { recursive: true });
  await writeFile(pulsePath, JSON.stringify({ at: Date.now(), ok }));
}

/**
 * 备份账本（2026-10-13 E3 加固，逻辑搬到 src/lib/market/journal-backup.ts）。
 *
 * 原版三个问题：失败会抛（被 unhandledRejection 接住直接 exit(1)，备份是冗余
 * 不该有让记账进程陪葬的权力）；无轮换（每天一份永不清理）；无校验（复制到一半的
 * 坏 JSON 顶着备份的名字，比没备份更危险）。现在：失败只记日志、保留最近 45 份、
 * 备份后校验 JSON。
 */
async function backup(userId: string, date: string) {
  const result = await backupJournal(userId, date);
  if (!result.ok) {
    // 备份失败不抛、不 exit——记账主流程照常。冗余挂掉不该拖着生产死。
    console.error(`[backup] 失败但继续记账：${result.reason ?? "未知原因"}`);
    return;
  }
  const pruned = await pruneBackups(userId);
  if (pruned > 0) console.log(`[backup] 清理旧备份 ${pruned} 份（保留最近 ${BACKUP_KEEP_DAYS} 份）`);
}

let failing = false;
process.on("unhandledRejection", (err) => {
  console.error(err);
  if (failing) process.exit(1);
  failing = true;
  void mark(false).finally(() => process.exit(1));
});

const rules = await readRules();
const prefs = await readPrefs();
const phase = sessionPhase();
// 日志前缀带完整日期（2026-11-15 补）：serve.log 跨天追加写，旧格式只有 HH:MM，
// 9.8 万行叠在一起分不清哪天——11-14 晚把历史周五的「AI 自动进化」误读成当晚，
// 就是这个坑。用上海时区 YYYY-MM-DD HH:MM，WATCH 清单「看 15:12 之后的行」才查得准。
const time = `${new Date(Date.now() + 8 * 3_600_000).toISOString().slice(0, 10)} ${formatClock(Date.now())}`;
const alerts = await readAlerts();
let alertsChanged = false;

// ── 策略级自动闸门（冠军-挑战者的第一步：自动判决 + 自动停用/假释/恢复）────
// 判决标准预先登记在 strategy-gate.ts 的 STRATEGY_GATE（20 笔窗口、t≤−2 停用、
// 冷却 10 个交易日起步、再犯翻倍封顶 40）。数据来自主人账本的已平仓样本
// （扣费、只数信号日可信的天），每套 ACTIVE 策略独立判决。
// 状态落盘 data/strategy-gates.json：记账进程每分钟新起一个，进程内状态不算数。
const strategyGates = await readStrategyGates();
const gateDisabled = new Set(
  Object.entries(strategyGates)
    .filter(([, record]) => record.state === "disabled")
    .map(([style]) => style),
);
const gateParoled = new Set(
  Object.entries(strategyGates)
    .filter(([, record]) => record.state === "paroled")
    .map(([style]) => style),
);

// ── 冠军-挑战者：在跑的挑战者、各策略当前冠军参数 ─────────────
// 挑战者只改出场参数（持有天数/止损/目标价），选股名单和冠军完全一致——
// 这是「收益差异来自参数」这个归因能成立的前提。
const chalFile = await readChallengers();
const champions = await readChampions();
/** 每套策略已转正的挑战者参数（没有 = 用代码默认）。 */
const championParams = new Map<string, Challenger>();
for (const [style, id] of Object.entries(champions)) {
  const promoted = chalFile.list.find((item) => item.id === id);
  if (promoted) championParams.set(style, promoted);
}
// 2026-12-15：promoted 变体继续独立建仓（转正=自己通过验证，不是消失）。
// 判决循环仍只判 running（见下面 chal.status !== "running" 过滤），避免重复判决。
let runningChallengers = chalFile.list.filter(isTradingChallenger);
// 判决规则从数据文件读（代码默认 ← data/challenger-rule.json 覆盖），不再写死在代码。
// 每轮只读一次：优化循环改了规则文件，下一轮记账就用到新值。
const challengerRule = await loadChallengerRule();

if (phase.date) {
  const ownerBook = await readUserBook<Day>(OWNER_ID).catch(() => null);
  if (ownerBook) {
    // 按 style:variant 分桶：冠军和挑战者的判决必须各算各的，混在一起两边都判不准。
    // 分桶口径抽在 challenger.bucketReturns，UI 的「样本 x/30」进度和这里共用。
    // 全量桶：冠军对照、非豁免变体用。
    const retsByBucket = bucketReturns(ownerBook.days);
    // 2026-11-17 D-RESUME：解冻变体的**判决**样本也从解冻日截断（预登记口径
    // "样本重新计数"）——旧 5+4 笔是先验，混进 Welch 会带入 10 月反弹段的
    // 选择偏差。豁免名单和进度显示同一份。
    let dresExempt = new Set<string>();
    let dresSince: string | null = null;
    try {
      const allowRaw = JSON.parse(await readFile(dataPath("experiment-allowlist.json"), "utf8")) as { variants?: unknown; at?: string };
      if (Array.isArray(allowRaw.variants)) dresExempt = new Set(allowRaw.variants.filter((v): v is string => typeof v === "string"));
      dresSince = allowRaw.at ?? null;
    } catch { /* 无文件=无豁免 */ }
    const retsByBucketSince = dresSince ? bucketReturns(ownerBook.days, dresSince) : null;
    // 策略闸判的是冠军参数（挑战者样本不算冠军的成绩，反之亦然）。
    const retsByStyle = new Map<string, number[]>(ACTIVE_STYLES.map((style) => [style, retsByBucket.get(`${style}:champion`) ?? []]));
    // 平仓日（和 rets 对齐）——聚类稳健 t 用。20 笔可能只落在 2 天，raw t 把 2 天
    // 当 20 个独立观测是假的；天数不够时 evaluateGate 会返回 none，交给回测判决。
    const datesByStyle = new Map<string, string[]>();
    for (const style of ACTIVE_STYLES) {
      const dates: string[] = [];
      for (const day of ownerBook.days) {
        if (!dayReliable(day)) continue;
        for (const trade of day.trades) {
          if (trade.exit == null || typeof trade.entry !== "number") continue;
          if (styleOf(trade) !== style) continue;
          if (trade.variant && trade.variant !== "champion") continue;
          if (netReturn(trade.entry, trade.exit) == null) continue;
          dates.push(trade.exitDate ?? day.date);
        }
      }
      datesByStyle.set(style, dates);
    }
    let gatesChanged = false;
    for (const style of ACTIVE_STYLES) {
      const decision = evaluateGate({
        rets: retsByStyle.get(style) ?? [],
        dates: datesByStyle.get(style) ?? [],
        record: strategyGates[style] ?? null,
        today: phase.date,
      });
      if (decision.action === "none") continue;
      gatesChanged = true;
      if (decision.next) strategyGates[style] = decision.next;
      else delete strategyGates[style];
      if (decision.action === "disable") {
        gateDisabled.add(style);
        gateParoled.delete(style);
        // 冠军参数被策略闸停用时，自动回滚到默认参数——留档在 champion-log.jsonl。
        if (champions[style] && champions[style] !== "champion") {
          const from = champions[style];
          champions[style] = "champion";
          championParams.delete(style);
          await writeChampions(champions);
          const name = STYLES.find((item) => item.id === style)?.name ?? style;
          const reason = `策略闸停用，参数自动回滚（${from} → champion）`;
          await appendChampionLog({ at: Date.now(), style, from, to: "champion", reason });
          console.log(`champion-rollback ${style}: ${reason}`);
          notify(`${name} ${reason}`);
          await pushBestEffort("赤轨参数回滚", `${name}\n${reason}\n时间：${time}`);
        }
      } else if (decision.action === "parole") {
        gateDisabled.delete(style);
        gateParoled.add(style);
      } else {
        gateDisabled.delete(style);
        gateParoled.delete(style);
      }
      const name = STYLES.find((item) => item.id === style)?.name ?? style;
      const label =
        decision.action === "disable" ? "已自动停用" : decision.action === "parole" ? "假释观察（每天限 1 只）" : "恢复满仓";
      console.log(`strategy-gate ${style} ${decision.action}: ${decision.reason}`);
      notify(`${name} ${label}：${decision.reason}`);
      await pushBestEffort("赤轨策略闸门", `${name} ${label}\n${decision.reason}\n时间：${time}`);
    }
    // ── 回测判决：全池回测的信噪比 ≤ −2 也判「这套失效」──
    // 线上样本太少（13 天、最近 20 笔落在 2 天）测不出慢亏，回测 250 天才有统计功效。
    // live 闸门看「真钱近期」，回测判决看「策略本身有没有 alpha」，两者任一判负都停。
    const backtestVerdicts = await readBacktestVerdicts();
    for (const style of ACTIVE_STYLES) {
      if (gateDisabled.has(style)) continue; // 已停用，别重复判
      const v = backtestVerdicts[style];
      if (!v || typeof v.clusterT !== "number") continue;
      if (v.clusterT > STRATEGY_GATE.disableT) continue;
      // gate reason 的唯一出处（任务书 005-②）：由 verdict 数字派生，禁止手写。
      const { gateReasonOf } = await import("../src/lib/market/verdict-gate-sync.ts");
      const reason = gateReasonOf(style, v, STRATEGY_GATE.disableT);
      strategyGates[style] = { state: "disabled", since: phase.date, cooldownDays: STRATEGY_GATE.cooldownDays, strikes: 1, reason };
      gatesChanged = true;
      gateDisabled.add(style);
      gateParoled.delete(style);
      if (champions[style] && champions[style] !== "champion") {
        const from = champions[style];
        champions[style] = "champion";
        championParams.delete(style);
        await writeChampions(champions);
        const name = STYLES.find((item) => item.id === style)?.name ?? style;
        const rollbackReason = `回测判决停用，参数自动回滚（${from} → champion）`;
        await appendChampionLog({ at: Date.now(), style, from, to: "champion", reason: rollbackReason });
        console.log(`champion-rollback ${style}: ${rollbackReason}`);
        notify(`${name} ${rollbackReason}`);
        await pushBestEffort("赤轨参数回滚", `${name}\n${rollbackReason}\n时间：${time}`);
      }
      const name = STYLES.find((item) => item.id === style)?.name ?? style;
      console.log(`strategy-gate ${style} disable(回测): ${reason}`);
      notify(`${name} 已自动停用（回测判决）：${reason}`);
      await pushBestEffort("赤轨策略闸门", `${name} 已自动停用（回测判决）\n${reason}\n时间：${time}`);
    }
    if (gatesChanged) await writeStrategyGates(strategyGates);

    // ── 挑战者判决：攒够样本自动转正/淘汰/停跑 ──────────────
    let chalChanged = false;
    for (const chal of chalFile.list) {
      if (chal.status !== "running") continue;
      // D-RESUME 豁免变体：判决样本从解冻日起算。
      const chalRets = (dresExempt.has(chal.id) && retsByBucketSince
        ? retsByBucketSince
        : retsByBucket
      ).get(`${chal.style}:${chal.id}`) ?? [];
      // 2026-11-17 D-RESUME 对照基准修正（预登记文档原文「对照基准 = value 冠军同期」）：
      // 已淘汰家族的 own-champion 基准有两问题——trend:champion 只有 10 笔 < minTrades
      // 判决永远 none；rebound:champion 66 笔全是高位接盘的 -11.78%，基准过松
      // （亏得比它少就算赢）。改用现役 value 冠军同期收益作对照。
      // 2026-12-15 修：豁免变体的对照必须也是「同期」（从解冻日起算）——
      // 原代码用全量 retsByBucket，注释写同期、实现却是全量，口径不一致。
      // 2026-12-18 用户口径修正：变体是独立策略，来自母体但不属于母体。判决基准
      // 不再用母策略的 `${chal.style}:champion`（那是拿变体和它妈比、把归属带进胜负），
      // 所有变体统一和现役基准 CHALLENGER_BENCHMARK_KEY 比；豁免变体仍取同期桶。
      const champRets = dresExempt.has(chal.id) && retsByBucketSince
        ? (retsByBucketSince.get(CHALLENGER_BENCHMARK_KEY) ?? [])
        : retsByBucket.get(CHALLENGER_BENCHMARK_KEY) ?? [];
      const decision = judgeChallenger(
        champRets,
        chalRets,
        tradingDaysSince(ownerBook.days, chal.since),
        challengerRule,
      );
      if (decision.action === "none") continue;
      chalChanged = true;
      // 判决动作 → 挑战者状态统一走 statusOfAction（两套词表曾手写三元映射，
      // 2026-10-28 把 "reject" 直接写进 status 导致 /factors 面板崩过）。
      const nextStatus = statusOfAction(decision.action);
      if (nextStatus) chal.status = nextStatus;
      // 归因留档：把判决 + 它为什么发生记进失败档案（append-only），优化循环读它找根因。
      try {
        const verdict = attributeChallengerVerdict({
          chal,
          action: decision.action,
          reason: decision.reason,
          champRets,
          chalRets,
          day: phase.date,
        });
        await appendChallengerVerdicts([verdict]);
      } catch (e) {
        console.error(`challenger-verdict ${chal.id} 留档失败（不影响判决）:`, e);
      }
      const name = STYLES.find((item) => item.id === chal.style)?.name ?? chal.style;
      if (decision.action === "promote") {
        // 2026-12-15 口径修正：变体是独立策略，转正只代表它自己通过 Welch 验证——
        // 不再把它的参数写进母策略 champions[style]（那是母子挂钩），它自己继续用
        // 自己的参数独立建仓。留档仍写 champion-log 供审计。
        await appendChampionLog({ at: Date.now(), style: chal.style, from: "challenger", to: chal.id, reason: decision.reason });
      }
      // 分层留痕（DECISIONS #4 方案 D）：深扫样本混在主样本里攒判决，判决落地时
      // 必须说明含几笔，事后才能按层拆开复核归因。
      const deepCount = ownerBook.days
        .flatMap((day) => day.trades)
        .filter((t) => t.variant === chal.id && t.exit != null && t.deepScan === true).length;
      const deepNote = deepCount > 0 ? `（样本含深扫 ${deepCount} 笔）` : "";
      const label =
        decision.action === "promote"
          ? `转正通过：${chal.name}（独立策略·${name}系）`
          : decision.action === "reject"
            ? `挑战者淘汰：${chal.name}`
            : `挑战者停跑：${chal.name}`;
      // VT3：判决落地时做参数邻域敏感度评估（悬崖/平台）——只标注不改判决，
      // promote/reject 由上面的 judgeChallenger 单独决定。评估失败不吞判决。
      let robustNote = "";
      try {
        const closedTrades = ownerBook.days
          .filter((day) => dayReliable(day))
          .flatMap((day) =>
            day.trades
              .filter((t) => t.variant === chal.id && t.exit != null && typeof t.entry === "number")
              .map((t) => ({ id: t.id, entryDate: day.date, entry: t.entry, stop: t.stop, target: t.target })),
          );
        const report = await robustnessReport({
          chal,
          verdict: decision.action,
          trades: closedTrades,
          barsOf: async (id) => (await kline(id)).bars,
        });
        if (report) {
          await writeRobustness(report);
          robustNote = `\n${report.note}`;
          console.log(`challenger-robust ${chal.id}: fragile=${report.fragile} (${report.simulated} simulated, ${report.skipped} skipped)`);
        }
      } catch (error) {
        console.error(`challenger-robust ${chal.id} 评估失败（不影响判决）:`, error);
      }
      console.log(`challenger ${chal.id} ${decision.action}: ${decision.reason}${deepNote}`);
      notify(`${label}：${decision.reason}${deepNote}${robustNote}`);
      await pushBestEffort("赤轨挑战者", `${label}\n${decision.reason}${deepNote}${robustNote}\n时间：${time}`);
    }
    if (chalChanged) {
      await writeChallengers(chalFile);
      runningChallengers = chalFile.list.filter(isTradingChallenger);
    }
  }
}

let universe: Awaited<ReturnType<typeof loadUniverse>> | null = null;
let indexPrice: number | null = null;
let relay: Awaited<ReturnType<typeof loadRelay>> = [];
if (phase.date && isTradingDay(phase.date) && phase.matching) {
  // 只有真正要用最新价格的两段才强制重拉：早盘买入窗口（9:25–9:30）、
  // 尾盘买入窗口（14:40–15:00），以及次日补涨冻结名单的 14:30 之后。
  // 其余时间三分钟一份就够了——这些策略持股 10 个交易日，差三分钟不影响任何判断，
  // 而每分钟全量拉 5200 多只股票会把腾讯接口顶到 WAF（K 线返回 501，结算就卡住）。
  const needFresh = phase.entry !== "none" || phase.tailHalf;
  universe = await loadUniverse(needFresh);
  // 腾讯源挂了就只能新浪顶着——新浪缺近 5/20/60 日涨幅和量比，在跑的两套策略
  // 出不了新票。这种降级不打断记账（结算照跑），但主人不在电脑前时只看到
  // 「今天没开仓」会误判成市场问题，所以每个交易日最多推一条微信说清原因。
  if (universe.source === "sina" && phase.date) {
    const stampPath = dataPath(".source-degrade-push.json");
    let notified = "";
    try {
      notified = (JSON.parse(await readFile(stampPath, "utf8")) as { date?: string }).date ?? "";
    } catch {
      // 没推过，正常
    }
    if (notified !== phase.date) {
      // 只在真发出去时写 stamp：失败/没配通道都保持「未推」，下分钟重试。
      // 原先是先写 stamp 再 `void` 推送 —— 发失败也标成已推，当天永久丢失这条提醒。
      const sent = await pushBestEffort(
        "赤轨行情源降级",
        [`腾讯行情接口不可用，已切换新浪财经源。`, `新浪缺近 5/20/60 日涨幅和量比：现役两套里放量突破今天不出新票（不是选不出票）；低估值不依赖这些字段照常；持仓结算不受影响。`, `时间：${time}`].join("\n"),
      );
      if (sent) await writeFile(stampPath, JSON.stringify({ date: phase.date }));
    }
  }
  const indices = await loadIndices();
  const index = indices.find((item) => item.id === "sh000300");
  indexPrice = index && index.price > 0 ? index.price : null;
  try {
    relay = await loadRelay(phase.tailHalf, phase.date);
  } catch {
    relay = [];
  }
  // 龙虎榜净买（游资/营业部驱动）回避过滤器（实盘可用，需显式开启）：建索引一次，之后零 IO。
  // 索引为空时 shouldAvoid 安全默认返回 false，不会静默全删。
  if (process.env.LIVE_AVOID_LHB === "1") {
    await loadAvoidIndex();
    console.log(`[avoid] 龙虎榜净买（游资/营业部驱动）回避索引已加载（席位口径 ${process.env.LHB_SEATS ?? "noninst"}，窗口 ${Number(process.env.LIVE_AVOID_WIN ?? 80)} 天）`);
  }
}

const klines = new Map<string, Awaited<ReturnType<typeof loadKline>>>();
async function kline(id: string) {
  const saved = klines.get(id);
  if (saved) return saved;
  const data = await loadKline(id);
  klines.set(id, data);
  return data;
}

async function runBook(userId: string, book: Book, expectedVersion: string | null): Promise<boolean> {
  const speak = userId === OWNER_ID;
  let days = book.days;
  let changed = false;
  let deepValleyPaperToWrite: DeepValleyPaperState | null = null;
  // 现役/挑战者沿用 style 过滤；独立纸面仓以 strategyId 登记，不能在重读时被丢掉。
  const tagged = days.map((day) => ({ ...day, trades: day.trades.filter((trade) => styleOf(trade) != null || Boolean(trade.strategyId)) }));
  if (tagged.some((day, index) => day.trades.length !== days[index].trades.length)) changed = true;
  days = tagged.filter((day) => day.trades.length > 0);
  const canBuy = !book.joinedAt || !phase.date || book.joinedAt <= phase.date;

  // sealed 表示已经过了 15:00。收盘后不再记新仓：那时候拿到的是收盘快照，
  // 用它倒推「盘中是不是打到过买入价」会记下并不存在的成交（22:48 补记那种）。
  if (canBuy && universe && phase.date && !phase.sealed && universe.quotes.some((quote) => quote.amount > 0 && quote.turnover > 0)) {
    // 2026-12-18 修（要求2）：排重只按真实跟单账户的持仓。
    // 纸面试验单（strategyId）和前瞻观察腿写在同一个账本文件里，但属于独立研究账，
    // 不能因为纸面仓持有一只票就挡住现役策略/变体在同一只票建仓（两本账、独立统计）。
    const held = days.flatMap((day) => day.trades).filter(isFollowAccountTrade);
    const existing = days.find((day) => day.date === phase.date);
    // 名额按天算：只数这一天已经记下的，前几天还没卖出的不占今天的名额。
    const todayTrades: Trade[] = existing ? [...existing.trades] : [];
    const additions: Trade[] = [];

    // ── 风控闸门 ──────────────────────────────────────────────
    // 以前这里什么都不查，「连亏就停手」只活在持仓页的一行文案里
    // （liveGate 全项目唯一调用点是 positions.tsx:200，record-journal 从不 import 它）。
    // 现在它是真的会执行的闸门。分两种：
    //   硬闸 = 策略在亏（连亏天数 / 最近 20 笔均值）→ 这一套今天不开仓
    //   提示闸 = 样本不够 → 只记一笔，不拦。样本少不是策略的错，拦了等于永远不许开始
    // 2026-11-17 修：hardGate 是真拦开仓的闸，样本必须只含实盘策略的已平仓交易。
    // foresight（前瞻验证）是独立实验，它的 ±5% 止损亏损若混进来，会停掉 value
    // 等策略的当日开仓——前瞻亏损不该改变实盘策略的风控行为。
    // 2026-12-16 修：收益统一走扣费后的 netReturn（和 bucketReturns / 策略闸同口径）。
    // 原先用毛收益 (exit-entry)/entry，硬闸系统性偏松、偏晚触发；entry<=0 的脏数据也会算出假收益。
    const closedForGate = days.flatMap((day) =>
      day.trades.flatMap((trade) => {
        if (trade.exit == null || trade.variant === "foresight" || trade.strategyId) return [];
        const ret = netReturn(trade.entry, trade.exit);
        if (ret == null) return [];
        return [{ day, trade, ret }];
      }),
    );
    const hard = hardGate(
      closedForGate.map(({ day, trade, ret }) => ({ date: trade.exitDate ?? day.date, ret })),
      rules,
    );

    // 提示闸：样本不够只记一笔，不拦开仓。样本少不是策略的错——
    // 新策略刚上线必然样本少，拿这个当闸门等于「永远不许开始」。
    // 记下来的意义是：以后想说「这套行不行」时，能指出还差多少样本。
    // 2026-12-16 修：原先传空数组（minClosed 永远不满足）+ 连调两次 + 用每轮重置的
    // 进程内标志假装「每天一条」。现在传真实的已平仓配对样本，按天去重交给
    // appendGateLog（它按 交易日+闸门+策略+理由+候选 落盘去重，跨进程有效）。
    const closedForSoft = closedForGate.map(({ day, ret }) => ({
      ret,
      indexRet:
        day.indexEntry != null && day.indexExit != null && day.indexEntry > 0
          ? day.indexExit / day.indexEntry - 1
          : null,
    }));
    const soft = softGate(days.length, closedForSoft, rules);
    if (!soft.ok) {
      appendGateLog({
        at: Date.now(),
        tradingDate: phase.date!,
        style: ACTIVE_STYLES[0],
        gate: "soft",
        reason: soft.reason,
        candidates: [],
      });
    }

    // ── 资金预算闸（任务书 009）───────────────────────────────────
    // 名额约束（每套每日 10）之上再加一层总仓位/总资金约束，让账本能被真实账户执行。
    // 缺 data/capital-budget.json = 不限预算（样本工厂照旧），满仓时只出不进。
    // 只管进：下面的结算段完全不读 budgetFull，持仓的止损止盈照常。
    // 2026-12-16：未结持仓按「跟单口径」数（配了 startedAt 就只数该日及之后建仓的），
    // 与今日跟单方案（follow-plan.ts countOpenSince）同一口径，避免样本工厂历史仓一开预算就满仓。
    const budgetFile = await readCapitalBudget();
    const openCount = countOpenSince(days, budgetFile?.startedAt ?? null);
    const budget: BudgetStatus = budgetStatusOf(budgetFile, openCount);
    const budgetFull = budget.full;
    if (budgetFull) {
      // 留痕：本来今天有票要买，被预算拦下——写 gate-blocks（reason=budget）。
      // 去重由 appendGateLog 按「当天+budget+理由+候选id」做，每分钟一次也不会刷屏。
      appendGateLog({
        at: Date.now(),
        tradingDate: phase.date!,
        style: ACTIVE_STYLES[0],
        gate: "budget",
        reason: budget.blockReason ?? "预算满，只出不进",
        candidates: [],
      });
      if (speak) {
        console.log(`${time} 预算闸拦下今日新仓：${budget.blockReason}（持仓的卖出/结算照常）`);
      }
    }

    // 只跑还在用的那几套。停掉的两套仍留在页面上查看，但不再自动建仓。
    // 策略闸停用的也跳过（evaluateGate 在上面判过）——只停新仓，下面的结算照跑。
    // 预算满时 budgetFull=true → 整个开仓循环跳过（含下面的挑战者），结算段不受影响。
    for (const style of budgetFull || !LIVE_NEW_BUYS_ENABLED ? [] : ACTIVE_STYLES) {
      if (gateDisabled.has(style)) continue;
      const list =
        style === "relay"
          ? relay.filter((row) => matchPrefs(row.quote, prefs))
          : watchList(universe.quotes, style, rules, (quote) => matchPrefs(quote, prefs), undefined, phase.date);
      // 假释中的策略限 1 只/天：它是带罪观察，不是无罪释放。
      const allBuys = takeBuys(list, held, style, todayTrades);
      const buys = gateParoled.has(style) ? allBuys.slice(0, 1) : allBuys;

      // 信号留痕：观察名单前 10 只当天第一次出现就记，**没成交的也记**。
      // 不记的话账本里只有「现价打到买入价」那一批——所有绩效样本都自带
      // 「价格找上门」这个条件，选择偏差（价格跑飞 away / 涨停 limit 两种
      // 死法）没有分母可量。放在闸门判断之前：闸门拦不拦是风控的事，
      // 候选出现过是选股的事，两件事互不担保。
      appendSignals(
        phase.date!,
        style,
        list.map((row) => ({
          id: row.quote.id,
          code: row.quote.code,
          name: row.quote.name,
          score: row.score,
          buy: row.buy,
          hit: row.hit,
          block: row.block,
        })),
      );

      if (!hard.ok) {
        // 拦下之前先把「本来想买什么」记下来。不记的话事后只知道「今天没开仓」，
        // 没法判断闸门是不是拦过头了——而这是唯一能验证它合理性的办法。
        if (buys.length > 0) {
          appendGateLog({
            at: Date.now(),
            tradingDate: phase.date!,
            style,
            gate: "hard",
            reason: hard.reason,
            candidates: buys.map((row) => ({
              id: row.quote.id,
              name: row.quote.name,
              buy: row.buy,
              score: row.score,
            })),
          });
        }
        // 跳过这一套，继续跑别的——一套被拦不影响别的套。
        // 只停**开仓**，下面的结算段照常执行，持仓的止损止盈照管。
        continue;
      }

      for (const row of buys) {
        const promoted = championParams.get(style);
        const trade: Trade = {
          id: row.quote.id,
          code: row.quote.code,
          name: row.quote.name,
          entry: row.buy,
          // 已转正的挑战者参数在这里生效；没有就沿用名单给出的出场位。
          stop:
            promoted?.stopPct != null
              ? Math.round(row.buy * (1 - promoted.stopPct / 100) * 100) / 100
              : row.stop,
          target:
            promoted?.targetPct != null
              ? Math.round(row.buy * (1 + promoted.targetPct / 100) * 100) / 100
              : row.sell,
          style,
          // 持股天数查 strategies.ts 的 STYLE_HOLD（唯一定义处），不再在这里写三元字面量
          hold: promoted?.holdDays ?? holdOf(style),
          exit: null,
          exitDate: null,
          score: row.score ?? null,
          thickness: null,
          valuationPct: null,
        };
        additions.push(trade);
        held.push(trade);
        todayTrades.push(trade);
      }

    }

    // ── 挑战者买入：独立于 ACTIVE_STYLES 循环 ─────────────────────────
    // 挑战者的目的是「找到能接班的策略」。以前它挂在 `for (const style of ACTIVE_STYLES)`
    // 里面、且要求 `chal.style === style` 才买——母策略一停（breakout 被闸）挑战者也跟着
    // 饿死，永远攒不出样本、找不到替代品。现在改成挑战者用自己的 style 生成名单，
    // 每天限 1 只。全局 hard 闸（连亏停手）仍然拦它；母策略被闸（无 alpha）的挑战者不孵。
    if (hard.ok && !budgetFull) {
      for (const chal of runningChallengers) {
        // 2026-12-11 用户口径：**变体是独立策略**，不因母策略状态被连坐。
        // 原来这里按 chal.style 查 RETIRED_STYLES，母策略淘汰 → 该 style 下所有变体
        // 一律跳过建仓（rebound-hold12 / trend-stop8 只靠 experiment-allowlist 豁免
        // 才活着）。但一个策略该跑还是该停，只看它**自己的**判决——
        // challengers.json 的 status（running / rejected）才是它的状态。
        // 风控闸门也按**变体自己**判：challengers.json 的 status（running/rejected）
        // 才是它的判决。母策略的 gateDisabled 不再连坐变体——那是给原版策略用的。
        // （当前 strategy-gates.json 只记原版 style，变体有自己的判决链。）
        const chalDisabled = gateDisabled.has(chal.id);
        if (chalDisabled) continue;
        if (PAUSED_VARIANTS.has(chal.id)) continue;
        const ownToday = todayTrades.filter((t) => t.variant === chal.id).length;
        if (ownToday >= 1) {
          // 预登记铁律「每天限 1 只」：10-21 曾连跑 32 分钟买 3 只，必须留痕。
          console.log(`challenger-skip ${userId} ${phase.date} ${chal.id}：今天已买 ${ownToday} 只（预登记每日上限 1 只）`);
          continue;
        }
        const chalList =
          chal.style === "relay"
            ? relay.filter((row) => matchPrefs(row.quote, prefs))
            : watchList(universe.quotes, chal.style, rules, (quote) => matchPrefs(quote, prefs), undefined, phase.date);
        let row = takeChallengerBuy(chalList, held, ownToday);
        let deepScan = false;
        if (!row) {
          // 别静默跳过：把每行的落选原因打进日志，第二天能从 serve.log 直接回答
          // 「是名单短（行情）还是开仓条件偏严」。
          const openIds = new Set(held.filter((t) => t.exit == null).map((t) => t.id));
          const seen = new Set<string>();
          let nHit = 0;
          const skip = { held: 0, limit: 0, dup: 0 };
          for (const r of chalList) {
            if (!r.hit) continue;
            nHit += 1;
            if (limitTag(r.quote) === "涨停") skip.limit += 1;
            else if (openIds.has(r.quote.id)) skip.held += 1;
            else if (seen.has(r.quote.id)) skip.dup += 1;
            else seen.add(r.quote.id);
          }
          // 深扫只对「名单饱和」这一种饿法生效。涨停挡说明行情封板，不扫；
          // relay 的名单机制不同（14:30 冻结），也不扫。
          if (nHit > 0 && skip.held === nHit && chal.style !== "relay") {
            const deepList = watchList(universe.quotes, chal.style, rules, (quote) => matchPrefs(quote, prefs), DEEP_SCAN_TOP, phase.date);
            const deepRow = deepScanChallengerBuy(deepList, held);
            if (deepRow) {
              row = deepRow;
              deepScan = true;
              console.log(
                `challenger-deepscan ${userId} ${phase.date} ${chal.id} ${deepRow.quote.name}` +
                  `（主名单 ${nHit} 行全被已持仓挡死，深扫第 ${deepList.indexOf(deepRow) + 1} 名）`,
              );
            }
          }
          if (!row) {
            console.log(
              `challenger-skip ${userId} ${phase.date} ${chal.id}：名单 ${chalList.length} 行，命中 ${nHit} 行——` +
                `已持仓挡 ${skip.held}、涨停挡 ${skip.limit}、重复挡 ${skip.dup}，剩 0 可买（含深扫）`,
            );
            continue;
          }
        }
        const trade: Trade = {
          id: row.quote.id,
          code: row.quote.code,
          name: row.quote.name,
          entry: row.buy,
          stop:
            chal.stopPct != null
              ? Math.round(row.buy * (1 - chal.stopPct / 100) * 100) / 100
              : row.stop,
          target:
            chal.targetPct != null
              ? Math.round(row.buy * (1 + chal.targetPct / 100) * 100) / 100
              : row.sell,
          style: chal.style,
          hold: chal.holdDays ?? holdOf(chal.style),
          exit: null,
          exitDate: null,
          variant: chal.id,
          ...(deepScan ? { deepScan: true } : {}),
        };
        additions.push(trade);
        held.push(trade);
        todayTrades.push(trade);
        // 单独记一行：挑战者建仓是 Welch 判决的样本来源，混在冠军那行 bought 里
        // 事后统计「挑战者今天买没买到」得靠数 variant，太绕。
        console.log(`bought-challenge ${userId} ${phase.date} ${chal.id} ${trade.name}${deepScan ? "（深扫）" : ""}`);
      }
    }

    // ── 回测通过的基因组版本：独立模拟盘，不占真钱预算、不推成跟单开仓 ──
    // 每个版本有自己的 strategyId/盈亏样本；同一家族一次只跑一版，最多三个家族并行。
    // 每个版本每天最多开 3 笔、最多持有 30 笔；纸面单和现役策略互不混样本。
    if (userId === OWNER_ID) {
      try {
        const genomeFile = await readGenome();
        const queued = queueBacktestPassed(genomeFile.list);
        const deepValleyState = await readDeepValleyPaperState();
        const reservedPaperFamilies = deepValleyState?.status === "running" ? 1 : 0;
        const trials = startQueuedGenomeTrials(queued, `${phase.date}T${clockNow()}:00+08:00`, reservedPaperFamilies);
        for (const candidate of trials.filter((item) => item.status === "promoted" && item.paperStatus === "running")) {
          const candidateTrades = days.flatMap((day) => day.trades).filter((trade) => trade.strategyId === candidate.id);
          const openTrades = candidateTrades.filter((trade) => trade.exit == null);
          const openedToday = candidateTrades.filter((trade) => days.find((day) => day.trades.includes(trade))?.date === phase.date).length;
          const newOpens = additions.filter((trade) => trade.strategyId === candidate.id).length;
          const capacity = genomePaperCapacity(openTrades.length, openedToday, newOpens);
          if (capacity <= 0) continue;
          const list = specWatchList(candidate, universe.quotes, (quote) => matchPrefs(quote, prefs), MAX_OPEN_PER_GENOME);
          const openIds = new Set([...openTrades, ...additions.filter((trade) => trade.strategyId === candidate.id)].map((trade) => trade.id));
          const rows = selectGenomePaperRows(list, openIds, capacity);
          for (const row of rows) {
            const trade: Trade = {
              id: row.quote.id,
              code: row.quote.code,
              name: row.quote.name,
              entry: row.buy,
              stop: row.stop,
              target: row.sell,
              hold: candidate.holdDays,
              exit: null,
              exitDate: null,
              strategyId: candidate.id,
              strategyName: candidate.name,
              ...(candidate.parentId ? { parentStrategyId: candidate.parentId } : {}),
            };
            additions.push(trade);
            held.push(trade);
            todayTrades.push(trade);
            openIds.add(trade.id);
            console.log(`bought-genome-paper ${phase.date} ${candidate.id} ${candidate.name} ${trade.name}`);
          }
        }
        if (JSON.stringify(trials) !== JSON.stringify(genomeFile.list)) {
          await writeGenome({ list: trials });
        }
      } catch (error) {
        console.error(`${time} 基因组模拟盘开仓失败（不影响正式模拟盘）:`, error);
      }
    }

    // ── 深谷 MA5 v1：完全独立的纸面试验 ─────────────────────────
    // 使用盘后生成、只对 phase.date 有效的限价计划。它不走 ACTIVE_STYLES、正式预算、
    // 硬闸、跟单推送或正式净值；但交易结果保留 strategyId 以便单独判决。
    if (userId === OWNER_ID) {
      try {
        const state = await readDeepValleyPaperState();
        const signalPath = join(process.env.CHIHENG_DATA_DIR ?? "data", "deep-valley-signals.json");
        const signalFile = JSON.parse(await readFile(signalPath, "utf8")) as {
          status?: string;
          validFor?: string | null;
          signals?: { id: string; triggerPrice?: number; buy?: number; dropPct?: number; weeklyJ?: number; asOfDate?: string; validFor?: string }[];
        };
        const activeSignals =
          canOpenDeepValleyPaper(state) &&
          signalFile.status === "ready" &&
          signalFile.validFor === phase.date
            ? (signalFile.signals ?? []).filter((signal) => signal.validFor === phase.date && (signal.triggerPrice ?? signal.buy ?? 0) > 0)
            : [];
        const paperTrades = days.flatMap((day) => day.trades).filter((trade) => trade.strategyId === DEEP_VALLEY_STRATEGY_ID);
        const openTrades = paperTrades.filter((trade) => trade.exit == null);
        const openedToday = paperTrades.filter((trade) => days.find((day) => day.trades.includes(trade))?.date === phase.date).length;
        const capacity = deepValleyPaperCapacity(openTrades.length, openedToday);
        if (capacity > 0 && activeSignals.length > 0) {
          const openIds = new Set(openTrades.map((trade) => trade.id));
          const byId = new Map(universe.quotes.map((quote) => [quote.id, quote]));
          const picks = activeSignals
            .map((signal) => ({ signal, quote: byId.get(signal.id), triggerPrice: signal.triggerPrice ?? signal.buy ?? 0 }))
            .filter(({ signal, quote, triggerPrice }) => {
              if (!quote || openIds.has(signal.id) || quote.st || quote.price < 4 || quote.cap < 40) return false;
              if (quote.amount < 3000 || quote.turnover <= 0 || quote.price > triggerPrice) return false;
              if (limitTag(quote) === "涨停" || limitTag(quote) === "跌停") return false;
              // 出场规则相对计划限价固定：止损 −30%、目标 +100%、持有 45 个交易日。
              return quote.price > triggerPrice * 0.7;
            })
            .sort((a, b) => (b.signal.dropPct ?? 0) - (a.signal.dropPct ?? 0) || a.signal.id.localeCompare(b.signal.id))
            .slice(0, capacity);
          for (const { signal, quote, triggerPrice } of picks) {
            if (!quote) continue;
            const entry = Math.round(quote.price * 100) / 100;
            const trade: Trade = {
              id: quote.id,
              code: quote.code,
              name: quote.name,
              entry,
              stop: Math.round(triggerPrice * 0.7 * 100) / 100,
              target: Math.round(triggerPrice * 2 * 100) / 100,
              hold: 45,
              exit: null,
              exitDate: null,
              strategyId: DEEP_VALLEY_STRATEGY_ID,
              strategyName: DEEP_VALLEY_STRATEGY_NAME,
              note: `盘后观察计划 ${signal.asOfDate ?? signalFile.validFor} → ${phase.date}；限价上限 ${triggerPrice.toFixed(2)}`,
            };
            additions.push(trade);
            openIds.add(quote.id);
            deepValleyPaperToWrite = startDeepValleyPaper(state, `${phase.date}T${clockNow()}:00+08:00`);
            console.log(`bought-deep-valley-paper ${phase.date} ${trade.code} ${trade.name} ${entry.toFixed(2)}`);
          }
        }
      } catch (error) {
        // 纸面试验读写失败不能阻断现役模拟盘。
        console.error(`${time} 深谷纸面开仓失败（不影响正式模拟盘）:`, error);
      }
    }

    if (additions.length > 0) {
      const next: Day = existing
        ? { ...existing, savedAt: Date.now(), trades: [...existing.trades, ...additions] }
        : {
            date: phase.date,
            savedAt: Date.now(),
            signalTime: time,
            status: phase.sealed ? "locked" : "provisional",
            ruleVersion: rules.version,
            indexEntry: indexPrice,
            indexExit: null,
            trades: additions,
          };
      days = existing ? days.map((day) => (day.date === phase.date ? next : day)) : [next, ...days].slice(0, 80);
      changed = true;
      // 买入成交的微信推送统一走 runBook 末尾的 pushNewOpens（2026-12-14 收编）：
      // 原「赤轨买入提醒」只覆盖本段 additions，前瞻补买那条路径一声不吭；
      // pushNewOpens 扫全账本、stamp 重试、批量合并，一个开仓只报一次。
      if (speak) {
        const shown = additions.filter((trade) => !trade.strategyId).slice(0, 3).map((trade) => {
          const style = trade.strategyName ?? STYLES.find((item) => item.id === trade.style)?.name ?? "";
          return `${style}${trade.variant ? "·挑战" : ""} ${trade.name}`.trim();
        });
        const liveAdditions = additions.filter((trade) => !trade.strategyId);
        const more = liveAdditions.length > shown.length ? `等 ${liveAdditions.length} 只` : "";
        if (liveAdditions.length > 0) notify(`${shown.join("、")}${more} 已到买入价`);
      }
      console.log(`bought ${userId} ${phase.date} ${additions.length}`);
    }
    const stops: string[] = [];
    const targets: string[] = [];
    for (const day of days) {
      // T+1：今天买的今天卖不掉，所以买入日 >= 今天的一律跳过。
      // 这行别删——它是盘中路径唯一挡住「当天买当天卖」的东西，
      // 删了之后 exitDate 会等于买入日，账上凭空多出一笔当日往返。
      if (day.date >= phase.date) continue;
      for (const trade of day.trades) {
        if (trade.exit != null) continue;
        const quote = universe.quotes.find((item) => item.id === trade.id);
        if (!quote || limitTag(quote) === "跌停") continue;
        const plan = trade.stop && trade.target ? { stop: trade.stop, target: trade.target } : planExit(trade.entry, null, rules);
        const style = trade.strategyName ?? STYLES.find((item) => item.id === trade.style)?.name ?? "";
        const label = `${style} ${trade.name}`.trim();
        // 判定和记账用同一个价（intradayFill），曾经这里判定用现价、记账用计划价，
        // 账上虚记最多 9.5 个百分点，而 hardGate 读的就是这个数。详见 intraday-fill.ts。
        const fill = intradayFill(quote.price, plan.stop, plan.target);
        if (!fill) continue;
        const key = `${userId}:${day.date}:${trade.id}:${fill.reason}`;
        if (!alerts.has(key)) {
          alerts.add(key);
          alertsChanged = true;
          if (speak && !trade.strategyId) (fill.reason === "stop" ? stops : targets).push(label);
        }
        trade.exit = fill.price;
        trade.exitDate = phase.date;
        trade.exitKind = "intraday";
        if (fill.reason === "stop" || fill.reason === "target" || fill.reason === "time") {
          trade.exitReason = fill.reason;
        }
        changed = true;
      }
    }
    if (speak) {
        notifyNames("到止损价", stops);
        notifyNames("到卖出价", targets);
      // 微信推送统一走 runBook 末尾的 pushNewExits（2026-12-14 收编「赤轨预警」卖出段）：
      // 到价即结算是一件事，只报一次「赤轨卖出」（带成交价/盈亏），别预警+卖出双响。
    }
  }

  // 前瞻腿补买（2026-11-16）：放在 sealed 判断之外——功能上线当天已过买入时点，
  // 不补买这期 pick 就永远进不了账本（收益也就永远算不出来）。
  if (canBuy && phase.date) {
    const catchup = await runForesightCatchup(userId, days, phase.date);
    if (catchup.changed) {
      days = catchup.days;
      changed = true;
    }
  }

  const pending = days.some(
    (day) => day.trades.some((trade) => trade.exit == null) || (day.indexEntry != null && day.indexExit == null),
  );
  const settleDue = pending && (book.nextSettleAt == null || Date.now() >= book.nextSettleAt);
  let nextSettleAt = book.nextSettleAt;
  if (settleDue && phase.date) {
    let stillOpen = false;
    const due: string[] = [];
    const stuck: string[] = [];
    // 只算一次：这一轮里今天的日线定没定型，整批交易用同一个判断。
    const todayClosed = dayBarReady();
    for (const day of days) {
      for (const trade of day.trades) {
        if (trade.exit != null) continue;
        try {
          const data = await kline(trade.id);
          // 判定搬去 src/lib/market/settle.ts（有单测钉住）。原来这段内联在这儿，
          // 其中「还没到卖出日 vs 真卡住」的区分是踩过坑的：早先一律报「会一直挂着」，
          // 结果每次拿几十笔正常持仓刷一条假警报。现在 waiting 不算卡住。
          const verdict = settleOne({
            id: trade.id,
            name: trade.name,
            dayDate: day.date,
            entry: trade.entry,
            stop: trade.stop ?? null,
            target: trade.target ?? null,
            hold: trade.hold ?? HOLD_SESSIONS,
            bars: data.bars,
            // A 股 15:00 收盘才产生收盘价，行情接口还要几分钟才把今天这根写定型。
            // 在那之前把今天的 K 线剔出判定（settle.ts 里做），否则到期结算会拿
            // 盘中现价冒充收盘价——2026-10-28 查账发现 10 笔这么写歪过。
            // 盘中真跌破止损的仓，上面 intraday 那条线每分钟已经结掉了，轮不到这里。
            today: phase.date,
            todayClosed,
            rules,
          });
          if (verdict.kind !== "filled") {
            stillOpen = true;
            if (isStuck(verdict)) stuck.push(verdict.reason);
            continue;
          }
          // T+1 硬闸：写账之前最后一道。今天买的票今天卖不掉，任何路径（换撮合、
          // 换数据源、以后有人改 exitFill）想当天成交都不许落账。
          // 单测 trading-rules.test.ts 钉的是函数行为，这道闸钉的是"真的没写进账"。
          if (!(verdict.date > day.date)) {
            stillOpen = true;
            console.log(
              `${time} 拒绝落账（违反 T+1）：${trade.name} 买入 ${day.date}、判定成交 ${verdict.date}，按未平仓处理`,
            );
            continue;
          }
          trade.exit = verdict.price;
          trade.exitDate = verdict.date;
          trade.exitKind = "daily";
          // 落盘退出原因：失败归因按 stop/gap/time 分类靠它，不落就只能靠猜。
          if (verdict.reason === "stop" || verdict.reason === "target" || verdict.reason === "time") {
            trade.exitReason = verdict.reason;
          }
          changed = true;
          const key = `${userId}:${day.date}:${trade.id}:${verdict.reason}`;
          if (verdict.reason === "time" && !alerts.has(key)) {
            alerts.add(key);
            alertsChanged = true;
            if (speak && !trade.strategyId) {
        const style = trade.strategyName ?? STYLES.find((item) => item.id === trade.style)?.name ?? "";
              due.push(`${style} ${trade.name}`.trim());
            }
          }
        } catch {
          stillOpen = true;
        }
      }
      if (day.indexExit == null && day.indexEntry != null) {
        try {
          const data = await kline("sh000300");
          // 这一天里的持仓拿的天数并不一样（次日补涨 1 天、多数 8 天、中期反转 10 天），
          // 而指数对照一天只有一个数。取最长的那个：指数多走几天等于多给了它一点涨幅，
          // 往对自己不利的方向偏，不至于把「跑赢沪深300」说得比实际好看。
          const longest = day.trades.reduce((max, trade) => Math.max(max, trade.hold ?? HOLD_SESSIONS), HOLD_SESSIONS);
          const next = nthClose(data.bars, day.date, longest);
          if (next) {
            day.indexExit = next.price;
            changed = true;
          } else stillOpen = true;
        } catch {
          stillOpen = true;
        }
      }
    }
    nextSettleAt = Date.now() + (stillOpen ? 30 * 60_000 : 12 * 60 * 60_000);
    changed = true;
    if (speak) {
      notifyNames("到期该卖", due);
      // 到期卖出的微信推送同样走 pushNewExits，盈亏比名单更有用。
    }
    if (stuck.length > 0) {
      console.log(`${time} 有 ${stuck.length} 笔结算不出来，会一直挂着：${stuck.slice(0, 5).join("；")}`);
    }
  }

  // 模拟盘判决只读基因组版本自己的已平仓笔，并用沪深 300 同持有区间作基准。
  // 指数任一端缺数据就不补 0、不计入有效样本；纸面结果写回独立 paperVerdict。
  if (userId === OWNER_ID && phase.sealed && phase.date && isTradingDay(phase.date)) {
    try {
      const genome = await readGenome();
      const running = genome.list.filter((candidate) => candidate.status === "promoted" && candidate.paperStatus === "running");
      if (running.length > 0) {
        const indexBars = (await kline("sh000300")).bars;
        const byDate = new Map(indexBars.map((bar) => [bar.date.replace(/[^0-9]/g, "").slice(0, 8), bar.c]));
        let next = genome.list;
        for (const candidate of running) {
          const samples = days.flatMap((day) => day.trades
            .filter((trade) => trade.strategyId === candidate.id && trade.exit != null && trade.exitDate)
            .flatMap((trade) => {
              const entryIndex = byDate.get(day.date.replace(/-/g, ""));
              const exitIndex = byDate.get(trade.exitDate!.replace(/-/g, ""));
              const ret = netReturn(trade.entry, trade.exit!);
              if (entryIndex == null || exitIndex == null || !(entryIndex > 0) || ret == null) return [];
              // 2026-12-18 修：bench 走 benchReturn（同样扣往返费），和回测侧 benchOver、
              // 以及 ret 的 netReturn 同口径。原先 bench 没扣费，超额被凭空抬高约 0.3pp。
              return [{ ret, bench: benchReturn(entryIndex, exitIndex)!, exitDate: trade.exitDate! }];
            }));
          const paperInput = verdictFromTrades(samples);
          if (
            samples.length === 0 ||
            (samples.length === (candidate.paperVerdict?.trades ?? -1) &&
              paperInput.exitDays === (candidate.paperVerdict?.exitDays ?? -1))
          ) continue;
          next = applyGenomePaperVerdict(next, candidate.id, paperInput, new Date().toISOString());
        }
        if (next.some((candidate, index) => candidate !== genome.list[index])) await writeGenome({ list: next });
      }
    } catch (error) {
      console.error(`${time} 基因组模拟盘判决失败（不影响正式账本）:`, error);
    }
  }

  // 深谷纸面样本按 strategyId 单独判决。达到门槛后停止该版本新开仓，已有仓位仍按
  // 正常 T+1/止损/目标/45 日规则结算；判决只写独立状态文件，不进入正式策略闸。
  if (userId === OWNER_ID && phase.sealed && phase.date && isTradingDay(phase.date)) {
    try {
      const deepTrades = days.flatMap((day) => day.trades
        .filter((trade) => trade.strategyId === DEEP_VALLEY_STRATEGY_ID && trade.exit != null && trade.exitDate)
        .map((trade) => ({ day, trade })));
      if (deepTrades.length > 0) {
        const state = deepValleyPaperToWrite ?? await readDeepValleyPaperState();
        if (state && canOpenDeepValleyPaper(state)) {
          const indexBars = (await kline("sh000300")).bars;
          const byDate = new Map(indexBars.map((bar) => [bar.date.replace(/[^0-9]/g, "").slice(0, 8), bar.c]));
          const samples = deepTrades.flatMap(({ day, trade }) => {
            const entryIndex = byDate.get(day.date.replace(/-/g, ""));
            const exitIndex = byDate.get(trade.exitDate!.replace(/-/g, ""));
            const ret = netReturn(trade.entry, trade.exit!);
            if (entryIndex == null || exitIndex == null || !(entryIndex > 0) || ret == null) return [];
            const bench = benchReturn(entryIndex, exitIndex);
            return bench == null ? [] : [{ ret, bench, exitDate: trade.exitDate! }];
          });
          if (samples.length > 0) {
            const next = judgeDeepValleyPaper(state, samples, phase.date);
            if (JSON.stringify(next) !== JSON.stringify(state)) deepValleyPaperToWrite = next;
          }
        }
      }
    } catch (error) {
      console.error(`${time} 深谷纸面判决失败（不影响正式账本）:`, error);
    }
  }

  // ── 净值沉淀：每个收盘记一个点 ────────────────────────────
  // 设计稿主控台/策略追踪页的净值曲线从这里来。收盘后（sealed）记一次，
  // 同一天重跑覆盖旧点，不会重复。持仓用本轮拿到的现价；没拿到价的笔不进平均，
  // 宁可少算不编数。
  if (phase.sealed && phase.date && isTradingDay(phase.date) && indexPrice != null) {
    const rets: number[] = [];
    for (const trade of days.flatMap((day) => day.trades)) {
      if (trade.strategyId) continue; // 实验策略不混进整体净值
      if (trade.exit != null) rets.push((trade.exit - trade.entry) / trade.entry);
      else {
        const quote = universe?.quotes.find((item) => item.id === trade.id);
        if (quote && quote.price > 0) rets.push((quote.price - trade.entry) / trade.entry);
      }
    }
    if (rets.length > 0) {
      const nav = 1 + rets.reduce((sum, ret) => sum + ret, 0) / rets.length;
      await appendNav(userId, { date: phase.date, nav, index: indexPrice });
    }
  }

  // ── 每日对账快照（P2 报告 §5-④）──────────────────────────────────
  // 收盘后落一份「当天 /today 信号 vs 账本真实成交」的快照，供以后扩样本。
  // 纯落盘：不写账本、不改建仓、失败只警告（和 gate-log 同款纪律）。
  if (phase.sealed && phase.date && isTradingDay(phase.date)) {
    // stamp 去重：快照一天一份就够（收盘后账本基本定型）。没 stamp 的话记账进程
    // 每分钟重读 reviewed.json + 重写 10KB 文件，一天 240 次纯浪费（2026-11-14 全仓过一遍发现）。
    try {
      const recStamp = dataPath(`.reconcile-snap-${phase.date}.stamp`);
      let reconciled = false;
      try {
        await access(recStamp);
        reconciled = true;
      } catch {
        /* 今天还没落 */
      }
      if (reconciled) {
        /* 已落，跳过 */
      } else {
      const { writeReconcileSnapshot } = await import("../src/lib/market/reconcile-snapshot.ts");
      let signals: Parameters<typeof writeReconcileSnapshot>[0]["signals"] = null;
      try {
        const raw = JSON.parse(await readFile(dataPath("signals", "reviewed.json"), "utf8")) as {
          date?: string;
          signals?: { code: string; name: string; leg?: "long" | "short"; verdict?: "ok" | "warn" | "skip"; order?: { price?: number }; fill?: { status?: "filled" | "missed" | "pending" } }[];
        };
        // 只认当天那份：备份/残留的隔日 reviewed.json 不能冒充今天的名单。
        if (raw.date === phase.date && Array.isArray(raw.signals)) {
          signals = raw.signals.map((s) => ({
            code: s.code, name: s.name, leg: s.leg,
            orderPrice: s.order?.price ?? null,
            fillStatus: s.fill?.status,
            verdict: s.verdict,
          }));
        }
      } catch {
        /* 读不到就落 missing，让快照自己说明 */
      }
      const out = writeReconcileSnapshot({
        date: phase.date,
        signals,
        days: days.map((d) => ({
          date: d.date,
          trades: d.trades.filter((t) => !t.strategyId).map((t) => ({
            code: t.code, name: t.name, entry: t.entry,
            style: t.style, variant: t.variant, deepScan: t.deepScan, exit: t.exit,
          })),
        })),
      });
      if (!out.path) console.warn(`[reconcile] ${phase.date} 快照没落：${out.reason}`);
      else await writeFile(recStamp, String(Date.now()));
      } // else reconciled
    } catch (err) {
      console.warn(`[reconcile] 快照写入异常：${(err as Error).message}`);
    }
  }

  // ── 日终汇总推送：收盘后当天第一次跑时推一条当日账本流水 ──────────
  // 板块逻辑梳理（2026-11-05）补的通知缺口：闸门/判决/预警都有推送，唯独
  // 「今天到底结算成什么样」没有——人不在 Mac 前时只能开盘后自己翻账本。
  // 和净值沉淀同一时机（sealed + 交易日），stamp 去重一天只推一次。
  if (userId === OWNER_ID && phase.sealed && phase.date && isTradingDay(phase.date)) {
    const stampPath = join("data", `daily-digest-${userId}.json`);
    let digested = "";
    try {
      digested = (JSON.parse(await readFile(stampPath, "utf8")) as { date?: string }).date ?? "";
    } catch {
      /* 没跑过 */
    }
    if (digested !== phase.date) {
      const bought = (days.find((day) => day.date === phase.date)?.trades ?? []).filter((trade) => !trade.strategyId);
      const soldToday = days.flatMap((day) => day.trades).filter((t) => !t.strategyId && t.exitDate === phase.date && t.exit != null);
      const openNow = days.flatMap((day) => day.trades).filter((t) => !t.strategyId && t.exit == null);
      // 2026-12-16：和账本 netReturn 同口径（扣费后），不再把毛收益写成「已实现合计」。
      const soldRets = soldToday.map((t) => ({ t, ret: netReturn(t.entry, t.exit!) }));
      const realized = soldRets.reduce((sum, x) => sum + (x.ret ?? 0), 0);
      const wins = soldRets.filter((x) => (x.ret ?? 0) > 0).length;
      const byStyle = new Map<string, number>();
      for (const t of bought) {
        if (t.strategyId) continue;
        const key = t.style ?? "other";
        byStyle.set(key, (byStyle.get(key) ?? 0) + 1);
      }
      const styleText = [...byStyle.entries()]
        .map(([style, n]) => `${STYLES.find((item) => item.id === style)?.name ?? style} ${n}`)
        .join("、");
      const sent = await pushBestEffort(
        "赤轨日终",
        [
          `今日买入 ${bought.length} 笔${bought.length > 0 ? `（${styleText}）` : ""}，卖出 ${soldToday.length} 笔${soldToday.length > 0 ? `（${wins} 赚 ${soldToday.length - wins} 亏）` : ""}。`,
          soldToday.length > 0 ? `已实现合计 ${(realized * 100).toFixed(2)}%（逐笔收益率相加）。` : null,
          `当前持仓 ${openNow.length} 笔，未结风险挂在策略追踪页。`,
          `时间：${time}`,
        ]
          .filter((line): line is string => line != null)
          .join("\n"),
        "txt",
        {
          task: "daily-digest",
          failureReason: "日终流水推送失败",
          successReason: "日终流水推送（区别于复盘日报分发）",
        },
      );
      // 真发出去才写 stamp；没配通道或发送失败都保持「未推」，下分钟重试（和日报口径一致）。
      if (sent) await writeFile(stampPath, JSON.stringify({ date: phase.date }));
    }
  }

  if (changed) await writeUserBook(userId, { joinedAt: book.joinedAt, days, nextSettleAt }, { expectedVersion });
  if (userId === OWNER_ID && deepValleyPaperToWrite) {
    try {
      await writeDeepValleyPaperState(deepValleyPaperToWrite);
    } catch (error) {
      console.error(`${time} 深谷纸面状态写入失败:`, error);
    }
  }

  // ── 跟单计划冻结/对账（独立观测链，失败不影响正式账本）──────────────
  // 计划以 executionDate 为唯一键，09:26 后第一次运行冻结；收盘再按同一
  // 冻结计划与当天主人账本对账。这里故意放在正式账本写回之后，避免对账读到
  // 本轮尚未落盘的成交。即使服务错过盘中窗口，收盘后的 lateFreeze 也会明确
  // 记录，供审计区分「盘中冻结」和「收盘补冻」。
  if (userId === OWNER_ID && phase.date && isTradingDay(phase.date) && shanghaiMinutes() >= 9 * 60 + 26) {
    try {
      const { freezeFollowPlanJournal, reconcileFollowPlanJournal } = await import("./lib/follow-plan-journal.ts");
      const dataRoot = process.env.CHIHENG_DATA_DIR ?? join(process.cwd(), "data");
      const bookDays = days.map((day) => ({ date: day.date, trades: day.trades }));
      const frozen = await freezeFollowPlanJournal({
        executionDate: phase.date,
        dataRoot,
        bookDays,
        allowUnavailable: phase.sealed,
      });
      if (!frozen.ok) console.warn(`[follow-plan] ${phase.date} 冻结失败（不影响记账）：${frozen.error}`);
      else if (frozen.created) console.log(`[follow-plan] ${phase.date} 已冻结执行日跟单方案`);

      if (phase.sealed) {
        const reconcileStamp = join(dataRoot, `plans`, `.follow-plan-reconcile-${phase.date}.stamp`);
        let alreadyReconciled = false;
        try {
          await access(reconcileStamp);
          alreadyReconciled = true;
        } catch {
          /* first sealed pass */
        }
        if (!alreadyReconciled) {
          const reconciled = await reconcileFollowPlanJournal({
            executionDate: phase.date,
            dataRoot,
            bookDays,
          });
          if (!reconciled.ok) console.warn(`[follow-plan] ${phase.date} 对账失败（不影响记账）：${reconciled.error}`);
          else {
            await writeFile(reconcileStamp, String(Date.now()));
            console.log(`[follow-plan] ${phase.date} 对账已落盘：${reconciled.path}`);
          }
        }
      }
    } catch (error) {
      console.warn(`[follow-plan] ${phase.date} 接线异常（不影响记账）：${error instanceof Error ? error.message : String(error)}`);
    }
  }
  // 开仓实时推送：先落账再推；没推出去的下一轮 60 秒内自动重试（stamp 只认真发出）。
  await pushNewOpens(userId, days);
  // 卖出结算实时推送（任务书 002）：覆盖 intraday/daily/time 全部结算路径，
  // 与开仓同一口径——先落账再推、一事一报、stamp 真发出才记、失败下轮重试。
  await pushNewExits(userId, days);
  return changed;
}

const ids = await listUserIds();
let any = false;
for (const userId of ids) {
  // 读时记下内容版本，写回时校验：这一轮拉行情/跑闸门可能几十秒，
  // 期间网页手动合并或 backfill 若改过账本，宁可跳过这一轮也不整本覆盖。
  const { book, version } = await readUserBookWithVersion<Day>(userId);
  if (await runBook(userId, book, version)) any = true;
}
if (!any) console.log(`${time} ${phase.label} no change`);
if (alertsChanged) await writeAlerts(alerts);

// ── AI 自动进化：收盘后每天最多一轮，失败的层当天按 AUTO_RETRY 间隔补跑
//    （开关在 /ai 页；去重粒度是「层」不是「天」，判据见 evolve-breaker.autoLayerDue）──
if (phase.sealed && phase.date && isTradingDay(phase.date)) {
  try {
    const [prefs, config, aiLog] = await Promise.all([readAIPrefs(), readAIConfig(), readAILog()]);
    // 去重粒度是「层」不是「天」：一天一轮的口径不变，但失败的轮次不算跑过——
    // 10-20 / 10-22 各有一次超时让整个交易日白跑（ai-log 里 ok:false 也占掉了
    // 「今天已跑」的名额）。现在按 autoLayerDue 每层独立判：今天这层成功过就不跑，
    // 失败则按 AUTO_RETRY 的间隔/上限当天补跑。
    const todayAuto = aiLog.filter((e) => e.trigger === "auto" && e.at.slice(0, 10) === phase.date);
    const { autoLayerDue } = await import("../src/lib/market/evolve-breaker.ts");
    const dueFactor = autoLayerDue(todayAuto, "factor");
    const dueStrategy = autoLayerDue(todayAuto, "strategy");
    // 基因组层（2026-11-05 新增）：产出全新/更新的策略 spec——「失败 → 新策略」那一层。
    // 同样按层独立判「今天该不该跑」，失败也按 AUTO_RETRY 补跑。
    const dueGenome = autoLayerDue(todayAuto, "genome");
    // 诊断（observe 层）跟着第一轮跑：任一层要跑且今天还没诊断过才诊断。
    const dueDiagnosis = (dueFactor || dueStrategy || dueGenome) && !todayAuto.some((e) => e.layer === "agent");
    // 小机总开关（2026-11-14）：off = 自动进化也停。用户口径「AI 是一个整体」——
    // 一个总闸断全部（手动派活/定时任务/工单/反思链条），不留双开关各管各的口子。
    let masterOn = false; // fail-closed：读不到/损坏一律按关，宁可不跑也不在没把握时花钱
    try {
      const { isAgentOn } = await import("../src/lib/market/agent-jobs.ts");
      masterOn = await isAgentOn();
    } catch (masterErr) {
      console.error(`${time} 读小机总开关失败（按关处理，本轮不跑自动进化）:`, masterErr);
    }
    if (!masterOn) {
      console.log(`${time} 小机总开关关闭或状态未知，自动进化本轮跳过`);
    }
    if (prefs.autoEvolve && masterOn && config && (dueFactor || dueStrategy || dueGenome)) {
      // 熔断器：已断电的状态直接跳过（开关应该已被关掉，这里是双保险 + 审计）。
      const { readBreaker, nextBreakerState, writeBreaker, BREAKER_RULE } = await import(
        "../src/lib/market/evolve-breaker.ts"
      );
      const breaker = await readBreaker();
      if (breaker.trippedAt) {
        console.log(`${time} AI 自动进化已熔断（${breaker.trippedAt}），跳过。去 /ai 页重新打开开关恢复`);
      } else {
        // ① 观察：全局诊断先行——建议落 agent-diagnosis.json，本轮两层提议的
        // prompt 经 fetchDiagnosisHints 就能读到（observe → plan → act）。
        // 只诊断不行动；挂了记 ai-log，不连坐下面的提议层。
        if (dueDiagnosis) {
          try {
            const { runAgentDiagnosis } = await import("../src/lib/market/agent-loop.ts");
            const diag = await runAgentDiagnosis("auto");
            console.log(`${time} AI 全局诊断：${diag.ok ? diag.diagnosis?.summary ?? "ok" : `没跑成（${diag.error ?? "?"}）`}`);
          } catch (diagError) {
            console.error(`${time} AI 全局诊断失败（不影响提议）:`, diagError);
          }
        }
        const retrying = [dueFactor && "因子层", dueStrategy && "策略层", dueGenome && "基因组层"].filter(Boolean).join("、");
        console.log(`${time} AI 自动进化开始${retrying === "因子层、策略层、基因组层" ? "" : `（补跑：${retrying}）`}`);
        // 没到点的那层不跑，交给熔断器的 outcome 记 ok——今天这层已有产出，
        // 不能让补跑的另一层把整天算成「双败」。
        const skipOutcome = { ok: true, proposed: 0, rejected: 0, rejectReasons: [] };
        const factor = dueFactor
          ? await runFactorAILoop(
              { readRows: readFactorRuns, existingFactors: FACTORS.map((f) => ({ id: f.id, name: f.name })) },
              "auto",
            )
          : skipOutcome;
        const strategy = dueStrategy ? await runStrategyAILoop("auto") : skipOutcome;
        // 基因组层：失败只记它自己的账，不进熔断器的「双败」判定——
        // 熔断是给「因子层+策略层」这两条老通道设的，基因组层挂了不该把整个进化断电。
        const genome = dueGenome ? await runGenomeLoop("auto") : skipOutcome;
        console.log(
          `${time} AI 自动进化：因子层 ${factor.ok ? `提议 ${factor.proposed}` : `没跑成（${factor.error ?? "?"}）`} · 策略层 ${strategy.ok ? `提名 ${strategy.proposed}` : `没跑成（${strategy.error ?? "?"}）`} · 基因组层 ${genome.ok ? `提议 ${genome.proposed} 套策略` : `没跑成（${genome.error ?? "?"}）`}`,
        );
        const next = nextBreakerState(breaker, factor, strategy, new Date().toISOString());
        if (next !== breaker) await writeBreaker(next);
        if (next.trippedAt && !breaker.trippedAt) {
          // 断电动作：关开关（下次不再进这个分支）+ 推送叫人来看（静默断电等于没断）。
          const { writeAIPrefs } = await import("../src/lib/market/ai-prefs.ts");
          await writeAIPrefs({ autoEvolve: false });
          await pushBestEffort(
            "赤轨进化熔断",
            [`自动进化连续 ${BREAKER_RULE.maxConsecutiveErrors} 轮两层都失败，已自动断电。`, next.trippedReason, `去 /ai 页重新打开「自动进化」恢复。时间：${time}`].join("\n"),
          );
          console.error(`${time} AI 自动进化熔断：${next.trippedReason}`);
        }
        // 诊断已前移到提议之前（observe → plan → act），这里不再补跑。
      }
    }
  } catch (error) {
    console.error(`${time} AI 自动进化失败（不影响记账）:`, error);
  }
}

// ── 收盘后重建市值快照：每个交易日一次，排在判决回测之前 ─────────────────
// 为什么挂在记账进程里：这两份（cap.json 总市值 + floatcap.json 流通市值）以前
// 靠人手跑 build-caps.mjs，10-05 之后没人跑，cap.json 静默腐烂 19 天，数据审计
// A3 天天喊、登记表的补救命令还指向一个并不建 cap.json 的脚本——没人知道该跑
// 什么。现在封印后每个交易日重建一次（stamp 去重），且排在判决回测启动之前：
// 当晚 BT_FACTOR 回测用的就是当天收盘的市值，不带着旧快照出数。
// 同步跑不起进程：读一份 1.5MB 快照写两个文件，实测不到一秒；同步还能保证
// 「先于下面 auto-verdict」的顺序，异步起进程就得处理竞态。
if (phase.sealed && phase.date && isTradingDay(phase.date)) {
  try {
    const stampDir = dataPath("backtest");
    const capStamp = join(stampDir, `.caps-${phase.date}.stamp`);
    try {
      await access(capStamp);
    } catch {
      await mkdir(stampDir, { recursive: true });
      // stamp 写在成功之后：同步执行能知道成没成，失败了就下一分钟再试——
      // 先写 stamp 的话，一次抖动（比如快照还没落全）就等于当天不建了，
      // 那正是这次要修掉的「静默腐烂」形态。真持续性失败会每分钟记一条错，
      // 错得显眼比悄悄烂一天好。
      execFileSync(process.execPath, ["scripts/build-caps.mjs"], {
        cwd: process.cwd(),
        stdio: ["ignore", "ignore", "pipe"],
        timeout: 60_000,
      });
      await writeFile(capStamp, String(Date.now()));
      console.log(`${time} 市值快照已重建（${phase.date}：cap.json + floatcap.json）`);
    }
  } catch (error) {
    // 重建失败不挡记账、也不挡判决——今晚回测用旧快照照跑，审计 A3 会记下超龄。
    console.error(`${time} 市值快照重建失败（不影响记账，今晚判决回测用旧快照）:`, error);
  }
}

// ── 闭环最后一步：待验因子的判决回测 ─────────────────────────────
// AI 层只负责「提议进队列」，6 关判决要靠 BT_FACTOR=1 回测——以前这步只能人手跑，
// 自动进化断在半截：AI 每晚提的因子没人验。这里收盘封印后检查：队列里有活着的
// 因子且今天还没跑过判决，就异步起一轮回测（detached，不阻塞下一分钟记账；
// 回测只碰 data/backtest 和队列文件，和账本互不干扰）。
if (phase.sealed && phase.date && isTradingDay(phase.date)) {
  try {
    const { readQueue } = await import("../src/lib/market/factor-queue.ts");
    const { entries: queueEntries } = await readQueue();
    // 待判的东西：队列里有活着的因子，**或者**基因组里有待判的策略候选。
    // 两个都要看——只看因子队列的话，队列清空那天策略判决会跟着一起静默停掉
    // （2026-11-05 补：策略/基因组判决也挂在这条路上）。
    const { readGenome } = await import("../src/lib/market/strategy-genome.ts");
    const genomeCandidates = (await readGenome()).list;
    const hasPendingFactor = queueEntries.some((e) => e.status !== "tombstone");
    const hasPendingGenome = genomeCandidates.some((c) => c.status === "proposed" || c.status === "testing");
    if (hasPendingFactor || hasPendingGenome) {
      const {
        attachAutoVerdictPid,
        markAutoVerdictFailed,
        prepareAutoVerdictLaunch,
        resolveAutoVerdictDir,
      } = await import("./lib/auto-verdict-job.mjs");
      const stampDir = resolveAutoVerdictDir();
      const decision = prepareAutoVerdictLaunch({ stampDir, day: phase.date });
      if (decision.recoveredFromCrash) {
        console.error(
          `${time} 判决回测上次异常终止未回写状态（已转为失败第 ${decision.state?.attempts ?? 1} 次：${decision.state?.error ?? "未知"}，将按受控间隔重试）`,
        );
      }
      if (decision.action === "skip") {
        if (decision.reason === "running") {
          console.log(
            `${time} 判决回测运行中（pid=${decision.state?.pid ?? "?"}，第 ${decision.state?.attempts ?? 1}/${decision.maxAttempts} 次），跳过重复启动`,
          );
        } else if (decision.reason === "cooldown") {
          const waitMin = Math.max(1, Math.ceil((decision.waitMs ?? 0) / 60_000));
          console.log(
            `${time} 判决回测上次失败（第 ${decision.state?.attempts ?? 1}/${decision.maxAttempts} 次：${decision.state?.error ?? "未知"}），冷却中约 ${waitMin} 分钟后重试`,
          );
        } else if (decision.reason === "exhausted" && decision.logOnce) {
          console.error(
            `${time} 判决回测今日已达最大重试次数（${decision.state?.attempts ?? 0}/${decision.maxAttempts}，最后错误：${decision.state?.error ?? "未知"}），今日不再重试`,
          );
        }
      } else {
        // 只有 auto-verdict.ts 完整成功后才写 .auto-verdict-<day>.stamp；
        // 父进程只负责占位 running + 传 runId/day 给 detached 子进程并回填 PID，即使父进程提前退出也不丢状态。
        const { runId, attempt, maxAttempts } = decision;
        if (!runId || attempt == null) {
          throw new Error("prepareAutoVerdictLaunch 返回缺少 runId");
        }
        await mkdir(stampDir, { recursive: true });
        let child;
        try {
          const logFd = openSync(join(stampDir, "auto-verdict.log"), "a");
          child = spawn(
            process.execPath,
            ["--experimental-strip-types", "--import", "./scripts/alias.mjs", "scripts/auto-verdict.ts"],
            {
              cwd: process.cwd(),
              detached: true,
              stdio: ["ignore", logFd, logFd],
              env: {
                ...process.env,
                CHIHENG_AUTO_VERDICT_DAY: phase.date,
                CHIHENG_AUTO_VERDICT_RUN_ID: runId,
              },
            },
          );
        } catch (spawnErr) {
          markAutoVerdictFailed({
            stampDir,
            day: phase.date,
            runId,
            exitCode: 1,
            error: `spawn 失败：${spawnErr instanceof Error ? spawnErr.message : String(spawnErr)}`,
          });
          console.error(`${time} 判决回测 spawn 失败（第 ${attempt}/${maxAttempts} 次，下轮按受控间隔重试）:`, spawnErr);
          throw spawnErr;
        }
        if (child.pid) {
          attachAutoVerdictPid({ stampDir, day: phase.date, runId, pid: child.pid });
        }
        child.on("error", (err) => {
          markAutoVerdictFailed({
            stampDir,
            day: phase.date,
            runId,
            exitCode: 1,
            error: `子进程错误：${err.message}`,
          });
          console.error(`${time} 判决回测子进程错误（第 ${attempt}/${maxAttempts} 次，下轮按受控间隔重试）:`, err.message);
        });
        child.unref();
        console.log(
          `${time} 判决回测已异步启动（${phase.date}，第 ${attempt}/${maxAttempts} 次，pid=${child.pid ?? "?"}）` +
            `——待验因子 ${hasPendingFactor ? "有" : "无"}，待判策略 ${hasPendingGenome ? "有" : "无"}`,
        );
      }
    }
  } catch (error) {
    console.error(`${time} 判决回测触发失败（不影响记账）:`, error);
  }
}

// ── 每日复盘日报：收盘封印后每个交易日一份（PRODUCT-PLAN §6 留存钩子）────────
// 三块内容：今日诊断摘要 / 挑战者战况 / 明日验证。钩子是「没看完的实验」不是行情。
// 通道：邮件（可选，需 SMTP 授权码）和/或 PushPlus 微信推送（可选，用已有 token）。
// 配了哪个走哪个，都没配静默跳过；任一通道真成功才写 stamp，全失败下分钟重试。
// best-effort：绝不能因为它把记账进程带崩。
if (phase.sealed && phase.date && isTradingDay(phase.date)) {
  try {
    // 文件名沿用 .daily-mail-*.stamp：语义变了但历史 stamp 得继续认，否则会重复发。
    const digestStamp = dataPath(`.daily-mail-${phase.date}.stamp`);
    try {
      await access(digestStamp);
    } catch {
      const date = phase.date;
      const { sendDailyDigest } = await import("../src/lib/market/daily-digest.ts");
      const { writeDigestStatus } = await import("../src/lib/market/digest-status.ts");
      // 状态写盘是纯可观测性：它自己失败也不能影响发送或记账。
      const noteDelivery = async (status: "sent" | "failed", channels: ("mail" | "wechat")[], reason?: string) => {
        try {
          await writeDigestStatus({ at: new Date().toISOString(), date, status, channels, reason });
        } catch (e) {
          console.error(`${time} 日报状态写盘失败（不影响发送）:`, e);
        }
      };
      const ownerBook = await readUserBook<Day>(OWNER_ID).catch(() => null);
      const digestDays = (ownerBook?.days ?? []).map((day) => ({
        ...day,
        trades: day.trades.filter((trade) => !trade.strategyId),
      }));
      const digestStartedAt = new Date().toISOString();
      const result = await sendDailyDigest({ date, days: digestDays });
      if (result.sent) {
        await mkdir(dataRoot, { recursive: true });
        await writeFile(digestStamp, String(Date.now()));
        console.log(`${time} 每日复盘日报已发（${date}）通道：${result.channels.join("+")}`);
        await noteDelivery("sent", result.channels);
        await notePushDelivery({
          task: "daily-digest",
          planDate: date,
          startedAt: digestStartedAt,
          result: "sent",
          channel: channelFromDigest(result.channels),
          reason: "复盘日报分发",
        });
      } else if (result.status === "failed") {
        // 配了却发不出去要显眼——每分钟一条直到发出去或人来看
        console.error(`${time} 每日复盘日报发送失败（不影响记账，下分钟重试）: ${result.reason ?? ""}`);
        await noteDelivery("failed", [], result.reason);
        await notePushDelivery({
          task: "daily-digest",
          planDate: date,
          startedAt: digestStartedAt,
          result: "failed",
          channel: "none",
          reason: result.reason ?? "日报发送函数返回失败（原因未知）",
        });
      } else {
        // status === "none" 是没配通道的常态：静默，也不写状态（保持「还没发过」）。
        // 账本里记一条跳过，和「已送达」明确分开；同日同原因只留一条。
        await notePushSkip({ task: "daily-digest", planDate: date, reason: "未配置微信/邮件通道，跳过" });
      }
    }
  } catch (error) {
    console.error(`${time} 每日复盘日报失败（不影响记账）:`, error);
    await notePushDelivery({
      task: "daily-digest",
      planDate: phase.date ?? null,
      result: "failed",
      channel: "none",
      reason: error instanceof Error ? error.message : String(error),
    });
  }
}

// ── 清理僵尸挑战者（2026-11-14 立，2026-12-11 改口径）──────────────
// 2026-12-11 用户口径：**变体是独立策略**，不因母策略状态被连坐。
// 原来这段按 style 查 RETIRED_STYLES，母策略淘汰 → 该 style 下的变体一律标 rejected
// （rebound-hold12 / trend-stop8 只靠 experiment-allowlist 豁免才没被清）。
// 但一个策略该停不该停，只看它**自己的**判决——challengers.json 的 status 才是它的状态。
// 现在不再做「家族连坐」清理：status 由它自己的样本判决（promoteT / rejectT）决定。
// 历史记录一个不删（教训要留着）。
// （家族连坐清理已移除：变体是独立策略，status 由它自己的样本判决决定。）

// ── 规则改动效果回验（2026-11-14，反思闭环最后一环）────────────────
// 优化器会依据诊断自动改 challenger-rule，每次改动写进 rule-change-log.jsonl，
// 但**从没回头验证过**——earlyRejectDays 在 10-30~11-11 被来回摆 6 次
// （15→3→5→10→12→20→30），earlyRejectGap 摆 4 次，全是盲调。
// 这里每天收盘后对「已过观察期」的改动做一次前后窗口对比，落
// data/rule-change-effects.jsonl：有效→保留，无效→给回滚建议（人不拍板不执行）。
// 只读账本 + 只写回验报告，不改任何规则——回滚仍需人拍板。
if (phase.sealed && phase.date && isTradingDay(phase.date)) {
  try {
    const stamp = dataPath(`rule-effect-${phase.date}.stamp`);
    let done = false;
    try {
      await access(stamp);
      done = true;
    } catch {
      /* 今天还没回验过 */
    }
    if (!done) {
      const { readRuleChangeLog } = await import("../src/lib/market/optimize.ts");
      const { pollRuleChangeEffect, appendRuleChangeEffect, tradingDayCalendar, MIN_DAYS_AFTER } = await import(
        "../src/lib/market/rule-change-effect.ts"
      );
      const changes = (await readRuleChangeLog()).slice(0, 8);
      const ownerBook = await readUserBook<Day>(OWNER_ID).catch(() => null);
      // 规则回验样本不含 foresight（前瞻验证不是规则改动的检验样本）
      const allTrades = (ownerBook?.days ?? []).flatMap((d) => d.trades).filter((t) => t.variant !== "foresight" && !t.strategyId);
      // 2026-11-16 修：交易日必须用日历（isTradingDay），不能用「账本里有成交的日子」——
      // 后者 11-05→11-16 只有 7 天，daysAfter 永远 7，回验卡 pending 到不了 10 天观察期。
      // 日历覆盖到今天+1（让最新一条改动也能被数到），成交样本仍只来自 ownerBook。
      const calendarEnd = new Date(Date.now() + 8 * 3_600_000 + 86_400_000).toISOString().slice(0, 10);
      const earliestChange = (changes[changes.length - 1]?.at ?? `${phase.date}`).slice(0, 10);
      const tradingDays = tradingDayCalendar(earliestChange, calendarEnd);
      let evaluated = 0;
      for (const c of changes) {
        const effect = await pollRuleChangeEffect({
          at: c.at,
          key: c.key,
          from: c.from,
          to: c.to,
          trades: allTrades
            .filter((t) => t.exit != null && netReturn(t.entry, t.exit) != null)
            .map((t) => ({ entryDate: t.exitDate ?? "", ret: netReturn(t.entry, t.exit!) ?? 0 })),
          tradingDays,
        });
        if (effect) {
          await appendRuleChangeEffect(effect);
          evaluated += 1;
          if (effect.verdict === "ineffective") {
            console.log(`${time} 规则回验：${c.key} ${c.from}→${c.to} 判无效 —— ${effect.reason}`);
            await pushBestEffort(
              "赤轨规则回验",
              [`${c.key} 从 ${c.from} 改到 ${c.to}：${effect.reason}`, effect.revertAdvice ?? ""].join("\n"),
            );
          }
        }
      }
      await writeFile(stamp, String(Date.now()));
      if (evaluated > 0) console.log(`${time} 规则改动回验：${evaluated} 条（观察期 ≥${MIN_DAYS_AFTER} 交易日才判）`);
    }
  } catch (error) {
    console.error(`${time} 规则改动回验失败（不影响记账）:`, error);
  }
}

await mark(true);
const backupDate = phase.date || new Date().toISOString().slice(0, 10);
for (const userId of ids) {
  const backupPath = join(backupDir, userId, `journal-${backupDate}.json`);
  let backed = false;
  try {
    await access(backupPath);
    backed = true;
  } catch {
    backed = false;
  }
  if (any || (phase.sealed && !backed)) await backup(userId, backupDate);
}

// 短命进程的最后一道保险：等所有已排队的推送真正发完再退出。
// pushBestEffort 已在各处 await，这里是兜底（例如将来有人又加了一处没 await 的调用）。
await flushPushes();
