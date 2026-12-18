import test from "node:test";
import assert from "node:assert/strict";
import { auctionPushDayLine, auctionPushTitle, reviewedForExecutionDay } from "./push-day-label.ts";

test("竞价推送同时标明前一日选股日和当日执行日", () => {
  assert.equal(
    auctionPushDayLine("2026-12-16", "2026-12-17", true),
    "选股日 2026-12-16 · 执行日 2026-12-17（竞价已核对）",
  );
});

test("非竞价时段预演明确说明开盘价只是代用", () => {
  assert.match(auctionPushDayLine("2026-12-16", "2026-12-17", false), /预演：开盘价代用/);
});

test("竞价标题区分可跟、观望、缺数据和无计划", () => {
  assert.match(auctionPushTitle("", "2026-12-17", "long", 25, 4), /今日买入计划 · 执行日 2026-12-17/);
  assert.match(auctionPushTitle("", "2026-12-17", "short", 0, 4), /今日观望 · 执行日 2026-12-17/);
  assert.match(auctionPushTitle("", "2026-12-17", "short", 0, 0, 1), /待补数据/);
  assert.match(auctionPushTitle("", "2026-12-17", "short", 0, 0), /今日无买入计划/);
});

test("竞价买单只接受当日审核结果，旧 reviewed 文件不能占用今日去重", () => {
  assert.equal(reviewedForExecutionDay("2026-12-17", "2026-12-17"), true);
  assert.equal(reviewedForExecutionDay("2026-12-16", "2026-12-17"), false);
});
