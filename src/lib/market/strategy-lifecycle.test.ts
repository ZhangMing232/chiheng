import assert from "node:assert/strict";
import { test } from "node:test";
import { buildLifecycle } from "./strategy-lifecycle.ts";

test("基因组纸面状态在策略登记簿中显示准确，不冒充正式实盘", () => {
  const days = [{
    date: "2026-12-17",
    trades: [{ strategyId: "genome_v2", strategyName: "质量因子 v2", style: undefined, variant: null, exit: null }],
  }];
  const [running] = buildLifecycle(days, [], {}, 5, [{ id: "genome_v2", name: "质量因子 v2", status: "promoted", paperStatus: "running" }]);
  assert.equal(running!.name, "质量因子 v2");
  assert.equal(running!.state, "运行中");
  assert.match(running!.basis, /纸面验证/);

  const [qualified] = buildLifecycle(days, [], {}, 5, [{ id: "genome_v2", name: "质量因子 v2", status: "promoted", paperStatus: "qualified" }]);
  assert.equal(qualified!.state, "已停");
  assert.match(qualified!.basis, /尚未授权进入实盘或跟单/);
});
