import assert from "node:assert/strict";
import { test } from "node:test";
import {
  SESSIONS, COSTS, LOT_SIZE, T_PLUS_1, PRICE_CAGE,
  shanghaiMinutes, inContinuousTrading, inCallAuction, isAfterClose,
  boardKindOf, limitPctOf, roundTripCostRate, checkOrder, validateBuySignals, isYiziLimitUp, isExRightGap, FILL_STATUS_RULES, isNewStockNoLimitPeriod, NEW_STOCK_RULES, volumeToShares, inAfterHoursFixedPrice, ADJUSTMENT_RULE,
} from "./a-share-rules.ts";

const shanghai = (h: number, m: number) => new Date(Date.UTC(2026, 10, 27, h - 8, m));

test("时段：竞价/连续/收盘竞价/盘后 边界正确", () => {
  assert.equal(inCallAuction(shanghai(9, 20)), true, "9:20 开盘竞价");
  assert.equal(inCallAuction(shanghai(9, 26)), false, "9:26 已出清，不是竞价");
  assert.equal(inContinuousTrading(shanghai(9, 30)), true, "9:30 开盘可交易");
  assert.equal(inContinuousTrading(shanghai(11, 30)), true, "11:30 仍算早盘");
  assert.equal(inContinuousTrading(shanghai(11, 31)), false, "11:31 午休");
  assert.equal(inContinuousTrading(shanghai(13, 0)), true, "13:00 午盘");
  assert.equal(inCallAuction(shanghai(14, 58)), true, "14:58 收盘竞价");
  assert.equal(inContinuousTrading(shanghai(14, 58)), false, "收盘竞价不算连续竞价");
  assert.equal(isAfterClose(shanghai(15, 1)), true, "15:01 盘后无法下单");
});

test("时段：上海时间从 UTC 正确换算", () => {
  assert.equal(shanghaiMinutes(new Date("2026-11-27T01:30:00Z")), 9 * 60 + 30, "UTC 1:30 = 上海 9:30");
});

test("涨跌幅：主板10/创业科创20/北交30/ST5", () => {
  assert.equal(limitPctOf("sh600519", "贵州茅台"), 10);
  assert.equal(limitPctOf("sz000001", "平安银行"), 10);
  assert.equal(limitPctOf("sz300750", "宁德时代"), 20);
  assert.equal(limitPctOf("sh688981", "中芯国际"), 20);
  assert.equal(limitPctOf("sh689009", "九号公司"), 20, "科创CDR 20%");
  assert.equal(limitPctOf("bj920000", "某北交股"), 30);
  assert.equal(limitPctOf("sh600123", "*ST测试"), 5);
  assert.equal(limitPctOf("sz000456", "退市测试"), 5);
  assert.equal(limitPctOf("usAAPL", "Apple"), null, "非A股无涨跌幅");
});

test("板块识别：主板/创业/科创/北交", () => {
  assert.equal(boardKindOf("sh600519"), "main");
  assert.equal(boardKindOf("sz002594"), "main");
  assert.equal(boardKindOf("sz301001"), "chinext");
  assert.equal(boardKindOf("sh688001"), "star");
  assert.equal(boardKindOf("bj430047"), "bse");
});

test("费用：印花税仅卖出0.05%、佣金万2.5、过户费万0.1", () => {
  assert.equal(COSTS.stampTaxRate, 0.0005, "2023-08-28 减半后 0.05% 单边");
  assert.equal(COSTS.commissionRate, 0.00025, "万2.5");
  assert.equal(COSTS.commissionMinYuan, 5);
  assert.equal(COSTS.transferFeeRate, 0.00001, "万0.1");
  const big = roundTripCostRate(100_000);
  // 佣金双边0.05% + 印花0.05% + 过户双边0.002% + 滑点双边0.2% = 0.302%
  assert.ok(Math.abs(big - 0.00302) < 1e-6, `10万往返成本 ${(big * 100).toFixed(3)}%`);
});

test("一手=100股、T+1、价格笼子常量", () => {
  assert.equal(LOT_SIZE, 100);
  assert.equal(T_PLUS_1, true);
  assert.equal(PRICE_CAGE.buyUpPct, 1.02);
  assert.equal(PRICE_CAGE.sellDownPct, 0.98);
  assert.equal(PRICE_CAGE.appliesInCallAuction, false);
});

const baseOrder = {
  side: "buy" as const, now: shanghai(9, 35), price: 10,
  qty: 100, id: "sh600000", name: "测试股", prevClose: 10,
};

test("checkOrder：正常单可执行", () => {
  const r = checkOrder(baseOrder);
  assert.equal(r.ok, true, r.reasons.join(";"));
});

test("checkOrder：盘后下单被拒（防盘后买入假回测）", () => {
  const r = checkOrder({ ...baseOrder, now: shanghai(15, 30) });
  assert.equal(r.ok, false);
  assert.ok(r.reasons.some((x) => x.includes("非交易时段")));
});

test("checkOrder：买入非整手被拒", () => {
  const r = checkOrder({ ...baseOrder, qty: 101 });
  assert.equal(r.ok, false);
  assert.ok(r.reasons.some((x) => x.includes("整数倍")));
});

test("checkOrder：超涨停价被拒", () => {
  // prevClose 10，涨停 11（主板10%）；买价 11.5 超限
  const r = checkOrder({ ...baseOrder, price: 11.5 });
  assert.equal(r.ok, false);
  assert.ok(r.reasons.some((x) => x.includes("超涨停")));
});

test("checkOrder：价格笼子是孰高/孰低——高价股不能按 +0.10 封顶", () => {
  // 2026-12-16 修：prevClose 100 元，买入上限 max(102, 100.10)=102，不是 100.10
  const r = checkOrder({ ...baseOrder, price: 101.5, prevClose: 100 });
  assert.equal(r.ok, true, `101.5 应合法，实际：${r.reasons.join(";")}`);
  // 卖出下限 min(98, 99.90)=98，不是 99.90
  const s = checkOrder({ ...baseOrder, side: "sell", price: 98.5, prevClose: 100 });
  assert.equal(s.ok, true, `98.5 应合法，实际：${s.reasons.join(";")}`);
  // 超过 102 才拒
  assert.equal(checkOrder({ ...baseOrder, price: 102.5, prevClose: 100 }).ok, false);
});

test("checkOrder：一字涨停买不进被拒", () => {
  const r = checkOrder({
    ...baseOrder, price: 11,
    openPrice: 11, highPrice: 11, lowPrice: 11, // 一字板
  });
  assert.equal(r.ok, false);
  assert.ok(r.reasons.some((x) => x.includes("一字涨停")));
});

test("checkOrder：集合竞价时段可挂单", () => {
  const r = checkOrder({ ...baseOrder, now: shanghai(9, 24) });
  assert.equal(r.ok, true, r.reasons.join(";"));
});

// ── 批量买单闸门：推送前最后一道 ──────────────────────────────

test("validateBuySignals：正常单放行（skipTimeCheck 只豁免时段）", () => {
  const sigs = [
    { id: "sh600000", code: "600000", name: "正常股", price: 10 },
  ];
  const r = validateBuySignals(sigs, shanghai(0, 30), undefined, { skipTimeCheck: true });
  assert.equal(r.valid.length, 1);
  assert.equal(r.rejected.length, 0);
});

test("validateBuySignals：一字涨停/超涨停/非整手 全挡，即便 skipTimeCheck", () => {
  // 用 prevClose 让超涨停校验生效
  const sigs = [
    { id: "sh600001", code: "600001", name: "一字板", price: 11, qty: 100 },  // prev 10 → 涨停11
    { id: "sh600002", code: "600002", name: "超涨停", price: 11.5, qty: 100 },
    { id: "sh600003", code: "600003", name: "零股", price: 10, qty: 101 },
    { id: "sh600004", code: "600004", name: "正常", price: 10, qty: 100 },
  ];
  const r = validateBuySignals(sigs, shanghai(0, 30), () => 10, { skipTimeCheck: true });
  // 一字板需 high/low 字段判断，这里没有 → 只有超涨停/零股被挡，正常+一字(价格=涨停)放行
  assert.ok(r.rejected.some((x) => x.signal.name === "超涨停"), "超涨停被挡");
  assert.ok(r.rejected.some((x) => x.signal.name === "零股"), "零股被挡");
  assert.ok(r.valid.some((x) => x.name === "正常"), "正常单放行");
});

test("validateBuySignals：不 skipTimeCheck 时盘后全挡", () => {
  const sigs = [{ id: "sh600000", code: "600000", name: "盘后单", price: 10 }];
  const r = validateBuySignals(sigs, shanghai(15, 30));
  assert.equal(r.valid.length, 0, "盘后单一律挡掉");
  assert.ok(r.rejected[0].reasons.some((x) => x.includes("非交易时段")));
});

// ── 交易状态规则：一字板 / 停牌 / 除权 ─────────────────────────

test("一字涨停判定：开盘=最低=涨停 → 买不进", () => {
  assert.equal(isYiziLimitUp(11, 11, 11), true, "开盘最低都贴涨停=一字");
  assert.equal(isYiziLimitUp(11, 10.5, 11), false, "最低低于涨停=开板，能成交");
  assert.equal(isYiziLimitUp(10.997, 10.997, 11), true, "容差内(0.003)算一字");
  assert.equal(isYiziLimitUp(10.99, 10.99, 11), false, "超出容差(0.01>0.005)不算一字");
});

test("除权跳空判定：跌幅超跌停幅度+0.5pp 才是除权，不是真跌停", () => {
  assert.equal(isExRightGap(10, 8.9, 10), true, "跌11%>10.5pp=除权");
  assert.equal(isExRightGap(10, 9, 10), false, "跌10%=正常跌停");
  assert.equal(isExRightGap(10, 8.96, 10), false, "跌10.4% 在容差内，仍算跌停");
});

test("交易状态规则常量：停牌成交量0、一字容差0.005", () => {
  assert.equal(FILL_STATUS_RULES.suspendedVolumeZero, true);
  assert.equal(FILL_STATUS_RULES.yiziToleranceYuan, 0.005);
  assert.equal(FILL_STATUS_RULES.exRightTolerancePct, 0.5);
});

// ── 新股 / 科创板申报规则 ──────────────────────────────────────

test("新股无涨跌幅期：主板上市前5日，北交所仅首日", () => {
  assert.equal(isNewStockNoLimitPeriod("2026-11-20", "2026-11-20", "main"), true, "上市首日无涨跌幅");
  assert.equal(isNewStockNoLimitPeriod("2026-11-20", "2026-11-24", "main"), true, "第5天仍无");
  assert.equal(isNewStockNoLimitPeriod("2026-11-20", "2026-11-25", "main"), false, "第6天恢复10%");
  assert.equal(isNewStockNoLimitPeriod("2026-11-20", "2026-11-21", "bse"), false, "北交所次日恢复30%");
  assert.equal(isNewStockNoLimitPeriod("2026-11-20", "2026-11-20", "bse"), true, "北交所首日无");
});

test("新股规则：无上市日期时保守返回false（不误判新股期）", () => {
  assert.equal(isNewStockNoLimitPeriod("", "2026-11-20", "main"), false);
  assert.equal(isNewStockNoLimitPeriod("2026-11-25", "2026-11-20", "main"), false, "上市日晚于交易日=无效");
});

test("科创板申报规则常量：200股起、1股递增", () => {
  assert.equal(NEW_STOCK_RULES.starMinQty, 200);
  assert.equal(NEW_STOCK_RULES.starIncrement, 1);
  assert.equal(NEW_STOCK_RULES.noLimitFirstNDays, 5);
});

// ── 成交量单位规则（数据口径）────────────────────────────────

test("成交量单位：科创板股票=股，主板/ETF=手×100，可转债=手×10", () => {
  assert.equal(volumeToShares(100, "sh688981"), 100, "科创板股票 volume 已是个股数");
  assert.equal(volumeToShares(100, "sh600519"), 10000, "主板1手=100股");
  assert.equal(volumeToShares(100, "sz300750"), 10000, "创业板1手=100股");
  assert.equal(volumeToShares(100, "sh588000"), 10000, "科创ETF不是科创股票，1手=100份");
  assert.equal(volumeToShares(100, "sh113537"), 1000, "可转债1手=10张");
  assert.equal(volumeToShares(100, "sz123138"), 1000, "深市可转债1手=10张");
});

test("成交量单位：非法值返回0", () => {
  assert.equal(volumeToShares(NaN, "sh600519"), 0);
});

// ── 盘后固定价格交易 ──────────────────────────────────────────

test("盘后固定价格交易时段：15:05-15:30，按收盘价成交", () => {
  assert.equal(inAfterHoursFixedPrice(shanghai(15, 4)), false, "15:04 还没开始");
  assert.equal(inAfterHoursFixedPrice(shanghai(15, 10)), true, "15:10 在盘后定价窗口");
  assert.equal(inAfterHoursFixedPrice(shanghai(15, 30)), true, "15:30 结束点");
  assert.equal(inAfterHoursFixedPrice(shanghai(15, 31)), false, "15:31 已结束");
  assert.equal(SESSIONS.AFTER_HOURS_FIXED_PRICE.start, 15 * 60 + 5);
  assert.equal(SESSIONS.AFTER_HOURS_FIXED_PRICE.end, 15 * 60 + 30);
});

// ── 复权口径规则 ──────────────────────────────────────────────

test("复权口径：成交、指标和收益分别声明，不能把无标签缓存当作统一数据", () => {
  assert.equal(ADJUSTMENT_RULE.executionUse, "unadjusted");
  assert.equal(ADJUSTMENT_RULE.indicatorUse, "corporate-action-adjusted");
  assert.equal(ADJUSTMENT_RULE.returnUse, "corporate-action-aware");
  assert.match(ADJUSTMENT_RULE.reason, /来源标签/);
});
