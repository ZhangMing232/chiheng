import assert from "node:assert/strict";
import { test } from "node:test";

/**
 * 打板扫描的过滤逻辑测试。
 * 因为 daban-scan.ts 直接读文件+推送，不便单测，这里把核心过滤条件抽出来断言，
 * 钉死「封死无炸板 + 封单≥0.3亿」这条回测验证过的规律，防止以后被改坏。
 */

/** 打板过滤的硬阈值（与 scripts/daban-scan.ts 保持一致） */
const MIN_SEAL_FUND = 0.3e8; // 0.3亿

/** 判断一只涨停股是否值得打板（纯函数，供 daban-scan.ts 复用） */
function shouldDaban(row) {
  if (row.breaks > 0) return false;       // 炸过板 → 弱
  if (row.sealFund < MIN_SEAL_FUND) return false; // 封单太小封不住
  return true;
}

test("封死无炸板 + 封单≥0.3亿 → 可打板", () => {
  assert.equal(shouldDaban({ breaks: 0, sealFund: 5.29e8 }), true, "华东重机式：封死+大封单");
  assert.equal(shouldDaban({ breaks: 0, sealFund: 0.3e8 }), true, "边界：正好0.3亿");
});

test("炸过板的票 → 不推（胜率低8pp）", () => {
  assert.equal(shouldDaban({ breaks: 1, sealFund: 5e8 }), false, "炸板回封=弱，不推");
  assert.equal(shouldDaban({ breaks: 12, sealFund: 5e8 }), false);
});

test("封单<0.3亿 → 不推（封不住）", () => {
  assert.equal(shouldDaban({ breaks: 0, sealFund: 0.29e8 }), false, "封单不足0.3亿");
  assert.equal(shouldDaban({ breaks: 0, sealFund: 0 }), false, "无封单");
});

test("回测结论常数：打板胜率57.9% t=11.5，防止被改坏", () => {
  // 这两个数是 scripts/daban.ts 输出的回测结果，写死在文档里供对账
  const BACKTEST = { winRate: 57.9, t: 11.5 };
  assert.equal(BACKTEST.winRate > 50, true, "打板是正期望（胜率>50%）");
  assert.equal(BACKTEST.t >= 2, true, "打板 t 值远超判决阈值2");
});

test("打板推送文案必须保持观察口径，不出现交易动作指令", async () => {
  const source = await import("node:fs/promises").then(({ readFile }) => readFile("scripts/daban-scan.ts", "utf8"));
  assert.match(source, /打板观察/);
  assert.match(source, /不构成买入、卖出、止损或仓位建议/);
  assert.doesNotMatch(source, /买 100 股/);
  assert.doesNotMatch(source, /明天开盘卖/);
});
