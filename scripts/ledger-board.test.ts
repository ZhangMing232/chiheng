/**
 * 全量台账的口径测试：四条建仓管道分类、已卖/持仓划分、筛选、分组。
 * 钉住 lib/market/ledger.ts 的纯逻辑——页面改版不许悄悄改口径。
 */
import test from "node:test";
import assert from "node:assert/strict";
import {
  channelOf,
  comboIdOf,
  buildCombos,
  buildLedgerRows,
  filterLedgerRows,
  groupLedgerRows,
  styleLabel,
  CHANNEL_ORDER,
} from "../src/lib/market/ledger.ts";
import type { PaperDay } from "../src/lib/paper.ts";

function day(date: string, trades: PaperDay["trades"]): PaperDay {
  return { date, savedAt: 0, signalTime: "09:26", indexEntry: null, indexExit: null, trades };
}

test("channelOf：四条建仓管道互斥且可判", () => {
  assert.equal(channelOf({ variant: null, deepScan: null }), "现役");
  assert.equal(channelOf({ variant: undefined, deepScan: undefined }), "现役");
  assert.equal(channelOf({ variant: "value-stop10", deepScan: null }), "挑战者");
  assert.equal(channelOf({ variant: "value-stop10", deepScan: true }), "深扫");
  assert.equal(channelOf({ variant: "foresight", deepScan: null }), "前瞻");
  // 前瞻优先于深扫：两个标记都在时仍判前瞻（前瞻腿不深扫，但优先级不能反）
  assert.equal(channelOf({ variant: "foresight", deepScan: true }), "前瞻");
  assert.equal(CHANNEL_ORDER.length, 4);
});

test("buildLedgerRows：已卖/持仓按 exit 划分，现价只给持仓算", () => {
  const days = [
    day("2026-12-10", [
      { id: "sh600000", code: "600000", name: "已卖的票", entry: 10, exit: 11, exitDate: "2026-12-11", style: "value" },
      { id: "sh600001", code: "600001", name: "持仓的票", entry: 20, exit: null, exitDate: null, style: "rebound", variant: "rebound-hold12" },
    ]),
  ];
  const rows = buildLedgerRows(days, new Map([["sh600001", 22]]));
  assert.equal(rows.length, 2);

  const sold = rows.find((r) => r.id === "sh600000")!;
  const held = rows.find((r) => r.id === "sh600001")!;

  assert.equal(sold.holding, false);
  assert.equal(sold.channel, "现役");
  // 口径（rowReturn）：已卖走 netReturn 扣佣金印花税——10→11 毛 10%，扣费后约 9.7%。
  assert.ok(sold.ret! > 0.09 && sold.ret! < 0.1, `已卖扣费后应在 9%~10%，实际 ${sold.ret}`);

  assert.equal(held.holding, true);
  assert.equal(held.channel, "挑战者");
  assert.equal(held.price, 22);
  // 持仓走 livePrice/entry-1 毛浮动，不扣费（还没真卖，扣费没意义）。
  assert.ok(Math.abs(held.ret! - 0.1) < 1e-9, `持仓浮动是毛收益 10%，实际 ${held.ret}`);
});

test("buildLedgerRows：没现价的持仓行收益率是 null，不许编 0", () => {
  const days = [day("2026-12-10", [{ id: "sh600001", code: "600001", name: "没报价", entry: 20, exit: null, exitDate: null, style: "value" }])];
  const rows = buildLedgerRows(days, new Map());
  assert.equal(rows[0].ret, null);
  assert.equal(rows[0].price, null);
});

test("buildLedgerRows：每行 key 唯一（同票同日多次进出不撞行）", () => {
  const rows = buildLedgerRows(
    [
      day("2026-12-01", [{ id: "sh600000", code: "600000", name: "同一只", entry: 10, exit: 11, exitDate: null, style: "value" }]),
      day("2026-12-02", [{ id: "sh600000", code: "600000", name: "同一只", entry: 10, exit: null, exitDate: null, style: "value" }]),
      day("2026-12-01", [{ id: "sh600000", code: "600000", name: "同一只", entry: 10, exit: 12, exitDate: null, style: "value" }]),
    ],
    new Map(),
  );
  assert.equal(new Set(rows.map((r) => r.key)).size, rows.length, `key 撞了：${rows.map((r) => r.key).join(" / ")}`);
});

test("buildLedgerRows：卖出原因从 extra 补进来", () => {
  const days = [day("2026-12-10", [{ id: "sh600000", code: "600000", name: "止损走的", entry: 10, exit: 9, exitDate: "2026-12-11", style: "value" }])];
  const rows = buildLedgerRows(days, new Map(), { "2026-12-10|sh600000": { exitReason: "stop", exitKind: "intraday" } });
  assert.equal(rows[0].exitReason, "stop");
  assert.equal(rows[0].exitKind, "intraday");
});

test("filterLedgerRows：默认只看持仓，状态/通道/策略/月份/原因都能筛", () => {
  const days = [
    day("2026-11-20", [{ id: "sh1", code: "1", name: "老票", entry: 10, exit: 11, exitDate: "2026-11-25", style: "value" }]),
    day("2026-12-10", [
      { id: "sh2", code: "2", name: "持仓票", entry: 10, exit: null, exitDate: null, style: "value" },
      { id: "sh3", code: "3", name: "挑战者持仓", entry: 10, exit: null, exitDate: null, style: "rebound", variant: "rebound-hold12" },
    ]),
  ];
  const all = buildLedgerRows(days, new Map(), { "2026-11-20|sh1": { exitReason: "target" } });

  assert.equal(filterLedgerRows(all, { position: "holding" }).length, 2, "默认持仓应命中 2 笔");
  assert.equal(filterLedgerRows(all, { position: "sold" }).length, 1);
  assert.equal(filterLedgerRows(all, { position: "all" }).length, 3);

  assert.equal(filterLedgerRows(all, { position: "all", channel: "挑战者" }).length, 1);
  assert.equal(filterLedgerRows(all, { position: "all", style: "value" }).length, 2);
  assert.equal(filterLedgerRows(all, { position: "all", month: "2026-12" }).length, 2);
  assert.equal(filterLedgerRows(all, { position: "all", reason: "target" }).length, 1);
  // 组合筛选：通道 + 状态
  assert.equal(filterLedgerRows(all, { position: "holding", channel: "挑战者" }).length, 1);
});

test("groupLedgerRows：按日期倒序，按通道/策略按笔数多的在前", () => {
  const days = [
    day("2026-12-01", [{ id: "sh1", code: "1", name: "a", entry: 10, exit: null, exitDate: null, style: "value" }]),
    day("2026-12-10", [
      { id: "sh2", code: "2", name: "b", entry: 10, exit: null, exitDate: null, style: "value" },
      { id: "sh3", code: "3", name: "c", entry: 10, exit: null, exitDate: null, style: "rebound", variant: "rebound-hold12" },
    ]),
  ];
  const all = buildLedgerRows(days, new Map());

  const byDate = groupLedgerRows(all, "date");
  assert.deepEqual(byDate.map(([k]) => k), ["2026-12-10", "2026-12-01"], "日期要新的在前");

  const byChannel = groupLedgerRows(all, "channel");
  assert.equal(byChannel[0][0], "现役", "笔数多的通道排前面");
  assert.equal(byChannel[0][1].length, 2);

  const byStyle = groupLedgerRows(all, "style");
  assert.equal(byStyle[0][0], styleLabel("value"));
});

test("styleLabel：未登记的策略 id 原样返回，不吞掉", () => {
  assert.equal(styleLabel("value"), "低估值");
  assert.equal(styleLabel("rebound"), "中期反转");
  assert.equal(styleLabel("没见过的"), "没见过的");
});

test("comboIdOf：冠军/挑战者/深扫/前瞻四类组合 id 稳定可判", () => {
  assert.equal(comboIdOf({ variant: null, deepScan: null, style: "value" }), "champion:value");
  assert.equal(comboIdOf({ variant: "value-stop10", deepScan: null, style: "value" }), "value-stop10");
  assert.equal(comboIdOf({ variant: "value-stop10", deepScan: true, style: "value" }), "value-stop10");
  assert.equal(comboIdOf({ variant: "foresight", deepScan: null, style: "relay" }), "foresight");
});

test("buildCombos：挑战者拿 challengers.json 的中文名和参数，冠军合成一条", () => {
  const days = [
    day("2026-12-10", [
      { id: "sh1", code: "1", name: "冠军票", entry: 10, exit: null, exitDate: null, style: "value" },
      { id: "sh2", code: "2", name: "变体票", entry: 10, exit: null, exitDate: null, style: "value", variant: "value-stop10" },
      { id: "sh3", code: "3", name: "前瞻票", entry: 10, exit: null, exitDate: null, style: "relay", variant: "foresight" },
    ]),
  ];
  const rows = buildLedgerRows(days, new Map());
  const combos = buildCombos(rows, [
    { id: "value-stop10", style: "value", name: "低估值·止损放宽", status: "running", stopPct: 10, holdDays: 8 },
  ]);

  const byId = new Map(combos.map((c) => [c.id, c]));
  assert.equal(byId.size, 3, "三个组合各一条，不重复");

  const chal = byId.get("value-stop10")!;
  assert.equal(chal.label, "低估值·止损放宽");
  assert.equal(chal.params, "持8天 / 止损10%");
  assert.equal(chal.channel, "挑战者");

  const champ = byId.get("champion:value")!;
  assert.equal(champ.label, "低估值（冠军）");
  assert.equal(champ.channel, "现役");

  assert.equal(byId.get("foresight")!.label, "前瞻验证腿");
});

test("buildCombos：challengers.json 里没有的变体也要列出来，不静默丢", () => {
  const days = [day("2026-12-10", [{ id: "sh1", code: "1", name: "孤儿变体", entry: 10, exit: null, exitDate: null, style: "rebound", variant: "rebound-hold12" }])];
  const combos = buildCombos(buildLedgerRows(days, new Map()), []);
  const c = combos.find((x) => x.id === "rebound-hold12")!;
  assert.ok(c, "没在 challengers.json 里也应列出");
  assert.equal(c.label, "中期反转·rebound-hold12", "没名字时用策略名+变体 id，不吞掉");
});

test("filterLedgerRows：组合维度能筛，且与状态组合", () => {
  const days = [
    day("2026-12-10", [
      { id: "sh1", code: "1", name: "冠军票", entry: 10, exit: 11, exitDate: "2026-12-11", style: "value" },
      { id: "sh2", code: "2", name: "变体票", entry: 10, exit: null, exitDate: null, style: "value", variant: "value-stop10" },
    ]),
  ];
  const all = buildLedgerRows(days, new Map());
  assert.equal(filterLedgerRows(all, { position: "all", combo: "champion:value" }).length, 1);
  assert.equal(filterLedgerRows(all, { position: "holding", combo: "value-stop10" }).length, 1);
  assert.equal(filterLedgerRows(all, { position: "holding", combo: "champion:value" }).length, 0, "冠军那笔已卖，持仓态筛不到");
});

test("groupLedgerRows：按组合分组用中文名", () => {
  const days = [
    day("2026-12-10", [
      { id: "sh1", code: "1", name: "冠军票", entry: 10, exit: null, exitDate: null, style: "value" },
      { id: "sh2", code: "2", name: "变体票", entry: 10, exit: null, exitDate: null, style: "value", variant: "value-stop10" },
    ]),
  ];
  const all = buildLedgerRows(days, new Map());
  const combos = buildCombos(all, [{ id: "value-stop10", style: "value", name: "低估值·止损放宽", stopPct: 10 }]);
  const grouped = groupLedgerRows(all, "combo", combos);
  const keys = grouped.map(([k]) => k);
  assert.ok(keys.includes("低估值·止损放宽"), `应含挑战者中文名，实际 ${keys}`);
  assert.ok(keys.includes("低估值（冠军）"), `应含冠军名，实际 ${keys}`);
});
