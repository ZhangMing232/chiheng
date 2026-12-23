/** 钉住投递账本的分支判定：真发送、配置缺失、接口失败、调度闸门不能混。 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { pushAttemptDecision, pushGateDecision } from "@/lib/market/push-delivery-decision";

test("只有发送函数返回 true 才算送达", () => {
  assert.deepEqual(pushAttemptDecision({ sent: true, hasToken: true, category: "开市自检" }), {
    result: "sent",
    reason: "开市自检",
  });
});

test("未配置 token 是跳过，不是发送失败", () => {
  assert.deepEqual(pushAttemptDecision({ sent: false, hasToken: false, category: "盘面温度计" }), {
    result: "skipped",
    reason: "盘面温度计：未配置 token，跳过",
  });
  assert.deepEqual(pushAttemptDecision({ sent: false, hasToken: true, category: "盘面温度计" }), {
    result: "failed",
    reason: "盘面温度计推送失败",
  });
});

test("去重 / 休市 / 无内容记跳过，数据读不到记未知", () => {
  assert.equal(pushGateDecision({ category: "打板扫描", duplicate: true })?.result, "skipped");
  assert.equal(pushGateDecision({ category: "开市自检", marketClosed: true })?.result, "skipped");
  assert.equal(pushGateDecision({ category: "无新仓说明", noContent: true })?.result, "skipped");
  assert.equal(pushGateDecision({ category: "无新仓说明", dataUnreadable: true })?.result, "unknown");
  assert.match(pushGateDecision({ category: "无新仓说明", dataUnreadable: true })!.reason, /数据读不到/);
  assert.equal(pushGateDecision({ category: "无新仓说明" }), null);
});

test("闸门优先级固定：去重先于休市先于无内容", () => {
  const d = pushGateDecision({ category: "扫描", duplicate: true, marketClosed: true, noContent: true });
  assert.equal(d?.result, "skipped");
  assert.match(d!.reason, /去重/);
});
