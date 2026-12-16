/**
 * 无新仓说明推送的守门测试（2026-12-16 修的 2 个 bug）：
 *   1) stamp 必须按 tradingDate 去重（旧 sent:true 不许挡住第二天）
 *   2) 今天已有新仓 → 不推「无新仓」说明
 */
import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";

const src = readFileSync("scripts/push-no-open.ts", "utf8");

test("stamp 按 tradingDate 去重，不按裸 sent 挡跨天", () => {
  assert.match(src, /stamp\.sent && stamp\.tradingDate === day/, "只有同一天 sent 才跳过");
});

test("stamp 写入带 tradingDate", () => {
  assert.match(src, /sent: true, tradingDate: day/, "成功 stamp 带日期");
  assert.match(src, /sent: false, tradingDate: day/, "失败 stamp 也带日期");
});

test("今天已有新仓 → 不推无新仓说明", () => {
  assert.match(src, /todayOpened > 0/, "要有新仓闸");
  assert.match(src, /已有 \$\{todayOpened\} 笔新仓，不推无新仓说明/, "调用方靠闸跳过推送");
});


test("预算满时无新仓说明单列预算闸（任务书 009）", () => {
  const src = readFileSync("scripts/push-no-open.ts", "utf8");
  assert.match(src, /formatBudgetNotice/, "push-no-open 必须接预算提示");
  assert.match(src, /budgetLine/, "预算提示要传进 formatNoOpenNotice");
});
