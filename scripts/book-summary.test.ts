/**
 * 账本当日摘要的口径测试——推送和页面共用这一份，不许两处各写一套。
 */
import test from "node:test";
import assert from "node:assert/strict";
import { renderBookLines, type BookSummary } from "../scripts/lib/book-summary.ts";
import { legOf } from "../scripts/lib/signal-legs.ts";

test("renderBookLines：空摘要返回空数组（推送据此决定推不推账本段）", () => {
  const empty: BookSummary = {
    date: "",
    opened: [],
    holdingCount: 0,
    byChannel: { 现役: 0, 挑战者: 0, 深扫: 0, 前瞻: 0 },
  };
  assert.deepEqual(renderBookLines(empty), []);

  const noTrades: BookSummary = { ...empty, date: "2026-12-11" };
  assert.deepEqual(renderBookLines(noTrades), [], "有日期但没成交也不该出账本段");
});

test("renderBookLines：按通道分组列，变体带括号，末行给持仓总数", () => {
  const s: BookSummary = {
    date: "2026-12-11",
    opened: [
      { code: "601658", name: "邮储银", entry: 5.62, style: "value", styleName: "低估值", variant: "", channel: "现役" },
      { code: "688167", name: "炬光科技", entry: 119.23, style: "rebound", styleName: "中期反转", variant: "rebound-hold12", channel: "挑战者" },
      { code: "000776", name: "广发证券", entry: 19.14, style: "value", styleName: "低估值", variant: "value-stop10", channel: "深扫" },
      { code: "002786", name: "银宝山新", entry: 8.5, style: "relay", styleName: "题材补涨", variant: "foresight", channel: "前瞻" },
    ],
    holdingCount: 54,
    byChannel: { 现役: 1, 挑战者: 1, 深扫: 1, 前瞻: 1 },
  };
  const lines = renderBookLines(s);
  const text = lines.join("\n");

  assert.ok(text.includes("【账本实际下单 · 2026-12-11】4 笔"), "标题要带日期和笔数");
  assert.ok(text.includes("现役 1 笔：邮储银"), "现役通道要列出来");
  assert.ok(text.includes("炬光科技(rebound-hold12)"), "变体要带括号标出来");
  assert.ok(text.includes("当前持仓 54 笔"), "末行要给持仓总数");
  // 通道顺序固定：现役 → 挑战者 → 深扫 → 前瞻，不许按笔数乱排
  const order = ["现役", "挑战者", "深扫", "前瞻"].map((c) => text.indexOf(`${c} `));
  assert.ok(order.every((v, i) => i === 0 || v > order[i - 1]), "通道顺序应为 现役→挑战者→深扫→前瞻");
});

test("renderBookLines：某通道 0 笔时不占行", () => {
  const s: BookSummary = {
    date: "2026-12-11",
    opened: [
      { code: "1", name: "只有现役", entry: 10, style: "value", styleName: "低估值", variant: "", channel: "现役" },
    ],
    holdingCount: 1,
    byChannel: { 现役: 1, 挑战者: 0, 深扫: 0, 前瞻: 0 },
  };
  const text = renderBookLines(s).join("\n");
  assert.ok(!text.includes("挑战者"), "没有挑战者成交就不该出现挑战者行");
  assert.ok(!text.includes("深扫"));
  assert.ok(!text.includes("前瞻"));
});

test("推送只推 long 腿：legOf 把旧格式的「热点…」判成 short，不能漏进买入单", () => {
  // 新格式带 leg
  assert.equal(legOf({ leg: "long", strategy: "低估值" }), "long");
  assert.equal(legOf({ leg: "short", strategy: "热点·题材补涨" }), "short");
  // 旧格式没有 leg 字段：按策略名回退，「热点」开头 = 短线
  assert.equal(legOf({ strategy: "热点·题材补涨" }), "short", "旧格式短线票必须被回退判成 short");
  assert.equal(legOf({ strategy: "低估值" }), "long");
  // 关键：没有 leg 也没有策略名时默认 long（与 legOf 既有口径一致）
  assert.equal(legOf({}), "long");
});
