/**
 * 竞价买单推送（2026-11-27 改 v2）——名单变化才推，不再天天推同样几只。
 *
 * 用户反馈：低估值选股是静态筛选（PE≤18/PB≤2），全市场长期就那几十只银行/资源股，
 * 名单天天一样（上峰材料/华夏银行/贵阳银行…），当成每日信号推没意义。
 *
 * v2 推送规则：
 *   1. 名单实质变化（有新票进入 / 有票移出）→ 推「变化」：新增票的完整挂单价 + 移除提示
 *   2. 名单不变 + 周一 → 推「本周底仓」简报（周频提醒，不当每日信号）
 *   3. 名单不变 + 非周一 → 静默，不推（不烦用户）
 *   4. 首推（无历史快照）→ 推完整名单
 *
 * 昨日自证：有推送时附带「昨天推的今天赚了多少」，建立信任。
 *
 * 与竞价审核解耦：只读 reviewed.json + 独立快照，审核跳过也能补推。
 *
 * 用法：node ... scripts/push-buys.ts [--force]
 * 调度：home-server 9:26~12:00 每分钟拉起，推送成功才写快照。
 */

import { readFileSync, writeFileSync, existsSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
process.chdir(ROOT);
const DATA_ROOT = process.env.CHIHENG_DATA_DIR ?? join(process.cwd(), "data");
/** 本脚本所有 data/ 读取都走同一个根目录，测试/外置盘不会误读项目真实 data。 */
const dataPath = (...parts: string[]) => join(DATA_ROOT, ...parts);

const FORCE = process.argv.includes("--force");
const { shanghaiDate } = await import("../src/lib/market/session.ts");
const { reviewedForExecutionDay } = await import("../src/lib/market/push-day-label.ts");

/** 现价表（universe-cache），开仓盈亏用；读不到返回空表。 */
function loadPxMap(): Map<string, number> {
  try {
    const uni = JSON.parse(readFileSync(dataPath("universe-cache.json"), "utf8")) as {
      payload?: { quotes?: { id: string; price: number }[] };
    };
    return new Map((uni.payload?.quotes ?? []).map((q) => [q.id.replace(/^[a-z]+/i, ""), q.price]));
  } catch {
    return new Map();
  }
}

/** 【今日预测】各策略预测候选（daily-candidates 同源，系统预测今天该看的票）。 */
function predictionLines(): string[] {
  try {
    const dc = JSON.parse(readFileSync(dataPath("daily-candidates.json"), "utf8")) as {
      date: string;
      picks: Record<string, { 策略?: string; 候选?: { name: string; code: string; 挂单: number; 止损?: number; 目标?: number }[] }>;
    };
    const lines = [`【今日预测 · ${dc.date}】`];
    for (const [shape, p] of Object.entries(dc.picks ?? {})) {
      const cs = (p.候选 ?? []).slice(0, 3);
      if (!cs.length) continue;
      const one = (c: { name: string; 挂单: number; 止损?: number; 目标?: number }) =>
        `${c.name} 挂${c.挂单}${c.止损 ? `/止${c.止损}` : ""}${c.目标 ? `/目${c.目标}` : ""}`;
      lines.push(`  ${p.策略 || shape}：${cs.map(one).join("｜")}`);
    }
    return lines.length > 1 ? lines : [];
  } catch {
    return [];
  }
}

/** 【账本开仓】持仓账本里开仓的股票（book-summary 同源，带现价盈亏）。 */
async function openPosLines(): Promise<string[]> {
  try {
    const { readBookSummary, renderOpenLines } = await import("./lib/book-summary.ts");
    return renderOpenLines(await readBookSummary(), loadPxMap());
  } catch {
    return [];
  }
}

type Reviewed = {
  date: string;
  signals: {
    id: string; code: string; name: string; strategy: string; leg?: string;
    verdict?: string; auctionPrice?: number | null; auctionGap?: number | null;
    /** 策略计划价（quoteOrder 的 buy = 昨收限价），作价格笼子/涨停校验基准 + 推送"挂"价。 */
    buyPrice?: number;
    stop?: number | null; target?: number | null; holdDays?: number; reason?: string;
  }[];
};
type LastList = { date: string; codes: string[] };

const LAST_LIST = dataPath("signals", "buys-last-list.json");

const stampPath = (day: string) => dataPath("signals", `buys-pushed-${day}.stamp`);
type Stamp = { sent: boolean; attempts: number; lastAt: string };

/** 读当日 stamp。兼容旧格式（裸 ISO 时间串 = 当年「推送成功才写」的印记，等价 sent）。 */
function readStamp(day: string): Stamp | null {
  try {
    const raw = JSON.parse(readFileSync(stampPath(day), "utf8")) as unknown;
    if (typeof raw === "string") return { sent: true, attempts: 1, lastAt: raw };
    return raw as Stamp;
  } catch {
    return null;
  }
}

function writeStamp(day: string, sent: boolean): void {
  const prev = readStamp(day);
  const s: Stamp = {
    sent: sent || prev?.sent === true,
    attempts: (prev?.attempts ?? 0) + 1,
    lastAt: new Date().toISOString(),
  };
  writeFileSync(stampPath(day), JSON.stringify(s, null, 2));
}

/**
 * 当日去重（2026-12-09 修「358 次风暴」）：stamp 以前只写不读——9:26~12:00
 * home-server 每分钟拉起一次，每分钟重发同一条，PushPlus 拒绝重复内容
 * （日志里 358 次「Server-side validation error」就是拒重复），失败又不写
 * 快照、下分钟再试，形成风暴。现在：sent=true 当天收工；失败保留重试但节流
 * （15 分钟最多一次、每天最多 6 次）——「补推」还在，不再变成轰炸。
 */
function shouldSkip(day: string): boolean {
  if (FORCE) return false;
  const s = readStamp(day);
  if (!s) return false;
  if (s.sent) return true;
  const lastAt = s.lastAt ? new Date(s.lastAt).getTime() : 0;
  return s.attempts >= 6 || Date.now() - lastAt < 15 * 60_000;
}

/** 上海时间周一（1）~周日（7）。UTC+8。 */
function shanghaiWeekday(): number {
  const d = new Date(Date.now() + 8 * 3600_000);
  const wd = d.getUTCDay(); // 0=周日
  return wd === 0 ? 7 : wd;
}

async function main() {
  // 账本只做观测：下面的 stamp / 名单 / 重试语义一行都不改。
  const { notePushAttempt, notePushSkip } = await import("../src/lib/market/push-delivery.ts");
  let reviewed: Reviewed;
  try {
    reviewed = JSON.parse(readFileSync(dataPath("signals", "reviewed.json"), "utf8"));
  } catch {
    console.log("[push-buys] reviewed.json 读不到，跳过");
    await notePushSkip({ task: "auction-buys", reason: "审核结果未就绪（reviewed.json 读不到）" });
    return;
  }
  const day = reviewed.date;
  // 去重键用**日历日**不用 reviewed.date：后者是信号日，9:26 审核落盘前后会翻天
  // （实测同一天上午先写 12-08.stamp 再找 12-09.stamp，去重整个失效）。
  const stampDay = shanghaiDate();
  if (!reviewedForExecutionDay(day, stampDay)) {
    console.log(`[push-buys] 审核结果日期 ${day} 与执行日 ${stampDay} 不一致，等待今日审核完成`);
    await notePushSkip({ task: "auction-buys", planDate: stampDay, reason: "审核结果日期与执行日不一致，等待今日审核" });
    process.exitCode = 1;
    return;
  }
  if (shouldSkip(stampDay)) {
    console.log(`[push-buys] 今日已推过或重试未到点，跳过`);
    await notePushSkip({ task: "auction-buys", planDate: stampDay, reason: "今日已推送或重试节流，去重跳过" });
    return;
  }

  // 只推中长线（低估值）腿。
  // 2026-12-11 修：原来只判 verdict==="ok"，把 short 腿（热点·题材补涨）也推了——
  // 而 relay 早已在 RETIRED_STYLES 里（已淘汰、只结算历史仓）。用户收到的
  // 「买入单」其实是已证伪策略的票。这里按腿卡死，淘汰的短线腿不再进买入单。
  // 用 legOf 而非直接判 s.leg：旧候选文件没有 leg 字段，legOf 会按策略名回退
  // （「热点…」= 短线），直接判 undefined 会把老格式的短线票放进来。
  const { legOf } = await import("./lib/signal-legs.ts");
  const candidates = (reviewed.signals ?? [])
    .filter((s) => s.verdict === "ok" && s.auctionPrice != null && s.auctionPrice > 0)
    .filter((s) => legOf(s) === "long");

  // A股规则闸门（2026-11-28）：所有拟推送买单必须过 checkOrder——
  // 盘后价、非整手、超涨停、一字板一律挡掉，不让不可执行的信号出门。
  const { validateBuySignals } = await import("../src/lib/market/a-share-rules.ts");
  // prevClose 用候选自带的 buyPrice（挂单价=昨收口径）——
  // 2026-12-15 任务书 004：原来传 undefined 会让超涨停/一字板/价格笼子校验全部失效。
  const { valid, rejected } = validateBuySignals(
    candidates.map((s) => ({ ...s, id: s.id || s.code, price: s.auctionPrice! })),
    new Date(),
    (s) => (typeof (s as typeof s & { buyPrice?: number }).buyPrice === "number" ? (s as typeof s & { buyPrice: number }).buyPrice : null),
    { skipTimeCheck: true }, // 推的是「开盘后执行」的计划，非实时下单；其余规则全挡
  );
  // 已持仓挡（2026-12-10 用户点破「买过就不重复挂」）：账本未结的票不进今日挂单。
  const { heldCodes } = await import("./lib/held.ts");
  const held = await heldCodes();
  const heldBuys = valid.filter((s) => held.has(s.code));
  const buys = valid.filter((s) => !held.has(s.code));
  if (heldBuys.length) {
    console.log(`[push-buys] 已持仓挡 ${heldBuys.length} 只：${heldBuys.map((s) => s.name).join("、")}`);
  }
  if (rejected.length) {
    console.log(`[push-buys] 规则闸门挡掉 ${rejected.length} 只：` +
      rejected.map((r) => `${r.signal.name}(${r.reasons.join(",")})`).join("; "));
  }
  if (buys.length === 0) {
    console.log("[push-buys] 今天没有通过A股规则闸门的买单");
    await notePushSkip({ task: "auction-buys", planDate: stampDay, reason: "无通过规则闸门的买单" });
    return;
  }
  const todayCodes = buys.map((s) => s.code).sort();

  // 读上次名单快照
  let last: LastList | null = null;
  if (existsSync(LAST_LIST)) {
    try { last = JSON.parse(readFileSync(LAST_LIST, "utf8")) as LastList; } catch {
      /* 上次名单快照坏了：当首推处理，不阻断推送 */
    }
  }

  // 判断推送类型
  const prevCodes = new Set(last?.codes ?? []);
  const todaySet = new Set(todayCodes);
  const added = buys.filter((s) => !prevCodes.has(s.code));
  const removed = [...prevCodes].filter((c) => !todaySet.has(c));
  const isMonday = shanghaiWeekday() === 1;

  let pushType: "first" | "change" | "weekly" | "silent";
  if (!last) pushType = "first";
  else if (added.length > 0 || removed.length > 0) pushType = "change";
  else if (isMonday) pushType = "weekly";
  else pushType = "silent";

  if (pushType === "silent") {
    // 名单未变且非周一：不推11只票（避免天天同样名单轰炸），
    // 但推「轻量简报」——策略模式+判决+昨日自证，每天必达不缺席。
    // 之前直接 return，导致大多数日子用户微信一片空白，连"今天空仓"都不知道。
    const brief: string[] = [];
    // 用户 2026-12-14「推送预测 + 持仓账本里开仓的股票」：两块置顶。
    const pred0 = predictionLines();
    if (pred0.length) brief.push(...pred0, "");
    const pos0 = await openPosLines();
    if (pos0.length) brief.push(...pos0, "");
    try {
      const { routeStrategy } = await import("../src/lib/market/strategy-router.ts");
      const { todayRegime } = await import("../src/lib/market/regime-thermometer.ts");
      const { readHorizonPref } = await import("../src/lib/market/horizon-pref.ts");
      const closes = JSON.parse(readFileSync(dataPath("index-closes.json"), "utf8")) as { date: string; close: number }[];
      const reg = todayRegime(closes);
      const dsig = JSON.parse(readFileSync(dataPath("daily-signal.json"), "utf8")) as {
        passed?: { name: string; t: number; meanPct: number; n: number }[];
        verdict?: string;
      };
      const mode = routeStrategy({
        regime: (reg?.regime === "进攻" || reg?.regime === "观察" || reg?.regime === "空仓" ? reg.regime : null) as "进攻" | "观察" | "空仓" | null,
        signals: dsig.passed ?? [],
        horizon: readHorizonPref(),
      });
      brief.push(`【今日策略 · ${mode.title}】`);
      brief.push(mode.action);
      brief.push("");
      brief.push(`【判决】${dsig.verdict ?? "未就绪"}`);
    } catch { /* 策略读取失败不影响简报主体 */ }
    brief.push(`【底仓】低估值固定池 ${todayCodes.length} 只名单未变（周频跟踪，不再天天列）。`);
    // 账本实际下单：让推送和持仓页对得上（用户 2026-12-11「每天推的和持仓里看的都不一样」）。
    try {
      const { readBookSummary, renderBookLines } = await import("./lib/book-summary.ts");
      const bookLines = renderBookLines(await readBookSummary());
      if (bookLines.length) {
        brief.push("");
        brief.push(...bookLines);
      }
    } catch { /* 账本读不到不影响简报主体 */ }
    // 预算状态行（任务书 009）：silent 简报同样带预算状态。
    try {
      const { readCapitalBudget, budgetStatusOf, formatBudgetLine } = await import("../src/lib/market/capital-budget.ts");
      const budget = await readCapitalBudget(DATA_ROOT);
      const { readUserBook, OWNER_ID } = await import("../src/lib/market/book-file.ts");
      const { countOpenSince } = await import("../src/lib/market/follow-plan.ts");
      const book = await readUserBook<{ date: string; trades: { exit?: number | null; strategyId?: string | null; variant?: string | null }[] }>(OWNER_ID);
      const openPositions = countOpenSince(book.days ?? [], budget?.startedAt ?? null);
      const budgetLine = formatBudgetLine(budgetStatusOf(budget, openPositions));
      if (budgetLine) brief.push(`【${budgetLine}】`);
    } catch { /* 预算读不到不影响简报主体 */ }
    brief.push("每天这条简报=系统在运转；名单有变化会另推详情。");
    const { sendPushPlus } = await import("../src/lib/market/push.ts");
    const briefStartedAt = new Date().toISOString();
    const sent = await sendPushPlus(`今日简报 ${day}`, brief.join("\n"), "txt");
    await notePushAttempt({
      task: "auction-buys",
      planDate: stampDay,
      startedAt: briefStartedAt,
      sent,
      errorSummary: "轻量简报发送函数返回失败",
    });
    writeStamp(stampDay, sent);
    if (sent) writeFileSync(LAST_LIST, JSON.stringify({ date: day, codes: todayCodes }, null, 2));
    console.log(`[push-buys] 轻量简报（名单未变），${sent ? "已推送" : "推送失败"}`);
    return;
  }

  // 2026-12-17 统一推送模板：挂单与开仓同一套格式——能跟/名字代码/买价/卖价/止损/持多久/策略。
  // 跟单标记按中文策略标签粗判（reviewed 信号没有 style id），账本战绩只算已落袋。
  let bookDays: { date: string; trades: { exit?: number | null; entry: number; style?: string; variant?: string }[] }[] = [];
  try {
    const { readUserBook, OWNER_ID } = await import("../src/lib/market/book-file.ts");
    const book = await readUserBook<{ date: string; trades: { exit?: number | null; entry: number; style?: string; variant?: string }[] }>(OWNER_ID).catch(() => ({ days: [] }));
    bookDays = book.days ?? [];
  } catch { /* 账本读不到：标记降级为「样本少观察」，不阻断推送 */ }
  const { tagForStrategyLabel } = await import("../src/lib/market/follow-advice.ts");
  const { renderTradeLineMd } = await import("../src/lib/market/trade-line.ts");
  const fmt = (s: typeof buys[number]) => renderTradeLineMd({
    name: s.name, code: s.code,
    strategy: s.strategy, // reviewed 的 strategy 已是中文显示名（低估值/绝望底仓/热点·题材补涨）
    buy: s.buyPrice ?? null, sell: s.target ?? null, stop: s.stop ?? null, holdDays: s.holdDays ?? null,
    tag: tagForStrategyLabel(s.strategy, bookDays as never),
  });

  const lines: string[] = [];
  // 用户 2026-12-14「推送预测 + 持仓账本里开仓的股票」：两块置顶。
  const pred = predictionLines();
  if (pred.length) lines.push(...pred, "");
  const pos = await openPosLines();
  if (pos.length) lines.push(...pos, "");

  // 昨日自证（有推送时附带）
  try {
    const { readdirSync } = await import("node:fs");
    const auctionDir = dataPath("signals", "auction");
    const files = readdirSync(auctionDir).filter((f) => /^\d{4}-\d{2}-\d{2}\.json$/.test(f)).sort();
    const yesterdayFile = files.filter((f) => f.slice(0, 10) < day).slice(-1)[0];
    if (yesterdayFile) {
      const y = JSON.parse(readFileSync(join(auctionDir, yesterdayFile), "utf8")) as {
        date: string; rows: { id: string; name: string; auctionPrice?: number | null }[];
      };
      const uni = JSON.parse(readFileSync(dataPath("universe-cache.json"), "utf8")) as {
        payload?: { quotes?: { id: string; price: number }[] };
      };
      const nowPx = new Map((uni.payload?.quotes ?? []).map((q) => [q.id, q.price]));
      const rets: { name: string; ret: number }[] = [];
      for (const r of y.rows) {
        const p0 = r.auctionPrice; const p1 = nowPx.get(r.id);
        if (p0 && p1 && p0 > 0) rets.push({ name: r.name, ret: (p1 / p0 - 1) * 100 });
      }
      if (rets.length) {
        const avg = rets.reduce((s, r) => s + r.ret, 0) / rets.length;
        const win = rets.filter((r) => r.ret > 0).length;
        const best = [...rets].sort((a, b) => b.ret - a.ret).slice(0, 2);
        lines.push(`【昨日自证 · ${y.date} → 今天】`);
        lines.push(`${rets.length} 只：平均 ${avg >= 0 ? "+" : ""}${avg.toFixed(2)}% · 胜率 ${Math.round((win / rets.length) * 100)}% · 领涨 ${best.map((b) => `${b.name} ${b.ret >= 0 ? "+" : ""}${b.ret.toFixed(1)}%`).join("、")}`);
        lines.push("");
      }
    }
  } catch { /* 自证失败不影响推送 */ }

  // 今日策略模式：和 /today 页共用同一个决策引擎（strategy-router），
  // 让微信推送和页面口径完全一致——不再各说各的。
  try {
    const { routeStrategy } = await import("../src/lib/market/strategy-router.ts");
    const { todayRegime } = await import("../src/lib/market/regime-thermometer.ts");
    const { readHorizonPref } = await import("../src/lib/market/horizon-pref.ts");
    const closes = JSON.parse(readFileSync(dataPath("index-closes.json"), "utf8")) as { date: string; close: number }[];
    const reg = todayRegime(closes);
    const dsig = JSON.parse(readFileSync(dataPath("daily-signal.json"), "utf8")) as {
      passed?: { name: string; t: number; meanPct: number; n: number }[];
    };
    const horizon = readHorizonPref(); // 读用户在页面选择的资金性质，口径统一
    const mode = routeStrategy({
      regime: (reg?.regime === "进攻" || reg?.regime === "观察" || reg?.regime === "空仓" ? reg.regime : null) as "进攻" | "观察" | "空仓" | null,
      signals: dsig.passed ?? [],
      horizon,
    });
    lines.push(`【今日策略 · ${mode.title}】`);
    lines.push(mode.action);
    lines.push(`  该做：${mode.do.join(" / ")}`);
    lines.push(`  不做：${mode.dont.join(" / ")}`);
    lines.push("");
  } catch { /* 策略模式读取失败不影响买单推送 */ }

  // 主体内容
  if (pushType === "change") {
    lines.push(`【买单变化 · ${day}】低估值底仓名单有更新`);
    if (added.length) {
      lines.push(`新增 ${added.length} 只（可挂单）：`);
      for (const s of added) lines.push(`  ${fmt(s)}`);
    }
    if (removed.length) lines.push(`移出 ${removed.length} 只：${removed.join("、")}`);
    lines.push(` unchanged：${todayCodes.length - added.length} 只保持不变`);
  } else if (pushType === "weekly") {
    lines.push(`【本周底仓 · ${day} 周一】名单未变，仅周频提醒`);
    lines.push(`低估值固定池 ${buys.length} 只（PE≤18/PB≤2/市值≥100亿）：`);
    for (const s of buys.slice(0, 6)) lines.push(`  ${fmt(s)}`);
  } else {
    lines.push(`【首次买单 · ${day}】低估值固定池 ${buys.length} 只`);
    for (const s of buys.slice(0, 8)) lines.push(`  ${fmt(s)}`);
  }

  lines.push("");
  // 账本实际下单：推送和持仓页共用同一份口径（scripts/lib/book-summary.ts），
  // 不再「推的是候选名单、持仓页看的是账本」两套各说各的。
  try {
    const { readBookSummary, renderBookLines } = await import("./lib/book-summary.ts");
    const bookLines = renderBookLines(await readBookSummary());
    if (bookLines.length) {
      lines.push(...bookLines);
      lines.push("");
    }
  } catch { /* 账本读不到不影响买单推送 */ }

  // 日频判决：把闸门结论接进推送——有 t≥2 信号就说，没有就明确空仓
  try {
    const gate = JSON.parse(readFileSync(dataPath("daily-signal.json"), "utf8")) as { verdict: string; passed: { name: string }[] };
    lines.push(`【今日判决】${gate.verdict}`);
    if (gate.passed?.length) lines.push(`  过闸信号：${gate.passed.map((p) => p.name).join("、")}`);
  } catch {
    lines.push("【今日判决】日频判决闸门未就绪，低估值仅作底仓，不追高。");
  }
  // 预算状态行（任务书 009）：配了 data/capital-budget.json 才显示；未配=样本工厂，不打扰。
  // 2026-12-16：配了预算时再附「今日跟单方案」——按账户预算算每只买多少股、花多少钱、最大亏损，
  // 与 /today 跟单方案面板同一口径（follow-plan.ts buildFollowPlan）。
  try {
    const { readCapitalBudget } = await import("../src/lib/market/capital-budget.ts");
    const budget = await readCapitalBudget(DATA_ROOT);
    if (budget) {
      const { readUserBook, OWNER_ID } = await import("../src/lib/market/book-file.ts");
      const { formatFollowOrderLine } = await import("../src/lib/market/follow-plan.ts");
      const { buildCanonicalFollowPlanSnapshot, freezeFollowPlanOnce, readFollowPlanSnapshot, shouldFreezeFollowPlan } = await import("../src/lib/market/follow-plan-snapshot.ts");
      let book: {
        days?: {
          date: string;
          trades: {
            code?: string;
            id?: string;
            name?: string;
            entry?: number;
            exit?: number | null;
            exitDate?: string | null;
            style?: string;
            variant?: string | null;
            strategyId?: string | null;
            hold?: number;
          }[];
        }[];
      } | null = null;
      try {
        book = await readUserBook<{ date: string; trades: { exit?: number | null; strategyId?: string | null; variant?: string | null }[] }>(OWNER_ID);
      } catch {
        lines.push("【今日跟单方案不可执行】账本未知，持仓与预算占用无法核实；本次不显示可跟数量。");
      }
      if (book) {
        const frozen = await readFollowPlanSnapshot(day, { root: DATA_ROOT });
        let plan;
        if (frozen.ok) {
          plan = frozen.snapshot.status === "frozen" ? frozen.snapshot.plan : null;
          if (!plan) lines.push(`【今日跟单方案不可执行】${frozen.snapshot.why ?? "冻结快照没有可执行方案"}`);
        } else if (frozen.kind === "missing") {
          // 缺快照时仍然允许预览，但必须走 canonical builder。审核文件在
          // 09:26 前后可能暂时缺失：此时绝不冻结 unavailable（first-writer-wins
          // 会把当天唯一快照钉死），等 record-journal 或下一次推送恢复后再冻。
          let reviewed: unknown = null;
          try {
            reviewed = JSON.parse(readFileSync(dataPath("signals", "reviewed.json"), "utf8"));
          } catch {
            /* canonical builder 会把缺失名单落成 unavailable */
          }
          const preview = buildCanonicalFollowPlanSnapshot({
            executionDate: day,
            frozenAt: new Date().toISOString(),
            frozenBy: "push-buys",
            reviewed: reviewed as { date?: unknown; selectionDate?: unknown; signals?: unknown } | null,
            budget,
            bookDays: (book.days ?? []).map((d) => ({ date: d.date, trades: d.trades })),
          });
          plan = null;
          if (!shouldFreezeFollowPlan(preview, false)) {
            lines.push(`【今日跟单方案待审核】${preview.why ?? "审核名单尚未生成，稍后重试"}`);
          } else {
            const created = await freezeFollowPlanOnce(preview, { root: DATA_ROOT });
            const frozenAfter = created.created
              ? { ok: true as const, snapshot: preview }
              : created.existing;
            if (frozenAfter.ok) {
              plan = frozenAfter.snapshot.status === "frozen" ? frozenAfter.snapshot.plan : null;
              if (!plan) lines.push(`【今日跟单方案不可执行】${frozenAfter.snapshot.why ?? "冻结快照没有可执行方案"}`);
            } else {
              lines.push(`【今日跟单方案不可执行】冻结快照${frozenAfter.kind === "corrupt" ? "损坏" : "读不到"}，本次不显示可跟数量。`);
            }
          }
        } else {
          plan = null;
          lines.push(`【今日跟单方案不可执行】冻结快照${frozen.kind === "corrupt" ? "损坏" : "读不到"}，本次不显示可跟数量。`);
        }
        if (plan) {
          lines.push([
            "【今日跟单方案 · 预算模式】",
            `可跟：${plan.executableCount} / ${plan.orders.length} 只`,
            `计划金额：¥${Math.round(plan.totalAmount)} · 最大亏损：¥${Math.round(plan.totalMaxLoss)}`,
            `账户：总资金 ¥${budget.totalCapital} · 单笔上限 ¥${budget.perTrade}`,
            `持仓：${plan.openPositions} / ${budget.maxOpenPositions}`,
          ].join("\n"));
          const orderBlocks = plan.orders.map((o) => {
            if (!o.allowed) return `• ${o.name}\n   暂不可跟：${o.blockReason ?? "被拦"}`;
            const details = formatFollowOrderLine(o).split(" · ").map((field) => `   ${field}`);
            return [`• ${o.name}`, ...details].join("\n");
          });
          if (orderBlocks.length) lines.push("", orderBlocks.join("\n\n"));
        }
      }
    }
  } catch {
    lines.push("【今日跟单方案不可执行】预算或计划数据未知；本次不显示可跟数量。");
  }
  lines.push("");
  lines.push("注：低估值是长期固定股票池（本质银行beta），不是每日新机会——名单不变就不推。");
  lines.push("注：挂单/止损/目标/持有期均为策略计划价（quoteOrder 单一出处）；竞价审核价仅作审核参考，不是执行价。");
  // 挂单预期管理（任务书 003）：change/weekly/first 三种都走这里（同一 lines 数组），
  // 让用户分清「在等触价」和「已成交」——成交瞬间会另推「赤轨开仓」。
  lines.push("挂单价是限价等触价，触到才成交；成交瞬间会推『赤轨开仓』（含价格/止损/目标）。");

  const title = pushType === "change" ? `🔄 买单变化 ${day} +${added.length}` :
    pushType === "weekly" ? `📅 本周底仓 ${day}` : `🟢 今日买单 ${day}`;
  const { sendPushPlus } = await import("../src/lib/market/push.ts");
  const { preserveMarkdownLineBreaks } = await import("../src/lib/market/push-layout.ts");
  // 2026-12-17：票卡带颜色（重点跟绿/稳着跟蓝/别跟红/底仓观察灰）→ markdown 模板。
  const orderStartedAt = new Date().toISOString();
  const sent = await sendPushPlus(title, preserveMarkdownLineBreaks(lines.join("\n")), "markdown");
  await notePushAttempt({
    task: "auction-buys",
    planDate: stampDay,
    startedAt: orderStartedAt,
    sent,
    errorSummary: "买单发送函数返回失败",
  });
  if (sent) writeFileSync(LAST_LIST, JSON.stringify({ date: day, codes: todayCodes }, null, 2));
  writeStamp(stampDay, sent);
  console.log(`[push-buys] ${pushType}｜新增${added.length}移出${removed.length}｜${sent ? "已推送" : "推送失败"}`);
}

await main();
