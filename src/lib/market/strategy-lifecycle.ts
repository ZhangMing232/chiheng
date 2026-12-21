/**
 * 策略状态登记簿——哪些在运行、哪些已淘汰、为什么。
 *
 * 为什么要它（2026-12-11 用户「记录好哪些已淘汰，哪些在运行，梳理清楚」）：
 * 状态原本散在三处，而且互相矛盾：
 *   1. `challengers.json` 的 status（变体：running / rejected）
 *   2. `strategy-gates.json` 的 state（母策略闸门：disabled）
 *   3. 代码里的 ACTIVE_STYLES / RETIRED_STYLES
 * 光看任何一处都会得出错误结论——比如 challenger 标 running，但它的母策略
 * 早已淘汰、记账进程根本不给它建仓。
 *
 * 这里把三处合成**一个真相**：每个策略一行，状态从「最近有没有真在下单」推断，
 * 而不是只信配置文件——配置说 running 但账本一个月没动静，那就不算在运行。
 */

import type { BookDay } from "@/lib/market/hub";
import { strategyIdOf, type VariantDef } from "@/lib/market/hub";

/** 策略的生命状态。 */
export type StrategyState =
  /** 还在下单。 */
  | "运行中"
  /** 配置说在跑，但账本近期没动静（空转）。 */
  | "空转"
  /** 已淘汰，不再建仓，只结算历史仓。 */
  | "已淘汰"
  /** 账本里有历史，但已停且无明确淘汰记录。 */
  | "已停";

export type StrategyLifecycle = {
  id: string;
  name: string;
  state: StrategyState;
  /** 为什么是这个状态（来自哪份配置 / 账本实测）。 */
  basis: string;
  /** challengers.json 的 status 原值；母策略为空。 */
  configStatus: string;
  /** 账本累计笔数。 */
  n: number;
  /** 未平仓笔数。 */
  holding: number;
  /** 账本里最后一笔的日期。 */
  lastDay: string;
  /** 距最新交易日多少个交易日没动静（0 = 当天还在下）。 */
  idleDays: number;
  /** 近 5 个交易日有没有新开仓。 */
  activeLately: boolean;
};

/**
 * 原版策略（无 variant）的代码层名单——**只管原版自己，不管变体**。
 *
 * 2026-12-11 用户口径：变体是独立策略，不因母策略状态被连坐。
 * 原来这两个 Set 按 style 匹配，变体因为 style 相同被一起判成「已淘汰」
 * （rebound-hold12 / trend-stop8 曾被连坐）。现在只在**这个 id 就是原版本身**
 * （id === style）时才查这两个名单。
 */
const CODE_ACTIVE = new Set(["value", "despair"]);
const CODE_RETIRED = new Set(["rebound", "early", "trend", "relay"]);

/** 母策略闸门（data/strategy-gates.json）的 disabled 记录。 */
export type GateRecord = { state?: string; reason?: string; since?: string };

/** 这个 id 是不是「原版策略本身」（无 variant）——变体一律返回 false。 */
function isPlainStyle(id: string, style: string): boolean {
  return id === style;
}

/**
 * 合成策略状态登记簿。
 *
 * @param days       账本全部天
 * @param variants   challengers.json 的变体定义
 * @param gates      strategy-gates.json
 * @param recentDays 「近期」取几个交易日（默认 5）
 */
export function buildLifecycle(
  days: BookDay[],
  variants: VariantDef[],
  gates: Record<string, GateRecord> = {},
  recentDays = 5,
  genomeCandidates: { id: string; name?: string; status?: string; paperStatus?: string; paperVerdict?: { reason?: string } | null }[] = [],
): StrategyLifecycle[] {
  const defById = new Map(variants.map((v) => [v.id, v]));
  const genomeById = new Map(genomeCandidates.map((candidate) => [candidate.id, candidate]));
  const sorted = [...days].sort((a, b) => (a.date < b.date ? -1 : 1));

  // 先按策略汇总账本痕迹
  const acc = new Map<string, { n: number; holding: number; lastDay: string; style: string }>();
  for (const day of sorted) {
    for (const t of day.trades) {
      const id = strategyIdOf(t);
      let a = acc.get(id);
      if (!a) {
        a = { n: 0, holding: 0, lastDay: "", style: t.style ?? "" };
        acc.set(id, a);
      }
      a.n++;
      if (t.exit == null) a.holding++;
      if (day.date > a.lastDay) a.lastDay = day.date;
    }
  }

  const out: StrategyLifecycle[] = [];
  for (const [id, a] of acc) {
    const def = defById.get(id);
    const genome = genomeById.get(id);
    // 原版 = id 就是 style 本身（value / rebound …）；变体 id 带后缀（value-stop10），
    // 一律走它自己的 status，不查母策略名单。
    const mother = isPlainStyle(id, a.style);
    const gate = gates[id];
    const configStatus = def?.status ?? genome?.paperStatus ?? genome?.status ?? "";

    // 距最新交易日隔了几个交易日
    const idx = sorted.findIndex((d) => d.date === a.lastDay);
    const idleDays = idx < 0 ? sorted.length : sorted.length - 1 - idx;
    // 「近期」按交易日数算：最近 recentDays 个交易日内有开仓才算活跃。
    // 不用 a.recent 的集合判定——账本天数少于 recentDays 时 slice 会把老账全算进来。
    const activeLately = idleDays < recentDays;

    let state: StrategyState;
    let basis: string;

    if (gate?.state === "disabled") {
      state = "已淘汰";
      basis = `闸门停用：${gate.reason ?? "原因未记"}`;
    } else if (genome?.paperStatus === "rejected") {
      state = "已淘汰";
      // 观察期到期释放名额（不是策略被判负）要能看出来。
      const due = genome.paperVerdict?.reason ?? "";
      basis = due.includes("观察期超过")
        ? "纸面观察期到期仍未达判决门槛——释放家族名额，不是策略被判负"
        : "独立纸面验证未过预登记判决门槛";
    } else if (genome?.paperStatus === "qualified") {
      state = "已停";
      basis = "纸面相对超额通过（研究证据）；不代表扣费后绝对盈利，尚未授权进入实盘或跟单";
    } else if (genome && (genome.paperStatus === "running" || genome.paperStatus === "queued" || genome.status === "promoted")) {
      state = genome.paperStatus === "running" && activeLately ? "运行中" : "空转";
      basis = genome.paperStatus === "queued"
        ? "回测通过，等待纸面验证名额"
        : genome.paperStatus === "running"
          ? activeLately
            ? "独立纸面验证中；正式模拟账本近期也有开仓"
            : "独立纸面验证中；正式模拟账本近期无新开仓，纸面成交另列"
          : "回测通过，尚未排入纸面验证";
    } else if (mother && CODE_RETIRED.has(id)) {
      state = "已淘汰";
      basis = "代码 RETIRED_STYLES：不再建仓，只结算历史仓";
    } else if (configStatus === "rejected") {
      state = "已淘汰";
      basis = "challengers.json 判 rejected：样本判决未过";
    } else if (id === "foresight") {
      // 前瞻腿不是 challengers.json 管的，是 forecast 落档管道
      state = activeLately ? "运行中" : "空转";
      basis = activeLately
        ? "前瞻落档管道（forecast.ts），不在 challenger 名单里"
        : "前瞻落档管道，但近期账本无新开仓";
    } else if (mother && CODE_ACTIVE.has(id)) {
      state = activeLately ? "运行中" : "空转";
      basis = activeLately
        ? "代码 ACTIVE_STYLES：现役策略"
        : "代码 ACTIVE_STYLES 标现役，但近期账本无新开仓";
    } else if (configStatus === "running") {
      state = activeLately ? "运行中" : "空转";
      basis = activeLately ? "challengers.json 标 running，且近期有下单" : "challengers.json 标 running，但近期账本无新开仓";
    } else if (configStatus === "promoted") {
      // 2026-12-15：转正 = 自己通过 Welch 验证，继续作为独立策略建仓，不消失、不接管母策略。
      state = activeLately ? "运行中" : "空转";
      basis = activeLately
        ? "已转正的独立策略（challengers.json 标 promoted），近期有下单"
        : "已转正的独立策略（promoted），但近期账本无新开仓";
    } else if (!mother && activeLately) {
      // 未登记的变体（challengers.json 里没有）：**账本在真下单就是运行中**。
      // 不能因为「没配置」就判已停——下单是事实，配置缺失只是记录不全。
      state = "运行中";
      basis = "challengers.json 里没登记这条策略，但账本近期在真下单";
    } else {
      state = "已停";
      basis = "账本有历史记录，但无运行配置且近期无下单";
    }

    out.push({
      id,
      name: genome?.name ?? def?.name ?? (id === "foresight" ? "前瞻验证" : id),
      state,
      basis,
      configStatus,
      n: a.n,
      holding: a.holding,
      lastDay: a.lastDay,
      idleDays,
      activeLately,
    });
  }

  // 排序：运行中 → 空转 → 已停 → 已淘汰；同级按笔数多的在前。
  const rank: Record<StrategyState, number> = { 运行中: 0, 空转: 1, 已停: 2, 已淘汰: 3 };
  return out.sort((x, y) => (rank[x.state] - rank[y.state]) || (y.n - x.n));
}

/** 状态汇总——页面顶部那排计数。 */
export function countByState(rows: StrategyLifecycle[]): Record<StrategyState, number> {
  const out: Record<StrategyState, number> = { 运行中: 0, 空转: 0, 已停: 0, 已淘汰: 0 };
  for (const r of rows) out[r.state]++;
  return out;
}
