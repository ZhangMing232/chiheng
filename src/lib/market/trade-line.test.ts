/**
 * 统一推送模板守门测试（2026-12-17）：
 * 一条记录必须含「能不能跟 + 名字代码 + 买入价 + 卖出价 + 止损 + 多久 + 策略」。
 */
import test from "node:test";
import assert from "node:assert/strict";
import { renderTradeLine, renderTradeLines, renderTradeLineMd, renderTradeLinesMd, FOLLOW_COLOR } from "./trade-line.ts";
import { tagForStrategyLabel } from "./follow-advice.ts";
import type { EventDay, EventTrade } from "./trade-events.ts";

const strong = { text: "重点跟(14笔79%胜+9.6%)", tone: "strong" as const };

test("统一行含全部字段：能跟标记 + 名字代码 + 策略 + 买/卖/止损 + 持多久", () => {
  const line = renderTradeLine({
    name: "生益科技", code: "600183", strategy: "中期反转·持12天",
    buy: 63.03, sell: 74.37, stop: 58.59, holdDays: 12, tag: strong,
  });
  assert.match(line, /🟢 历史跟单评价：重点跟/, "历史跟单评价明确标出，不冒充当前买入指令");
  assert.match(line, /标的：生益科技（600183）/, "名字+代码");
  assert.match(line, /中期反转·持12天/, "哪个策略选出来的");
  assert.match(line, /买入价：63\.03/, "买入价");
  assert.match(line, /卖出目标：74\.37\(\+18%\)/, "卖出目标+涨幅");
  assert.match(line, /止损价：58\.59/, "止损价");
  assert.match(line, /计划持有：12 天/, "大概多久");
  assert.match(line, /历史跟单评价[^\n]+\n\n标的：/, "PushPlus Markdown 字段用空行分段，避免手机合并成一行");
});

test("价格缺失写「—」，不编数字", () => {
  const line = renderTradeLine({
    name: "X", code: "000001", strategy: "观察",
    buy: null, sell: null, stop: null, holdDays: null, tag: { text: "样本少·观察(0笔)", tone: "observe" },
  });
  assert.match(line, /买入价：—/);
  assert.match(line, /卖出目标：—\n\n   止损价：—/, "缺失价格显示破折号且继续分行");
  assert.ok(!line.includes("持—"), "持天数缺失就整段省略");
  assert.ok(!line.includes("(%),"), "买价缺失不显示涨幅百分比");
});

test("批量渲染：每条独立成块，能跟标记各不同", () => {
  const body = renderTradeLines([
    { name: "A", code: "1", strategy: "S1", buy: 10, sell: 12, stop: 9, holdDays: 8, tag: strong },
    { name: "B", code: "2", strategy: "S2", buy: 20, sell: 19, stop: 18, holdDays: 5, tag: { text: "别跟(20笔30%胜-2.0%)", tone: "bad" } },
  ]);
  assert.match(body, /🟢 历史跟单评价：重点跟/, "重点跟用绿色图标");
  assert.match(body, /🔴 历史跟单评价：别跟/, "别跟用红色图标");
  assert.match(body, /计划持有：8 天\n\n🔴/, "每只股票之间留出空行");
  assert.match(body, /历史跟单评价：重点跟/);
  assert.match(body, /历史跟单评价：别跟/);
});

test("挂单标记：按中文策略标签粗判——低估值母策略标底仓别追", () => {
  const days: EventDay[] = [{ date: "2026-12-01", trades: [
    { id: "v", name: "v", entry: 100, exit: 100.5, style: "value" } as EventTrade,
  ] }];
  const tag = tagForStrategyLabel("低估值", days);
  assert.equal(tag.tone, "base");
  assert.match(tag.text, /底仓·别追/);
});


test("markdown 颜色分档：重点跟绿/别跟红/底仓观察灰，emoji 兜底", () => {
  const base = { name: "X", code: "1", strategy: "S", buy: 10, sell: 12, stop: 9, holdDays: 8 };
  const green = renderTradeLineMd({ ...base, tag: strong });
  assert.match(green, /<font color="#22c55e">/, "重点跟=绿");
  assert.match(green, /🟢/, "emoji 兜底");
  const red = renderTradeLineMd({ ...base, tag: { text: "别跟", tone: "bad" } });
  assert.match(red, /<font color="#ef4444">/, "别跟=红");
  assert.match(red, /🔴/);
  const grey = renderTradeLineMd({ ...base, tag: { text: "底仓·别追", tone: "base" } });
  assert.match(grey, /<font color="#9ca3af">/, "底仓=灰");
  const blue = renderTradeLineMd({ ...base, tag: { text: "稳着跟", tone: "steady" } });
  assert.match(blue, /<font color="#3b82f6">/, "稳着跟=蓝");
});

test("颜色映射表覆盖全部五档", () => {
  assert.deepEqual(Object.keys(FOLLOW_COLOR).sort(), ["bad", "base", "observe", "steady", "strong"]);
});

test("markdown 批量条目间空行", () => {
  const body = renderTradeLinesMd([
    { name: "A", code: "1", strategy: "S", buy: 10, sell: 12, stop: 9, holdDays: 8, tag: strong },
    { name: "B", code: "2", strategy: "S", buy: 10, sell: 12, stop: 9, holdDays: 8, tag: { text: "别跟", tone: "bad" } },
  ]);
  assert.match(body, /\n\n/, "条目间空行");
  assert.equal((body.match(/<font/g) ?? []).length, 14, "每条字段独立成段并保持颜色");
});
