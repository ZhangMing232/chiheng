/**
 * 这个文件是干什么的：
 * 每日执行单的纯函数层（2026-11-19）。三关过滤 + 卖出段生成，不碰 node:fs，
 * 方便单测钉死硬约束（权限 / 仓位 / 纪律），脚本 scripts/daily-order.ts 复用它。
 *
 * 为什么抽出来：硬约束一旦写死在「读文件+推送」的脚本里就没法脱离真实数据测。
 * 纯函数注入依赖（boardOf / sizeOf / canSubmit），测试可以喂假账户、假候选。
 */

import type { boardOf, tradableAccounts } from "../../src/lib/market/account-rules.ts";
import type { canSubmit, sizeOf } from "../../src/lib/market/sizing.ts";

export type Position = {
  code: string;
  name: string;
  qty: number;
  avgCost: number;
  toSell: boolean;
  note?: string;
};
export type Account = { totalAsset: number; cash: number; positions: Position[] };
export type Ledger = {
  asOf: string;
  accounts: Record<string, Account>;
  sellRules: Record<string, string>;
};
export type Candidate = {
  name: string;
  code: string;
  price: number;
  chg: number;
  volRatio: number | null;
  themes: string[];
};

/** 依赖注入点：把「会读真实环境」的函数换成入参，测试才喂得动。 */
export type Deps = {
  boardOf: typeof boardOf;
  tradableAccounts: typeof tradableAccounts;
  sizeOf: typeof sizeOf;
  canSubmit: typeof canSubmit;
};

export const MAX_PCT_PER_TRADE = 0.2;
export const MAX_POSITIONS = 5;

/** 卖出段：只读 toSell 标记，默认「开盘全卖」。返回逐行文本。 */
export function buildSellLines(ledger: Ledger): string[] {
  const lines: string[] = [];
  for (const [acct, a] of Object.entries(ledger.accounts)) {
    for (const p of a.positions) {
      if (!p.toSell) continue;
      const rule = ledger.sellRules[p.name] ?? ledger.sellRules.default ?? "开盘全卖";
      lines.push(`${acct} ${p.name} ${p.qty}股 → 全清（${rule}）`);
    }
  }
  return lines;
}

export type BuyResult = {
  /** 通过三关、可执行的买单（逐行文本）。 */
  buys: string[];
  /** 被过滤掉的候选 + 原因。 */
  skipped: string[];
};

/** 买入段：三关过滤（权限 → 仓位 → 纪律），只出可执行单。 */
export function pickBuys(
  candidates: Candidate[],
  buyAccountId: string,
  buyAccount: Account,
  deps: Deps,
): BuyResult {
  const buys: string[] = [];
  const skipped: string[] = [];
  const usedAmount = buyAccount.positions.reduce((s, p) => s + p.qty * p.avgCost, 0);

  for (const c of candidates) {
    // 关 1：权限（给错账户的票 = 作废；试点账户必须能买）
    const accounts = deps.tradableAccounts(c.code);
    if (!accounts.includes(buyAccountId)) {
      skipped.push(`${c.name} ${c.code}（${deps.boardOf(c.code)} 板，仅 ${accounts.join("/")} 可买，跳过）`);
      continue;
    }
    // 关 2：仓位（sizeOf 返回 0 = 额度不够买一手，跳过，不硬凑）
    const qty = deps.sizeOf({
      totalAsset: buyAccount.totalAsset,
      maxPctPerTrade: MAX_PCT_PER_TRADE,
      maxPositions: MAX_POSITIONS,
      usedAmount,
      price: c.price,
    });
    if (qty <= 0) {
      skipped.push(`${c.name} ${c.code}（额度不足一手，跳过）`);
      continue;
    }
    // 关 3：纪律（预检数量/价格合法）
    const sub = deps.canSubmit({ volume: qty, price: c.price, side: "buy", totalAsset: buyAccount.totalAsset });
    if (!sub.ok) {
      skipped.push(`${c.name} ${c.code}（${sub.reason}）`);
      continue;
    }
    const amt = qty * c.price;
    const themes = (c.themes ?? []).slice(0, 2).join("、");
    buys.push(
      `${buyAccountId} ${c.name} ${c.code} 约${qty}股 ≈ ${amt.toFixed(0)}元（今日${c.chg.toFixed(1)}% 量比${c.volRatio ?? "?"}｜${themes}）`,
    );
  }
  return { buys, skipped };
}
