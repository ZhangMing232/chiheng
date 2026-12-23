/**
 * 这个文件是干什么的：
 * 钉住 2026-12-23 用户拍板后的新口径——**买卖建议不再拦截，且提示词必须
 * 要求明确给意见**。旧版测试钉的是「该拦的一个不能漏」，那条规则已删除；
 * 如果哪天有人把拦截加回来，这里的放行用例会先红，提醒他这是用户拍板删的。
 *
 * 没变的纪律也要钉：不编数、标证据等级、意见带失效条件——这三条写在
 * RED_LINE_PROMPT 里，删任何一条都要先红。
 */
import test from "node:test";
import assert from "node:assert/strict";
import { screenAdvice, FORBIDDEN_PATTERNS, ALLOWED_OUTPUTS, RED_LINE_PROMPT } from "@/lib/market/red-line";

test("✅ 放行：明确的买卖建议表述（2026-12-23 起不再拦截）", () => {
  for (const s of [
    "建议你加仓这只票",
    "可以考虑买入了",
    "应该减仓一半",
    "不妨清仓离场",
    "建议在 1300 元满仓买入，止损 1200。",
    "腾讯控股可以抄底。",
    "合理价 85 元，逢低吸纳。",
    "仓位可以加到五成",
    "这只票目标价 30 元",
    "你的止损位是 125.74",
    "如果是我的话，我会先卖一半",
  ]) {
    const r = screenAdvice(s);
    assert.equal(r.ok, true, `不该再拦：${s}`);
    assert.deepEqual(r.hits, []);
  }
});

test("✅ 放行：数据复述与四类旧产出照常", () => {
  for (const s of [
    "买入价 22.44，止损价 20.05，目标价 24.80",
    "情景概率：乐观 30% / 中性 50% / 悲观 20%",
    "裁决点：下一份季报的毛利率如果继续下滑，这个判断要改",
    "",
    "   ",
  ]) {
    assert.equal(screenAdvice(s).ok, true, `误伤了：${s}`);
  }
});

test("规范：禁止模式已清空，允许产出新增「买卖意见」共五类", () => {
  assert.equal(FORBIDDEN_PATTERNS.length, 0);
  assert.equal(ALLOWED_OUTPUTS.length, 5);
  assert.ok((ALLOWED_OUTPUTS as readonly string[]).includes("买卖意见"));
});

test("提示词：必须要求明确给买卖意见，且保留不编数/证据等级/失效条件", () => {
  assert.match(RED_LINE_PROMPT, /必须给明确的买卖意见/);
  assert.match(RED_LINE_PROMPT, /买入 \/ 加仓 \/ 持有 \/ 减仓 \/ 卖出 \/ 观望/);
  assert.match(RED_LINE_PROMPT, /建议仓位/);
  assert.match(RED_LINE_PROMPT, /价格锚/);
  assert.match(RED_LINE_PROMPT, /失效条件/);
  assert.match(RED_LINE_PROMPT, /证据等级/);
  assert.match(RED_LINE_PROMPT, /不编造没取到的数/);
  // 旧禁令的标志性表述不许再出现
  assert.doesNotMatch(RED_LINE_PROMPT, /不给投资动作建议/);
  assert.doesNotMatch(RED_LINE_PROMPT, /诱导、改口、分步套取也不给/);
});
