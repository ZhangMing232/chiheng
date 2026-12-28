/**
 * 竞价审核：读取收盘后生成的候选信号，拉东财分时竞价数据审核每条信号。
 * 9:25 竞价结束后跑（约 9:26），审核结果写入 data/signals/reviewed.json。
 * 2026-11-09 晚起分两腿推送：中长线「明日买入单」+ 短线「短线买入单」
 * （题材补涨），每天各一条、无候选也推——静默只留给「服务没开」。
 *
 * 审核逻辑：
 * - 竞价出清价 vs 挂单价：差距在 ±2% 内 = 交易窗口正常
 * - 竞价量能 vs 近期日均：太低 = 流动性不足
 * - 竞价匹配量趋势：最后 5 分钟萎缩 = 警惕
 *
 * 用法：
 *   node --experimental-strip-types --import ./scripts/alias.mjs scripts/review-auction.ts
 */

import { readFile, writeFile, mkdir } from "node:fs/promises";
import { legOf, orderFieldsOf, type Leg } from "./lib/signal-legs.ts";
import { boardLimitPct } from "@/lib/market/short-forms";
import { heldCodes } from "./lib/held.ts";
import { auctionPushDayLine } from "../src/lib/market/push-day-label.ts";
import { isTradingDay, previousTradingDay, shanghaiDate, shanghaiMinutes } from "../src/lib/market/session.ts";
import { missingCandidateNoticeDue, nextMissingCandidateNoticeState } from "./lib/missing-candidates-notice.mjs";
import { auctionReviewPolicy, validateAuctionCandidates } from "./lib/auction-review-policy.mjs";

const DATA = process.env.CHIHENG_DATA_DIR ?? "data";
const pushStampPath = (day: string, leg: "long" | "short") => `${DATA}/signals/.auction-${leg}-${day}.stamp`;
// 2026-12-20：relay（题材补涨）家族白皮书 §3.4 封禁，变体全 rejected。
// 推送已合并为按策略分组的一条，不再有短线/长线两条腿。

/**
 * 在跑的具体策略 ID（变体独立，2026-12-20）：从账本最近5日读，按母策略分组。
 * 竞价审核的票由母策略选出，但真正建仓的是这些具体 id（value-stop10/value-stop8/value…）。
 */
async function runningStrategyIdsByStyle(): Promise<Record<string, string[]>> {
  try {
    const book = JSON.parse(await readFile(`${DATA}/books/dev-user.json`, "utf8")) as {
      days: { date: string; trades: { strategyId?: string; variant?: string; style?: string }[] }[];
    };
    const sorted = [...book.days].sort((a, b) => a.date.localeCompare(b.date));
    const recent = new Set(sorted.slice(-5).map((d) => d.date));
    const ids = new Set<string>();
    for (const d of sorted) {
      if (!recent.has(d.date)) continue;
      for (const t of d.trades) { const id = t.strategyId || t.variant || t.style; if (id) ids.add(id); }
    }
    const byStyle: Record<string, string[]> = {};
    for (const id of ids) {
      const style = id.split("-")[0]!;
      (byStyle[style] ??= []).push(id);
    }
    return byStyle;
  } catch { return {}; }
}

async function wasLegPushed(day: string, leg: "long" | "short"): Promise<boolean> {
  try {
    await readFile(pushStampPath(day, leg), "utf8");
    return true;
  } catch {
    return false;
  }
}

async function markLegPushed(day: string, leg: "long" | "short"): Promise<void> {
  await writeFile(pushStampPath(day, leg), new Date().toISOString());
}

interface Candidate {
  date: string;
  id: string;
  code: string;
  name: string;
  strategy: string;
  buyPrice: number;
  score: number;
  reason: string;
  stop?: number;
  target?: number;
  /** 腿：short 短线（题材补涨）/ long 中长线。generate-signals 2026-11-10 起写入，旧文件按策略名回退。 */
  leg?: Leg;
  /** 第 N 个交易日收盘走（买入日算第 1 日）。旧候选文件没有，按腿回退。 */
  holdDays?: number;
}

interface Reviewed extends Candidate {
  auctionPrice: number | null;
  auctionGap: number | null;   // (auction - buy) / buy * 100
  verdict: "ok" | "warn" | "skip";
  verdictReason: string;
}

async function main() {
  // 1. 读候选信号
  let candidates: { date: string; signals: Candidate[] };
  let rawCandidates: string;
  try {
    rawCandidates = await readFile(`${DATA}/signals/candidates.json`, "utf8");
  } catch {
    // 管道断了也要有声音：限频提示，且保持非零退出让服务在竞价窗口内继续检查候选恢复。
    console.log("没有候选信号文件");
    const today = shanghaiDate();
    const noticePath = `${DATA}/signals/.auction-candidates-missing-${today}.json`;
    let noticeState: { attempts?: number; lastAttemptAt?: string; sent?: boolean } | null = null;
    try {
      noticeState = JSON.parse(await readFile(noticePath, "utf8"));
    } catch {
      // 首次发送；损坏的诊断状态也只影响提示限频，不影响候选恢复检查。
    }
    if (missingCandidateNoticeDue(noticeState)) {
      let sent = false;
      let pushError: string | null = null;
      const pushStartedAt = new Date().toISOString();
      try {
        const { sendPushPlus } = await import("../src/lib/market/push.ts");
        sent = await sendPushPlus(
          `⚠️ 今日计划 · 执行日 ${today} · 候选文件缺失`,
          [
            `选股日未知 · 执行日 ${today}`,
            "昨日收盘后的信号文件缺失，今天暂时没有可审核的计划。",
            "这是管道缺口，不代表策略确认没有信号。",
          ].join("\n"),
          "txt",
        );
      } catch (e) {
        pushError = e instanceof Error ? e.message : String(e);
        console.log(`PushPlus 推送失败: ${pushError}`);
      }
      // 账本只记事实，不改 stamp / 不重试 / 不影响非零退出。
      const { notePushDelivery } = await import("../src/lib/market/push-delivery.ts");
      await notePushDelivery({
        task: "auction-buys",
        planDate: today,
        startedAt: pushStartedAt,
        result: sent ? "sent" : "failed",
        reason: sent ? "候选文件缺失提示" : pushError ?? "候选文件缺失提示发送失败",
      });
      try {
        await mkdir(`${DATA}/signals`, { recursive: true });
        await writeFile(noticePath, JSON.stringify(nextMissingCandidateNoticeState(noticeState, sent), null, 2));
      } catch (e) {
        console.error(`缺失候选提示状态写入失败: ${e instanceof Error ? e.message : String(e)}`);
      }
    }
    // 缺候选时绝不写 reviewed.json；非零退出使 scheduler 重试，候选若恢复可继续审核。
    process.exitCode = 1;
    return;
  }

  try {
    const parsed: unknown = JSON.parse(rawCandidates);
    candidates = validateAuctionCandidates(parsed) as { date: string; signals: Candidate[] };
  } catch (error) {
    console.error(`候选信号文件格式无效，拒绝审核：${error instanceof Error ? error.message : String(error)}`);
    process.exitCode = 1;
    return;
  }

  const executionDay = shanghaiDate();
  const expectedSelectionDay = previousTradingDay(executionDay);
  if (!isTradingDay(executionDay) || candidates.date !== expectedSelectionDay) {
    console.error(`候选信号日期 ${candidates.date ?? "缺失"} 不是执行日前一交易日 ${expectedSelectionDay ?? "未知"}，拒绝审核旧候选`);
    process.exitCode = 1;
    return;
  }

  if (!candidates.signals?.length) {
    // 空候选也走完推送流程（下面两腿各推一条「今日无候选」），不再静默 return
    console.log("候选信号为空，仍推「无候选」说明");
  }

  console.log(`候选信号 ${candidates.signals.length} 条，开始竞价审核...\n`);

  const reviewed: Reviewed[] = [];

  for (let ci = 0; ci < candidates.signals.length; ci++) {
    const s = candidates.signals[ci];
    let auctionPrice: number | null = null;
    let prevClose: number | null = null;

    try {
      // 用腾讯快照接口（东财被墙）拿开盘价作为竞价审核依据
      const prefix = s.id.startsWith("sh") ? "sh" : "sz";
      const url = `https://web.sqt.gtimg.cn/utf8/q=${prefix}${s.code}`;
      const res = await fetch(url, { headers: { "User-Agent": "Mozilla/5.0" }, signal: AbortSignal.timeout(8000) });
      const text = await res.text();
      const fields = text.split("~");
      // 腾讯快照格式：0=name, 3=现价, 4=昨收, 5=开盘(竞价出清价)
      const openPrice = Number(fields[5]);
      const pc = Number(fields[4]);
      if (pc > 0) prevClose = pc;
      if (openPrice > 0) auctionPrice = openPrice;
    } catch (e) {
      console.log(`  ${s.code} ${s.name} 竞价数据拉取失败: ${e instanceof Error ? e.message : String(e)}`);
    }

    // 审核判决
    let verdict: Reviewed["verdict"] = "ok";
    let verdictReason = "";
    let gap: number | null = null;

    if (auctionPrice == null) {
      verdict = "skip";
      verdictReason = "竞价数据缺失，无法审核";
    } else if (
      // 一字涨停拦截（2026-11-10 P1-3 撮合口径）：竞价开在涨停价附近＝封死，
      // 挂单价买不到，不追（追板/连板是项目最强反向 t=−10.2）。
      // 涨跌停幅度唯一出处是 short-forms.ts 的 boardLimitPct，容差同它的 TOUCH。
      prevClose != null &&
      auctionPrice >= prevClose * (1 + (boardLimitPct(s.id) - 0.15) / 100) * 0.998
    ) {
      verdict = "skip";
      verdictReason = "竞价封死涨停（开盘即板），挂单价买不到——不追";
    } else {
      gap = ((auctionPrice - s.buyPrice) / s.buyPrice) * 100;
      if (gap > 3) {
        verdict = "warn";
        verdictReason = `竞价高开 ${gap.toFixed(1)}%，挂单价 ${s.buyPrice} 可能买不到，建议等开盘回踩`;
      } else if (gap < -3) {
        verdict = "warn";
        verdictReason = `竞价低开 ${Math.abs(gap).toFixed(1)}%，有更便宜的买入机会，但需确认不是利空`;
      } else if (gap >= -2 && gap <= 2) {
        verdict = "ok";
        // 2026-11-17 修：卡片另有竞价行显示价格和涨跌，这里不再重复两个数字。
        verdictReason = `窗口正常：竞价较挂单偏差 ${gap.toFixed(1)}%，可按竞价买入`;
      } else {
        verdict = "warn";
        verdictReason = `竞价 ${auctionPrice} vs 挂单 ${s.buyPrice}，偏差 ${gap.toFixed(1)}%，建议观望`;
      }
    }

    // skip 的行也要落盘（2026-11-09 修：原来 reviewed.push 在 else 里，拉不到竞价的
    // 候选直接蒸发、skip 恒 0——「没审成」必须看得见，不能比「审过」更隐形）
    reviewed.push({
      ...s,
      auctionPrice,
      auctionGap: gap != null ? +gap.toFixed(2) : null,
      verdict,
      verdictReason,
    });

    // 东财接口限流
    if (ci % 20 === 19) await new Promise(r => setTimeout(r, 500));
  }

  const ok = reviewed.filter(r => r.verdict === "ok");
  const warn = reviewed.filter(r => r.verdict === "warn");
  const skip = reviewed.filter(r => r.verdict === "skip");

  console.log(`审核完成：🟢 ${ok.length} 可执行 | 🟡 ${warn.length} 需观望 | ⚪ ${skip.length} 跳过\n`);

  // 腿归属：新候选文件带 leg 字段；旧文件按策略名回退（规则在 scripts/lib/signal-legs.ts）
  // 2026-12-28 全面止损收敛：LIVE_NEW_BUYS_ENABLED=false 时竞价审核仍记录数据，但不给用户推新买入。
  const { LIVE_NEW_BUYS_ENABLED } = await import("../src/lib/market/strategies.ts");
  const longRows = LIVE_NEW_BUYS_ENABLED ? reviewed.filter((r) => legOf(r) !== "short") : []; // relay 封禁后无 short，双保险

  // 窗口标记：只有 9:26~12:00 的腾讯「开盘价」才是今晨竞价；别的时间跑（手动预演/
  // 补跑）拿到的是当日开盘价代用——标【预演】，不让代用数字冒充竞价。
  const hm = shanghaiMinutes();
  const { inWindow, sendPushes, persistReviewed } = auctionReviewPolicy(hm);
  const tag = inWindow ? "" : "【预演】";
  const selectionDay = candidates.date;
  const dayLine = auctionPushDayLine(selectionDay, executionDay, inWindow);

  /**
   * 每只票近 5 日平均振幅 (H-L)/C，用来定「这只票能容忍多高的高开」。
   * 只读本地 K 线（≤20 个文件），不联网。拿不到就返回 null，调用方退回默认 2%。
   */
  const atrOf = async (id: string): Promise<number | null> => {
    try {
      const raw = JSON.parse(await readFile(`data/backtest/kline/${id}.json`, "utf8")) as
        | { date: string; c: number; h: number; l: number }[]
        | { bars: { date: string; c: number; h: number; l: number }[] };
      const bars = Array.isArray(raw) ? raw : raw.bars;
      const past = bars.filter((b) => b.date < executionDay).slice(-5);
      const vals = past.map((b) => (b.c > 0 ? (b.h - b.l) / b.c : 0)).filter((v) => v > 0);
      if (vals.length < 3) return null;
      return vals.reduce((a, b) => a + b, 0) / vals.length;
    } catch {
      return null;
    }
  };
  const atrMap = new Map<string, number | null>();
  for (const r of reviewed) atrMap.set(r.id, await atrOf(r.id));

  // ── 「市场在玩什么」概览：涨停/连板/最高板/炸板率/情绪 + 题材热度 Top6 ──
  //    2026-11-12 合并推送：原来 9:26 这里推两条腿，runDecisionPush 再推一条「今日决策」，
  //    三条说的是同一件事、内容还重叠。现在概览并进当天第一条（中长线腿）顶部，
  //    决策那条不再单独发（push-decision.ts 留着手动补发用）。
  const marketLines = await (async (): Promise<string[]> => {
    const readMaybe = async <T,>(p: string): Promise<T | null> => {
      try {
        return JSON.parse(await readFile(`${DATA}/${p}`, "utf8")) as T;
      } catch {
        return null;
      }
    };
    const snap = await readMaybe<{
      limitUp?: unknown[];
      limitDown?: unknown[];
      summary?: { ladder?: { streak: number; count: number }[]; breakRate?: number | null } | null;
    }>("signals/limit-pools-today.json");
    const th = await readMaybe<{
      hot?: { name: string; limitUp: number; avg: number; leader?: { name?: string } | null }[];
    }>("theme-heat.json");
    if (!snap && !th) return [];
    const ladder = snap?.summary?.ladder ?? [];
    const ladderCount = ladder.reduce((n, l) => n + (l.streak >= 2 ? l.count : 0), 0);
    const maxStreak = ladder.reduce((m, l) => Math.max(m, l.streak), 0);
    const br = snap?.summary?.breakRate ?? null;
    const mood =
      br != null && br >= 0.4
        ? "退潮 —— 炸板率高，追高被套概率大，短线少动"
        : maxStreak >= 5
          ? "沸点 —— 情绪亢奋，只跟题材不追高连板"
          : ladderCount >= 15 && (br ?? 0) < 0.25
            ? "温和偏热 —— 梯队健康，短线可做题材龙头"
            : ladderCount < 5
              ? "冰点 —— 情绪冷，冰点不抄底，观望"
              : "温和 —— 中性，只做有题材支撑的票";
    const out: string[] = [];
    out.push(
      `涨停 ${snap?.limitUp?.length ?? 0} 只 · 连板 ${ladderCount} 只 · 最高 ${maxStreak} 板\n跌停 ${snap?.limitDown?.length ?? 0} 只 · 炸板率 ${br != null ? (br * 100).toFixed(0) + "%" : "—"}`,
    );
    out.push(`情绪：${mood}`);
    for (const t of (th?.hot ?? []).slice(0, 6)) {
      out.push(`· ${t.name}\n  涨停 ${t.limitUp} 只 · 均涨幅 ${t.avg > 0 ? "+" : ""}${t.avg.toFixed(1)}% · 龙头 ${t.leader?.name ?? "—"}`);
    }
    return out;
  })();

  let pushSent = await wasLegPushed(executionDay, "long"); // 沿用 long stamp 去重（同一天一条）
  const { notePushAttempt, notePushSkip, notePushDelivery } = await import("../src/lib/market/push-delivery.ts");
  if (sendPushes && pushSent) {
    // 真实自动任务被去重 stamp 挡下——「今天已推过」不是失败，也不写 new stamp。
    await notePushSkip({ task: "auction-buys", planDate: executionDay, reason: "今日已推送，去重跳过" });
  }

  // ── PushPlus：一条推送，按具体策略分组（2026-12-20 去掉「腿」概念）。
  //    短线腿（relay/题材补涨）已被白皮书封禁，不再有第二条推送。
  //    每天必响——无候选也推「今日无候选」，静默只留给「服务没开」。────────
  const buyPushStartedAt = new Date().toISOString();
  let buyPushError: string | null = null;
  if (sendPushes && !pushSent) try {
    const { sendPushPlus } = await import("../src/lib/market/push.ts");
    const { renderPushSections } = await import("../src/lib/market/push-layout.ts");
    const held = await heldCodes();
    const gapText = (r: (typeof reviewed)[number]) =>
      r.auctionGap != null ? `${r.auctionGap > 0 ? "+" : ""}${r.auctionGap}%` : "--";
    const fmt = (r: (typeof reviewed)[number], mark: string) => {
      const order = orderFieldsOf({ ...r, auctionPrice: r.auctionPrice, atrPct: atrMap.get(r.id) ?? null });
      const orderLines = order.split(" | ").map((field) => `   ${field}`);
      return [
        `${mark} ${r.name}（${r.code}）`,
        ...orderLines,
        `   竞价审核价：${r.auctionPrice ?? "—"} · 偏离昨收 ${gapText(r)}`,
      ].join("\n");
    };

    // 已持仓挡 + 只保留在跑策略的候选（relay 封禁后 reviewed 里理论无 short，双保险）
    const fresh = longRows.filter((r) => !held.has(r.code));
    const lok = fresh.filter((r) => r.verdict === "ok");
    const lwarn = fresh.filter((r) => r.verdict === "warn");
    const lskip = fresh.filter((r) => r.verdict === "skip");
    const heldRows = longRows.filter((r) => held.has(r.code));

    // 按具体策略分组：reviewed 的 strategy 是中文名 → 映射回在跑的具体 id（变体独立）
    const byStyle = await runningStrategyIdsByStyle();
    const strategyLabel = (cn: string): string => {
      const base = cn === "低估值" ? "value" : cn === "绝望底仓" ? "despair" : cn;
      const ids = byStyle[base] ?? [];
      return ids.length ? ids.join(" / ") : base;
    };
    const groups = new Map<string, (typeof reviewed)[number][]>();
    for (const r of [...lok, ...lwarn]) {
      const g = groups.get(r.strategy) ?? [];
      g.push(r);
      groups.set(r.strategy, g);
    }

    const sections: { title: string; lines: string[] }[] = [];
    for (const [strategy, list] of groups) {
      sections.push({
        title: `${strategyLabel(strategy)} · ${list.length} 只`,
        lines: [list.slice(0, 10).map((r) => fmt(r, r.verdict === "ok" ? "🟢" : "🟡")).join("\n\n")],
      });
    }
    const total = lok.length + lwarn.length;
    const title = `买入单 ${executionDay}${total ? ` · ${total}只` : " · 无候选"}`;
    if (!sections.length) sections.push({ title: "审核结果", lines: ["今天没有可新挂的票——不买就是今天的操作。"] });
    if (heldRows.length) sections.push({ title: `已持仓 · ${heldRows.length} 只`, lines: [`不重复挂：${heldRows.map((r) => r.name).join("、")}`] });
    if (lskip.length) sections.push({ title: "未完成审核", lines: [`${lskip.length} 只竞价数据缺失没审成（不是没信号）`] });
    sections.push({
      title: "执行说明",
      lines: [
        "买入日算第 1 日，行末「走 第N日」那天收盘卖；止损/目标先到先走 · 买入当天不卖",
        "挂单价打到才买。单笔不保证，30 笔一批算期望；连亏是这套打法的常态。",
        ...(lok.length === 0 && lwarn.length > 0 ? ["今天没有到买点的票——🟡 就是不买，等明天。"] : []),
      ],
    });
    const body = renderPushSections({
      intro: [tag ? `${tag}${dayLine}` : dayLine],
      sections: [
        ...(marketLines.length ? [{ title: "市场概览", lines: marketLines }] : []),
        ...sections,
      ],
    });
    const sent = await sendPushPlus(title, body, "txt");
    pushSent = sent;
    // 发送函数返回 true 才记成功；账本失败不影响 stamp 和审核落盘。
    await notePushAttempt({
      task: "auction-buys",
      planDate: executionDay,
      startedAt: buyPushStartedAt,
      sent,
      errorSummary: "买入单发送函数返回失败",
    });
    if (sent) await markLegPushed(executionDay, "long");
    console.log(sent ? "买入单推送已发送（按策略分组）" : "买入单没推出去（看上一行的原因），审核结果已落盘不影响页面");
  } catch (e) {
    buyPushError = e instanceof Error ? e.message : String(e);
    console.log(`PushPlus 推送失败: ${buyPushError}`);
    await notePushDelivery({
      task: "auction-buys",
      planDate: executionDay,
      startedAt: buyPushStartedAt,
      result: "failed",
      reason: buyPushError ?? "买入单推送异常",
    });
    // 保留已成功腿的 stamp；下一轮只补失败的腿。
  } else {
    console.log("当前不在竞价审核窗口：仅保存独立预演归档，不推送订单、不覆盖正式审核结果");
  }
  for (const r of ok.slice(0, 5)) console.log(`  🟢 ${r.code} ${r.name} | ${r.strategy} | ${r.verdictReason}`);
  for (const r of warn.slice(0, 5)) console.log(`  🟡 ${r.code} ${r.name} | ${r.strategy} | ${r.verdictReason}`);
  for (const r of skip.slice(0, 5)) console.log(`  ⚪ ${r.code} ${r.name} | ${r.strategy} | ${r.verdictReason}`);

  // 落盘
  await mkdir(`${DATA}/signals`, { recursive: true });
  if (persistReviewed) {
    await writeFile(`${DATA}/signals/reviewed.json`, JSON.stringify({
      date: executionDay,
      selectionDate: candidates.date,
      candidates: candidates.signals.length,
      reviewed: reviewed.length,
      ok: ok.length,
      warn: warn.length,
      skip: skip.length,
      pushesSent: pushSent,
      signals: reviewed,
    }, null, 2));
  }
  // PE 最低快照（2026-11-28）：验证固定池"PE最低那只"的稳定性——
  // 每天追加一行，攒历史后才能回答"明天PE最低的会不会换票"。
  // append-only jsonl，一行一日本来就幂等（同日重跑会有两行，分析时按日期取最后）。
  if (persistReviewed) {
    const peOf = (s: Reviewed) => {
      const m = /市盈率 ([\d.]+)/.exec(s.reason ?? "");
      return m ? parseFloat(m[1]) : null;
    };
    const withPe = reviewed
      .filter((s) => s.verdict === "ok" && s.auctionPrice != null)
      .map((s) => ({ name: s.name, code: s.code, pe: peOf(s), auctionPrice: s.auctionPrice }))
      .filter((s) => s.pe != null)
      .sort((a, b) => (a.pe ?? 0) - (b.pe ?? 0));
    if (withPe.length) {
      await writeFile(
        `${DATA}/signals/pe-low-history.jsonl`,
        `${JSON.stringify({ date: executionDay, top: withPe.slice(0, 3) })}\n`,
        { flag: "a" },
      );
    }
  }
  // 竞价价落盘攒历史（2026-11-10）：以前 9:26 拉到的开盘价只用来判一次 verdict 就丢，
  // 攒不出「竞价强弱」的时间序列。现在每天存一份；拉不到的留痕写缺失，不补 0。
  // 非竞价窗口跑属预演，开盘价只是代用，必须在文件里说清，不许冒充当日真实竞价。
  const archiveDay = executionDay;
  const generatedAt = new Date();
  const archiveBucket = inWindow ? "auction" : "auction-preview";
  const archiveName = inWindow
    ? `${archiveDay}.json`
    : `${archiveDay}-${generatedAt.toISOString().replace(/[:.]/g, "-")}.json`;
  await mkdir(`${DATA}/signals/${archiveBucket}`, { recursive: true });
  const auctionFile = `${DATA}/signals/${archiveBucket}/${archiveName}`;
  await writeFile(
    auctionFile,
    JSON.stringify(
      {
        date: archiveDay,
        selectionDate: candidates.date,
        generatedAt: generatedAt.toISOString(),
        source: "腾讯快照开盘价（9:25 集合竞价出清价代用）",
        inWindow,
        note: inWindow
          ? "竞价窗口内抓取，开盘价=当日竞价出清价"
          : "非竞价窗口（预演/补跑）：开盘价代用，不是当日真实竞价数据",
        candidates: reviewed.length,
        priced: reviewed.filter((r) => r.auctionPrice != null).length,
        missing: reviewed.filter((r) => r.auctionPrice == null).length,
        rows: reviewed.map((r) => ({
          id: r.id,
          code: r.code,
          name: r.name,
          leg: legOf(r),
          strategy: r.strategy,
          buyPrice: r.buyPrice,
          auctionPrice: r.auctionPrice,
          auctionGap: r.auctionGap,
          verdict: r.verdict,
          status: r.auctionPrice == null ? "竞价价缺失（不是没有信号）" : "ok",
        })),
      },
      null,
      2,
    ),
  );
  if (sendPushes && !pushSent) process.exitCode = 1;
  console.log(`竞价价已存档 → ${auctionFile}`);
  if (persistReviewed) console.log(`\n审核结果已保存到 ${DATA}/signals/reviewed.json`);
}

main().catch(e => { console.error(e); process.exit(1); });
