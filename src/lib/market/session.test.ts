/**
 * 这个文件是干什么的：
 * 钉住「今天这根日线定型了吗」这条判断（dayBarReady）。
 *
 * 为什么值得单测：它是结算闸的开关。判早了会拿盘中现价冒充收盘价
 * （2026-10-28 查账实测 10 笔偏了 1.05%~10.02%），判晚了会白白拖一天。
 * 而且它必须按**上海时间**算，不能用本机时区——这台机器可能不在东八区。
 *
 * 你需要知道的：
 * - A 股 15:00 收盘集合竞价结束才产生收盘价，所以 15:00 之后用当天收盘价结账
 *   是合规的；这里多留 5 分钟是因为行情接口把今天这根写进日线有延迟。
 * - 休市日恒 true：今天本来就没有这根 K 线。
 */

import assert from "node:assert/strict";
import { test } from "node:test";
import { DAY_BAR_READY_MINUTES, dayBarReady, isTradingDay, previousTradingDay, sessionPhase, shanghaiDate, shanghaiHour } from "@/lib/market/session";

/** 用带 +08:00 的字面量造时刻，不受本机时区影响。 */
const at = (iso: string): number => Date.parse(`${iso}+08:00`);

test("交易日 15:00 之前：今天这根日线还没定型", () => {
  assert.equal(dayBarReady(at("2026-03-10T09:30:00")), false);
  assert.equal(dayBarReady(at("2026-03-10T14:59:00")), false);
  // 刚过收盘那几分钟也不能信——接口还没把收盘价写进去
  assert.equal(dayBarReady(at("2026-03-10T15:00:00")), false);
  assert.equal(dayBarReady(at("2026-03-10T15:04:00")), false);
});

test("交易日收盘 + 缓冲之后：定型了，可以按当天收盘价结算", () => {
  assert.equal(dayBarReady(at("2026-03-10T15:05:00")), true);
  assert.equal(dayBarReady(at("2026-03-10T20:00:00")), true);
});

test("休市日恒 true：今天没有这根 K 线，谈不上定型", () => {
  // 2026-03-14 是周六
  assert.equal(isTradingDay("2026-03-14"), false);
  assert.equal(dayBarReady(at("2026-03-14T10:00:00")), true);
});

test("缓冲就是 5 分钟，写死在这里方便改的时候看见影响面", () => {
  assert.equal(DAY_BAR_READY_MINUTES, 15 * 60 + 5);
});

test("previousTradingDay：跨周末、节假日和年份边界回到真实前一交易日", () => {
  assert.equal(previousTradingDay("2026-11-16"), "2026-11-13");
  assert.equal(previousTradingDay("2026-02-24"), "2026-02-13", "春节休市后回到节前最后一个交易日");
  assert.equal(previousTradingDay("2027-01-04"), "2026-12-31", "跨年时不能从当年 1 月 1 日开始截断日历");
});

test("previousTradingDay：拒绝无效日期，并允许调用方收紧回看范围", () => {
  assert.equal(previousTradingDay("2026-02-30"), null);
  assert.equal(previousTradingDay("bad-date"), null);
  assert.equal(previousTradingDay("2026-11-16", 1), null, "范围内只有周末时不猜测交易日");
});


// 2026-11-16 补：跨日 00:00-08:00 的「今天」必须是上海日，不是 UTC 日。
test("shanghaiDate：UTC 前一天但上海已是今天的时刻，返回上海日", () => {
  // UTC 2026-11-15T16:00:00Z = 上海 2026-11-16 00:00
  assert.equal(new Date("2026-11-15T16:00:00Z").toISOString().slice(0, 10), "2026-11-15", "UTC 日是昨天");
  assert.equal(shanghaiDate(Date.parse("2026-11-15T16:00:00Z")), "2026-11-16", "上海日已是今天");
});

test("shanghaiHour：上海 00-07 点时 UTC 还是前一天，小时按上海算", () => {
  assert.equal(shanghaiHour(Date.parse("2026-11-15T16:30:00Z")), 0, "上海 00:30");
  assert.equal(shanghaiHour(Date.parse("2026-11-15T23:30:00Z")), 7, "上海 07:30");
  assert.equal(shanghaiHour(Date.parse("2026-11-16T01:30:00Z")), 9, "上海 09:30");
});

// 2026-12-16 修：matching / tailHalf 原先只写下限没有 < 15:00，收盘后到午夜恒为 true。
test("sessionPhase：15:00 收盘后 matching/tailHalf 必须为 false，不能再当盘中", () => {
  // 2026-12-16 是周三（交易日）
  const at1530 = sessionPhase(at("2026-12-16T15:30:00"));
  assert.equal(at1530.sealed, true);
  assert.equal(at1530.matching, false, "15:30 已收盘，不是连续竞价时段");
  assert.equal(at1530.tailHalf, false, "15:30 已收盘，不是 14:30–15:00 尾盘窗口");
  const at2000 = sessionPhase(at("2026-12-16T20:00:00"));
  assert.equal(at2000.matching, false, "20:00 不能当盘中（否则记账进程每分钟全量拉行情）");
  assert.equal(at2000.tailHalf, false, "20:00 不能当尾盘");
  const at2359 = sessionPhase(at("2026-12-16T23:59:00"));
  assert.equal(at2359.matching, false);
  assert.equal(at2359.tailHalf, false);
});

test("sessionPhase：尾盘窗口边界仍是 14:30 起、15:00 止", () => {
  const at1429 = sessionPhase(at("2026-12-16T14:29:00"));
  assert.equal(at1429.matching, true);
  assert.equal(at1429.tailHalf, false, "14:29 还没到尾盘窗口");
  const at1430 = sessionPhase(at("2026-12-16T14:30:00"));
  assert.equal(at1430.tailHalf, true, "14:30 尾盘窗口开始");
  assert.equal(at1430.matching, true);
  const at1459 = sessionPhase(at("2026-12-16T14:59:00"));
  assert.equal(at1459.tailHalf, true, "14:59 仍在尾盘窗口");
  assert.equal(at1459.matching, true);
  const at1500 = sessionPhase(at("2026-12-16T15:00:00"));
  assert.equal(at1500.tailHalf, false, "15:00 整已收盘");
  assert.equal(at1500.matching, false);
  assert.equal(at1500.sealed, true);
});
