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
import { auctionPushDayLine, auctionPushTitle } from "../src/lib/market/push-day-label.ts";
import { isTradingDay, previousTradingDay, shanghaiDate, shanghaiMinutes } from "../src/lib/market/session.ts";
import { missingCandidateNoticeDue, nextMissingCandidateNoticeState } from "./lib/missing-candidates-notice.mjs";
import { auctionReviewPolicy, validateAuctionCandidates } from "./lib/auction-review-policy.mjs";

const DATA = process.env.CHIHENG_DATA_DIR ?? "data";
const pushStampPath = (day: string, leg: "long" | "short") => `${DATA}/signals/.auction-${leg}-${day}.stamp`;
// 2026-12-20：relay（题材补涨）家族白皮书 §3.4 封禁，变体全 rejected。
// 默认不推短线腿；RELAY_ENABLED=1 显式开启（仅限未来新建独立策略版本）。
const RELAY_ENABLED = process.env.RELAY_ENABLED === "1";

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
        console.log(`PushPlus 推送失败: ${e instanceof Error ? e.message : String(e)}`);
      }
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
  const shortRows = reviewed.filter((r) => legOf(r) === "short");
  const longRows = reviewed.filter((r) => legOf(r) !== "short");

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
    const out = ["【市场在玩什么】"];
    out.push(
      `涨停 ${snap?.limitUp?.length ?? 0} · 连板 ${ladderCount} · 最高 ${maxStreak}板 · 跌停 ${snap?.limitDown?.length ?? 0} · 炸板率 ${br != null ? (br * 100).toFixed(0) + "%" : "—"}`,
    );
    out.push(`情绪：${mood}`);
    for (const t of (th?.hot ?? []).slice(0, 6)) {
      out.push(`  · ${t.name}｜${t.limitUp}涨停｜均${t.avg > 0 ? "+" : ""}${t.avg.toFixed(1)}%｜龙头${t.leader?.name ?? "—"}`);
    }
    return out;
  })();

  let longPushSent = await wasLegPushed(executionDay, "long");
  let shortPushSent = await wasLegPushed(executionDay, "short");

  // ── PushPlus 推送：两腿各推一条（2026-11-09 晚补「早上看不到短线」的洞：
  //    短线原来只有 15:10 收盘热榜，早盘管道里根本没有它）。每天必响——
  //    无候选也推「今日无候选」，静默只留给「服务没开」。─────────────────
  if (sendPushes) try {
    const { sendPushPlus } = await import("../src/lib/market/push.ts");
    const held = await heldCodes();
    const gapText = (r: (typeof reviewed)[number]) =>
      r.auctionGap != null ? `${r.auctionGap > 0 ? "+" : ""}${r.auctionGap}%` : "--";

    // 中长线腿：原「明日买入单」格式不动（2026-11-09 用户要求「选出→告诉我让我买入」）：
    // 执行行压成「买 价格 | 止损 | 目标」三要素，一眼可下单；纪律一行钉死。
    if (!longPushSent) {
      const fmt = (r: (typeof reviewed)[number], mark: string) =>
        `${mark} ${r.name} ${r.code} | ${orderFieldsOf({ ...r, auctionPrice: r.auctionPrice, atrPct: atrMap.get(r.id) ?? null })} | 竞价${r.auctionPrice} ${gapText(r)}`;
      // 已持仓挡（2026-12-10 用户点破「买过就不重复挂」）：账本未结的票不重复挂——
      // 挑战者线早有这道挡，推送层今天才接上。已持有的只报名单，不报挂单行。
      const heldRows = longRows.filter((r) => held.has(r.code));
      const freshRows = longRows.filter((r) => !held.has(r.code));
      const lok = freshRows.filter((r) => r.verdict === "ok");
      const lwarn = freshRows.filter((r) => r.verdict === "warn");
      const lskip = freshRows.filter((r) => r.verdict === "skip");
      const lines = [
        ...lok.slice(0, 10).map((r) => fmt(r, "🟢")),
        ...lwarn.slice(0, 10).map((r) => fmt(r, "🟡")),
      ];
      const title = auctionPushTitle(tag, executionDay, "long", lok.length, lwarn.length, lskip.length);
      const byStyle = await runningStrategyIdsByStyle();
      const valueIds = [...(byStyle.value ?? []), ...(byStyle.despair ?? [])];
      const sent = await sendPushPlus(title, [
        dayLine,
        ...marketLines,
        ...(valueIds.length ? [`🎯 具体策略（变体独立）：${valueIds.join(" / ")}`] : []),
        "──────────────────",
        ...(lines.length ? lines : ["今天没有可新挂的中长线票——不买就是今天的操作。"]),
        ...(heldRows.length ? [`🔒 已持有 ${heldRows.length} 只（不重复挂）：${heldRows.map((r) => r.name).join("、")}`] : []),
        ...(lskip.length ? [`⚪ ${lskip.length} 只竞价数据缺失没审成（不是没信号）`] : []),
        "──────────────────",
        "怎么走：买入日算第 1 日，行末「走 第N日」那天收盘卖；止损/目标先到先走 · 买入当天不卖",
        "挂单价打到才买。单笔不保证，30 笔一批算期望；连亏是这套打法的常态。",
        ...(lok.length === 0 && lwarn.length > 0 ? ["今天没有到买点的票——🟡 就是不买，等明天。"] : []),
      ].join("\n"), "txt");
      longPushSent = sent;
      if (sent) await markLegPushed(executionDay, "long");
      console.log(sent ? "中长线腿推送已发送" : "中长线腿没推出去（看上一行的原因），审核结果已落盘不影响页面");
    }

    // 短线腿：题材补涨「短线买入单」。relay 已封禁 —— 默认不推，标记已处理避免 exitCode 反复重试。
    if (!RELAY_ENABLED && !shortPushSent) {
      shortPushSent = true; // 封禁期不算"漏推"，避免 scheduler 反复重试
      console.log("短线腿（题材补涨）：relay 已封禁，跳过推送（RELAY_ENABLED=1 可显式开启）");
    }
    if (RELAY_ENABLED && !shortPushSent) {
      const fmt = (r: (typeof reviewed)[number], mark: string) =>
        `${mark} ${r.name} ${r.code}｜${r.reason.slice(0, 24)}｜${orderFieldsOf({ ...r, auctionPrice: r.auctionPrice, atrPct: atrMap.get(r.id) ?? null })} | 竞价${r.auctionPrice} ${gapText(r)}`;
      const heldS = shortRows.filter((r) => held.has(r.code));
      const freshS = shortRows.filter((r) => !held.has(r.code));
      const sok = freshS.filter((r) => r.verdict === "ok");
      const swarn = freshS.filter((r) => r.verdict === "warn");
      const sskip = freshS.filter((r) => r.verdict === "skip");
      const lines = [
        ...sok.slice(0, 8).map((r) => fmt(r, "🟢")),
        ...swarn.slice(0, 5).map((r) => fmt(r, "🟡")),
      ];
      const title = auctionPushTitle(tag, executionDay, "short", sok.length, swarn.length, sskip.length);
      const byStyleShort = await runningStrategyIdsByStyle();
      const relayIds = byStyleShort.relay ?? [];
      // 题材补涨目前只有观察推送、未在账本建仓：没有在跑的具体 id 时显示策略本身，不空着
      const shortStrategyLabel = relayIds.length ? relayIds.join(" / ") : "题材补涨(未建仓·观察)";
      const sent = await sendPushPlus(title, [
        dayLine,
        [`🎯 具体策略：${shortStrategyLabel}`],
        "──────────────────",
        ...(lines.length ? lines : ["今日无短线候选：题材没烧（≥3 只涨停的概念板为 0）或热题材都已启动。"]),
        ...(heldS.length ? [`🔒 已持有 ${heldS.length} 只（不重复挂）：${heldS.map((r) => r.name).join("、")}`] : []),
        ...(sskip.length ? [`⚪ ${sskip.length} 只竞价数据缺失没审成（不是没信号）`] : []),
        "──────────────────",
        "题材补涨＝昨日热题材里还没动的票，赌浪拍到头上。",
        "怎么走：行末「走 第N日」那天收盘卖；止损/目标先到先走 · 买入当天不卖 · 勿碰已涨停/连板（板越高次日越亏）。",
        "挂单价打到才买。回测口径：补涨 +0.06% 无优势，小仓试错，30 笔一批算期望。",
      ].join("\n"), "txt");
      shortPushSent = sent;
      if (sent) await markLegPushed(executionDay, "short");
      console.log(sent ? "短线腿推送已发送" : "短线腿没推出去（看上一行的原因），审核结果已落盘不影响页面");
    }
  } catch (e) {
    console.log(`PushPlus 推送失败: ${e instanceof Error ? e.message : String(e)}`);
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
      pushesSent: longPushSent && shortPushSent,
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
  if (sendPushes && (!longPushSent || !shortPushSent)) process.exitCode = 1;
  console.log(`竞价价已存档 → ${auctionFile}`);
  if (persistReviewed) console.log(`\n审核结果已保存到 ${DATA}/signals/reviewed.json`);
}

main().catch(e => { console.error(e); process.exit(1); });
