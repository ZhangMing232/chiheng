/**
 * backtest-legality.ts 的测试：把「未来函数」和「T+1 违规」钉死。
 *
 * 这组测试的意义：2026-11-18 我写的两个回测都犯了这两个错，导致一个
 * 不存在的 +0.975pp 超额被当成真信号推给用户。规则必须由代码强制，
 * 不能靠写脚本的人记性好。
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { checkLegality, checkBarsOrdered, legalReturn, limitUpSealed, ROUND_TRIP_COST_PCT, type LegalBar } from "./backtest-legality.ts";

const bars: LegalBar[] = [
  { date: "2026-11-14", o: 10, h: 10.5, l: 9.8, c: 10.2 },
  { date: "2026-11-17", o: 10.4, h: 11, l: 10.3, c: 10.9 }, // 信号日
  { date: "2026-11-18", o: 11.2, h: 11.8, l: 11.1, c: 11.5 }, // T+1 买入日
  { date: "2026-11-19", o: 11.9, h: 12.2, l: 11.7, c: 12.0 }, // T+2 最早可卖
  { date: "2026-11-20", o: 12.1, h: 12.3, l: 11.9, c: 12.2 },
];

test("🔴 未来函数：信号日当天买入必须判非法", () => {
  const r = checkLegality("2026-11-17", bars[1], bars[3]); // 信号日买
  assert.equal(r.ok, false);
  assert.ok(r.why?.includes("未来函数"));
});

test("🔴 T+1 违规：当日买当日卖必须判非法", () => {
  const sameDay = { ...bars[2] };
  const r = checkLegality("2026-11-17", bars[2], sameDay);
  assert.equal(r.ok, false);
  assert.ok(r.why?.includes("T+1"));
});

test("合法：T+1 开盘买、T+2 卖", () => {
  const r = checkLegality("2026-11-17", bars[2], bars[3]);
  assert.equal(r.ok, true);
  assert.equal(r.why, null);
});

test("legalReturn：信号日收盘后 → 次日开盘买 → 再次日开盘卖", () => {
  const r = legalReturn("2026-11-17", bars, 1, "open");
  assert.ok("pct" in r && r.pct != null, "应该算出收益");
  if ("pct" in r && r.pct != null) {
    assert.equal(r.buyDate, "2026-11-18", "买入是信号日之后第一个交易日");
    assert.equal(r.sellDate, "2026-11-19", "卖出至少隔一天（T+1）");
    // 11.9 / 11.2 - 1
    assert.ok(Math.abs(r.pct - (11.9 / 11.2 - 1) * 100) < 1e-9);
  }
});

test("legalReturn：holdDays=0 也会被强制提高到 1（不许当日买卖）", () => {
  const r = legalReturn("2026-11-17", bars, 0, "open");
  assert.ok("pct" in r && r.pct != null);
  if ("pct" in r) assert.equal(r.sellDate, "2026-11-19", "holdDays=0 不能变成同日卖");
});

test("legalReturn：信号日之后没有数据 → 返回原因，不编收益", () => {
  const r = legalReturn("2026-11-20", bars, 1, "open");
  assert.ok("pct" in r && r.pct == null);
  if ("why" in r) assert.ok(r.why.length > 0);
});

test("limitUpSealed：一字涨停（开盘=最高=涨停）识别为买不进", () => {
  const oneWord: LegalBar = { date: "2026-11-18", o: 11, h: 11, l: 11, c: 11 };
  assert.equal(limitUpSealed(oneWord, 10), true, "昨收10→涨停11，全天封死");
  const opened: LegalBar = { date: "2026-11-18", o: 11, h: 11, l: 10.5, c: 10.9 };
  assert.equal(limitUpSealed(opened, 10), false, "开板过就能买");
});

test("回合成本常量存在且非零（回测必须扣）", () => {
  assert.ok(ROUND_TRIP_COST_PCT > 0);
});

test("任务书001：费用口径统一 fill-model 权威 0.302%/往返，旧 0.15% 已废除", async () => {
  const { roundTripFee, CAPITAL_PER_TRADE } = await import("./fill-model.ts");
  // 10 万本金的权威往返成本：佣金万2.5双边(≥¥5) + 过户万0.1双边 + 印花万5卖边 + 滑点万10双边
  const expected = roundTripFee(CAPITAL_PER_TRADE) * 100;
  assert.ok(Math.abs(ROUND_TRIP_COST_PCT - expected) < 1e-9, `常量应从 fill-model 派生：${ROUND_TRIP_COST_PCT} vs ${expected}`);
  assert.ok(Math.abs(ROUND_TRIP_COST_PCT - 0.302) < 0.001, `权威口径应约 0.302%，实际 ${ROUND_TRIP_COST_PCT}`);
  assert.ok(ROUND_TRIP_COST_PCT > 0.15, "旧 0.15% 会系统性高估收益，已废除");
});


// ── 任务书 004：P0 规则层修复 ────────────────────────────────────

test("任务书004-修复2：checkLegality 拒绝异常日期格式（防未来数据）", () => {
  const bad = { ...bars[2], date: "not-a-date" };
  const r = checkLegality("2026-11-17", bad, bars[3]);
  assert.equal(r.ok, false);
  assert.match(r.why ?? "", /日期格式异常/);
});

test("任务书004-修复2：checkBarsOrdered 拒绝乱序与重复 K 线", () => {
  assert.equal(checkBarsOrdered(bars).ok, true, "正序 bars 通过");
  const shuffled = [bars[0], bars[2], bars[1], bars[3]]; // 17 在 18 后面
  const r = checkBarsOrdered(shuffled);
  assert.equal(r.ok, false);
  assert.match(r.why ?? "", /乱序/);
  const dup = [bars[0], bars[1], { ...bars[1] }];
  assert.equal(checkBarsOrdered(dup).ok, false, "重复日期也拒绝");
});

test("任务书004-修复2：legalReturn 遇乱序 bars 直接返回原因，不编收益", () => {
  const shuffled = [bars[0], bars[2], bars[1], bars[3]];
  const r = legalReturn("2026-11-17", shuffled, 1, "open");
  assert.ok("pct" in r && r.pct == null);
  assert.match(("why" in r ? r.why : "") ?? "", /乱序/);
});

test("任务书004-修复3：一字板涨停幅度按板块——主板10% / 创业科创20% / 北交30% / ST5%", () => {
  // 主板：昨收10 → 涨停11（10%）
  const main = { date: "2026-12-15", o: 11, h: 11, l: 11, c: 11 };
  assert.equal(limitUpSealed(main, 10, "sh600000", "某主板"), true, "主板 10% 封死");
  // 创业板 20%：昨收10 → 涨停12；11 不是涨停，不应判一字板
  assert.equal(limitUpSealed(main, 10, "sz300001", "某创业"), false, "创业板 20%，11 不是涨停");
  const chinext = { date: "2026-12-15", o: 12, h: 12, l: 12, c: 12 };
  assert.equal(limitUpSealed(chinext, 10, "sz300001", "某创业"), true, "创业板 12 才是涨停");
  // 科创 20%
  assert.equal(limitUpSealed(chinext, 10, "sh688001", "某科创"), true, "科创 20%");
  // 北交 30%：昨收10 → 13
  const bse = { date: "2026-12-15", o: 13, h: 13, l: 13, c: 13 };
  assert.equal(limitUpSealed(bse, 10, "bj430001", "某北交"), true, "北交 30%");
  assert.equal(limitUpSealed(chinext, 10, "bj430001", "某北交"), false, "北交 20% 不是涨停");
  // ST 5%：昨收10 → 10.5
  const st = { date: "2026-12-15", o: 10.5, h: 10.5, l: 10.5, c: 10.5 };
  assert.equal(limitUpSealed(st, 10, "sh600000", "ST某某"), true, "ST 5%");
  // ST 股只涨 2%（10→10.2）不算一字板——低于 5% 涨停价
  const stSmall = { date: "2026-12-15", o: 10.2, h: 10.2, l: 10.2, c: 10.2 };
  assert.equal(limitUpSealed(stSmall, 10, "sh600000", "ST某某"), false, "ST 只涨2%不是涨停");
});

test("任务书004-修复3：不传 id/name 时退回 10%（向后兼容）", () => {
  const main = { date: "2026-12-15", o: 11, h: 11, l: 11, c: 11 };
  assert.equal(limitUpSealed(main, 10), true, "老调用方仍按 10%");
});

test("任务书004-修复4：价格笼子生效——连续竞价超买价上限被拒（孰高/孰低方向已修正）", async () => {
  const { checkOrder } = await import("./a-share-rules.ts");
  // 2026-12-15 周一 10:00 上海 = 02:00 UTC，连续竞价
  const now = new Date("2026-12-15T02:00:00Z");
  const base = { side: "buy" as const, now, qty: 100, id: "sh600000", name: "主板票", prevClose: 10 };
  // 2026-12-16 修：买入上限是 max(10*1.02, 10+0.1)=10.2（孰高），原先 min 算成 10.1
  assert.equal(checkOrder({ ...base, price: 10.1 }).ok, true, "10.1 在上限内通过");
  assert.equal(checkOrder({ ...base, price: 10.2 }).ok, true, "正好上限 10.2 通过");
  assert.equal(checkOrder({ ...base, price: 10.15 }).ok, true, "10.15 原先被 min 误拒，现在应通过");
  const capped = checkOrder({ ...base, price: 10.21 });
  assert.equal(capped.ok, false, "超上限 10.2 被拒");
  assert.match(capped.reasons.join(" "), /价格笼子/);
  // 卖出下限 min(10*0.98, 10-0.1)=9.8（孰低），原先 max 算成 9.9
  assert.equal(checkOrder({ ...base, side: "sell", price: 9.85 }).ok, true, "9.85 在下限内通过");
  const sold = checkOrder({ ...base, side: "sell", price: 9 });
  assert.equal(sold.ok, false);
  assert.match(sold.reasons.join(" "), /价格笼子/);
});

test("任务书004-修复4：价格笼子不适用于收盘集合竞价", async () => {
  const { checkOrder } = await import("./a-share-rules.ts");
  // 14:58 上海 = 06:58 UTC，收盘集合竞价
  const now = new Date("2026-12-15T06:58:00Z");
  const r = checkOrder({ side: "buy", now, price: 10.5, qty: 100, id: "sh600000", name: "主板票", prevClose: 10 });
  assert.equal(r.ok, true, "收盘竞价阶段不套价格笼子（但 10.5 没超涨停 11）");
});
