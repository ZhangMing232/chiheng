/**
 * 任务书 006 追加：推送里的「策略计划单」口径测试。
 * 钉死：挂单用策略计划价（buyPrice），竞价审核价单独标「竞价审核价」，不许混叫挂。
 */
import test from "node:test";
import assert from "node:assert/strict";
import { formatPlanLine, PLAN_NOTE, EXPECTATION_NOTE } from "./plan-format.ts";

test("计划单用策略计划价：挂=buyPrice，止损/目标/持有期齐全", () => {
  const line = formatPlanLine({
    name: "志特新材", code: "300986", strategy: "绝望底仓",
    buyPrice: 9.43, stop: 8.49, target: 11.79, holdDays: 120,
    auctionPrice: 9.28, auctionGap: -1.59,
  });
  assert.match(line, /策略计划单 挂 9\.43/, "挂用的是策略计划价 9.43");
  assert.match(line, /止损 8\.49/);
  assert.match(line, /目标 11\.79/);
  assert.match(line, /持 120 天/);
  assert.match(line, /竞价审核价 9\.28/, "竞价价明确标注为审核参考，不叫挂");
  assert.ok(!/挂 9\.28/.test(line), "竞价价不许当挂");
});

test("计划价缺失不拿竞价价顶替", () => {
  const line = formatPlanLine({ name: "X", code: "1", auctionPrice: 10 });
  assert.match(line, /挂 —/, "计划价缺失写 —");
  assert.ok(!/挂 10/.test(line), "禁止拿竞价价冒计划价");
});

test("口径说明与预期管理句存在且明确", () => {
  assert.match(PLAN_NOTE, /策略计划价/);
  assert.match(PLAN_NOTE, /竞价审核价仅作审核参考/);
  assert.match(EXPECTATION_NOTE, /触到才成交/);
  assert.match(EXPECTATION_NOTE, /赤轨开仓/);
});
