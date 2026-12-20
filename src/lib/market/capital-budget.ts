/**
 * 资金预算层（任务书 009，2026-12-16）。
 *
 * 为什么要有它：系统只有「每套策略每日 10 只」的名额，没有任何总资金/总仓位约束。
 * 未结持仓日增 ~20，绝望底仓持 120 日峰值可到千级——账本自称「我的组合」、
 * 推送让用户照单执行，但没有真实账户能跟这种无限开仓的组合。纸面样本工厂可以
 * 无限开仓，跟单口径不可以。本模块提供预算闸，让两者用一个开关分开。
 *
 * 核心纪律：
 *   - **缺文件 = 不限预算**（样本工厂模式，行为同今天）——向后兼容，默认不启用。
 *   - 只管进、不管出：已持仓的卖出/结算完全不读这里。
 *   - 配置是单一出处 data/capital-budget.json，代码不写死数字。
 *   - 纯函数判断 + 一个零 IO 的读文件包装；读不到/格式坏 = 不限额（fail-open 到样本工厂，
 *     不因为一个可选配置文件坏掉就停掉整个记账）。
 */

import { readFile } from "node:fs/promises";
import { join } from "node:path";

export type CapitalBudget = {
  totalCapital: number;
  perTrade: number;
  maxOpenPositions: number;
  /**
   * 可选：跟单口径起始日（YYYY-MM-DD）。
   * 只统计这一天及之后建仓的未结持仓——样本工厂时代的历史纸面持仓（动辄几十笔）
   * 与真实跟单账户是两本账，不设起始日的话一启用预算就立刻「满仓」。
   * 缺省 = 全部未结持仓都计入（向后兼容任务书 009 的行为）。
   */
  startedAt?: string;
  /**
   * 可选：当日方案「新增可执行订单」的合计最大亏损上限（元）。
   * 只管本方案新开的单，不倒推已持仓的浮动风险；超限时后续信号被拦截。
   * 缺省 = 不启用这道闸，行为与旧版一致。
   */
  maxTotalRisk?: number;
};

/** 预算状态（给推送/无新仓说明展示，也给预算闸判断）。 */
export type BudgetStatus = {
  enabled: boolean;
  openPositions: number;
  maxOpenPositions: number | null;
  usedCapital: number;
  totalCapital: number | null;
  /** 预算是否满（不能再开新仓）。未启用时恒 false。 */
  full: boolean;
  /** 为什么满（给留痕 reason 用）。未启用/未满为 null。 */
  blockReason: string | null;
};

/** 严格校验 YYYY-MM-DD 是否真实存在，避免字符串日期排序把仓位全部截掉。 */
export function isCalendarDate(value: unknown): value is string {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const parsed = new Date(`${value}T00:00:00Z`);
  return Number.isFinite(parsed.getTime()) && parsed.toISOString().slice(0, 10) === value;
}

/** 从磁盘读预算配置。缺文件 / 读不到 / 格式不合法 → null（= 不限预算）。 */
export async function readCapitalBudget(dataDir?: string): Promise<CapitalBudget | null> {
  const p = join(dataDir ?? process.env.CHIHENG_DATA_DIR ?? join(process.cwd(), "data"), "capital-budget.json");
  try {
    const raw = JSON.parse(await readFile(p, "utf8")) as Partial<CapitalBudget>;
    const total = Number(raw.totalCapital);
    const per = Number(raw.perTrade);
    const max = Number(raw.maxOpenPositions);
    // 三项都必须是有限正数才启用；缺一项就当没配（不许拿 0/NaN 当「预算为 0」把开仓全停了）。
    if (!Number.isFinite(total) || total <= 0) return null;
    if (!Number.isFinite(per) || per <= 0) return null;
    if (!Number.isFinite(max) || max < 1) return null;
    const startedAt = isCalendarDate(raw.startedAt) ? raw.startedAt : undefined;
    const riskRaw = raw.maxTotalRisk === undefined ? undefined : Number(raw.maxTotalRisk);
    const maxTotalRisk = riskRaw != null && Number.isFinite(riskRaw) && riskRaw > 0 ? riskRaw : undefined;
    return {
      totalCapital: total,
      perTrade: per,
      maxOpenPositions: Math.floor(max),
      ...(startedAt ? { startedAt } : {}),
      ...(maxTotalRisk != null ? { maxTotalRisk } : {}),
    };
  } catch {
    return null; // ENOENT 或坏文件 = 样本工厂模式
  }
}

/**
 * 预算判断（纯函数）：给定预算配置和当前未结持仓数，算状态。
 * 两条满仓条件（任一成立即 full）：
 *   1. 未结持仓数 ≥ maxOpenPositions
 *   2. 未结持仓数 × perTrade ≥ totalCapital
 */
export function budgetStatusOf(budget: CapitalBudget | null, openPositions: number): BudgetStatus {
  if (!budget) {
    return {
      enabled: false,
      openPositions,
      maxOpenPositions: null,
      usedCapital: 0,
      totalCapital: null,
      full: false,
      blockReason: null,
    };
  }
  const used = openPositions * budget.perTrade;
  const maxHit = openPositions >= budget.maxOpenPositions;
  const capHit = used >= budget.totalCapital;
  const full = maxHit || capHit;
  let blockReason: string | null = null;
  if (full) {
    if (maxHit && capHit) {
      blockReason = `预算满：持仓 ${openPositions}/${budget.maxOpenPositions} 只且已用 ¥${used}/¥${budget.totalCapital}`;
    } else if (maxHit) {
      blockReason = `预算满：持仓 ${openPositions}/${budget.maxOpenPositions} 只（仓位上限）`;
    } else {
      blockReason = `预算满：已用 ¥${used}/¥${budget.totalCapital}（资金上限）`;
    }
  }
  return {
    enabled: true,
    openPositions,
    maxOpenPositions: budget.maxOpenPositions,
    usedCapital: used,
    totalCapital: budget.totalCapital,
    full,
    blockReason,
  };
}

/** 推送末尾的预算状态行。未启用时返回 null（不打扰样本工厂模式）。 */
export function formatBudgetLine(s: BudgetStatus): string | null {
  if (!s.enabled) return null;
  const max = s.maxOpenPositions ?? 0;
  const total = s.totalCapital ?? 0;
  const tag = s.full ? " · 预算已满，只出不进" : "";
  return `预算 ${s.openPositions}/${max} 仓 · 已用 ¥${s.usedCapital}/¥${total}${tag}`;
}

/** 无新仓说明里单列的一行：预算满时明确说「今日有票不买」，不许静默。 */
export function formatBudgetNotice(s: BudgetStatus): string | null {
  if (!s.enabled || !s.full) return null;
  return `【预算闸】预算满 ${s.openPositions}/${s.maxOpenPositions} 仓 · 已用 ¥${s.usedCapital}/¥${s.totalCapital}，今日有票不买（只出不进，持仓的卖出/结算照常）。`;
}
