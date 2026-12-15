/**
 * 策略状态登记簿的口径测试。
 *
 * 钉住「状态从账本实测推断，不只信配置」——challenger 标 running 但账本没动静
 * 就是空转，不算运行中。
 */
import test from "node:test";
import assert from "node:assert/strict";
import { buildLifecycle, countByState, type GateRecord } from "../src/lib/market/strategy-lifecycle.ts";
import type { BookDay, VariantDef } from "../src/lib/market/hub.ts";

function day(date: string, trades: BookDay["trades"]): BookDay {
  return { date, trades };
}

const running: VariantDef = { id: "value-stop10", style: "value", name: "低估值·止损放宽", status: "running", stopPct: 10 };
const rejected: VariantDef = { id: "trend-stop10", style: "trend", name: "趋势回踩·止损放宽至10", status: "rejected", stopPct: 10 };

test("代码层名单：value 现役、rebound/trend/early/relay 淘汰", () => {
  const days = [
    day("2026-12-01", [{ code: "1", name: "a", entry: 10, exit: 11, style: "value" }]),
    day("2026-12-01", [{ code: "2", name: "b", entry: 10, exit: 11, style: "rebound" }]),
  ];
  const rows = buildLifecycle(days, []);
  const v = rows.find((r) => r.id === "value")!;
  const rb = rows.find((r) => r.id === "rebound")!;
  assert.equal(v.state, "运行中", "ACTIVE_STYLES 里的策略算运行中");
  assert.match(rb.basis, /RETIRED_STYLES/, "淘汰依据要写清出处");
  assert.equal(rb.state, "已淘汰");
});

test("闸门停用优先于代码名单，且带出原因", () => {
  const gates: Record<string, GateRecord> = { breakout: { state: "disabled", reason: "聚类 t=-2.35 无 alpha", since: "2026-10-29" } };
  const rows = buildLifecycle([day("2026-12-01", [{ code: "1", name: "a", entry: 10, exit: 11, style: "breakout" }])], [], gates);
  const b = rows.find((r) => r.id === "breakout")!;
  assert.equal(b.state, "已淘汰");
  assert.match(b.basis, /t=-2.35/, "闸门原因要带出来");
});

test("challengers.json 标 running 但账本近期没动静 → 空转，不算运行中", () => {
  // 老日期下单，之后 6 个交易日没动静（超过 recentDays=5）
  const days = [
    day("2026-11-01", [{ code: "1", name: "a", entry: 10, exit: 11, style: "value", variant: "value-stop10" }]),
    ...["2026-12-03", "2026-12-04", "2026-12-07", "2026-12-08", "2026-12-09", "2026-12-10", "2026-12-11"].map((d) =>
      day(d, [{ code: "9", name: "别的策略", entry: 10, exit: 11, style: "value" }]),
    ),
  ];
  const rows = buildLifecycle(days, [running]);
  const s = rows.find((r) => r.id === "value-stop10")!;
  assert.equal(s.state, "空转", "配置说 running 但账本近期没下单，必须判空转");
  assert.match(s.basis, /近期账本无新开仓/);
  assert.equal(s.activeLately, false);
  assert.equal(s.idleDays, 7, "11-01 之后有 7 个交易日没动静（12-03 起那 7 天）");
});

test("challengers.json 标 running 且近期有下单 → 运行中", () => {
  const days = [
    day("2026-12-10", [{ code: "1", name: "a", entry: 10, exit: null, style: "value", variant: "value-stop10" }]),
    day("2026-12-11", [{ code: "2", name: "b", entry: 10, exit: null, style: "value" }]),
  ];
  const s = buildLifecycle(days, [running]).find((r) => r.id === "value-stop10")!;
  assert.equal(s.state, "运行中");
  assert.equal(s.holding, 1);
});

test("challengers.json 判 rejected → 已淘汰", () => {
  const days = [day("2026-12-11", [{ code: "1", name: "a", entry: 10, exit: 11, style: "trend", variant: "trend-stop10" }])];
  const s = buildLifecycle(days, [rejected]).find((r) => r.id === "trend-stop10")!;
  assert.equal(s.state, "已淘汰");
  assert.equal(s.configStatus, "rejected");
});

test("前瞻腿单独判定，不因不在 challengers.json 里而误判", () => {
  const days = [day("2026-12-11", [{ code: "1", name: "a", entry: 10, exit: null, style: "relay", variant: "foresight" }])];
  const s = buildLifecycle(days, []).find((r) => r.id === "foresight")!;
  assert.equal(s.state, "运行中");
  assert.match(s.basis, /前瞻落档管道/);
});

test("无配置且近期无下单 → 已停（不是已淘汰）", () => {
  const days = [
    day("2026-10-01", [{ code: "1", name: "a", entry: 10, exit: 11, style: "没见过的策略" }]),
    day("2026-12-11", [{ code: "2", name: "b", entry: 10, exit: 11, style: "value" }]),
  ];
  const s = buildLifecycle(days, []).find((r) => r.id === "没见过的策略")!;
  assert.equal(s.state, "已停", "没淘汰记录就是已停，不许编成已淘汰");
});

test("排序：运行中 → 空转 → 已停 → 已淘汰，同级按笔数多的在前", () => {
  const days = [
    day("2026-12-11", [
      { code: "1", name: "a", entry: 10, exit: 11, style: "value" },
      { code: "2", name: "b", entry: 10, exit: 11, style: "rebound" },
      { code: "3", name: "c", entry: 10, exit: 11, style: "rebound" },
    ]),
  ];
  const rows = buildLifecycle(days, []);
  assert.equal(rows[0].id, "value", "运行中的排最前");
  assert.equal(rows[1].id, "rebound", "同级按笔数：rebound 2 笔");
  const order = rows.map((r) => r.state);
  const rank = { 运行中: 0, 空转: 1, 已停: 2, 已淘汰: 3 } as const;
  for (let i = 1; i < order.length; i++) {
    assert.ok(rank[order[i]] >= rank[order[i - 1]], `状态顺序乱了：${order.join("→")}`);
  }
});

test("countByState：四类计数齐全，合计等于总数", () => {
  const days = [
    day("2026-12-11", [
      { code: "1", name: "a", entry: 10, exit: 11, style: "value" },
      { code: "2", name: "b", entry: 10, exit: 11, style: "rebound" },
    ]),
  ];
  const rows = buildLifecycle(days, []);
  const c = countByState(rows);
  assert.equal(c.运行中 + c.空转 + c.已停 + c.已淘汰, rows.length);
});

test("变体是独立策略：母策略淘汰不影响变体状态（2026-12-11 用户口径）", () => {
  // trend 在 RETIRED_STYLES 里，但 trend-stop8 是独立策略、标 running
  const days = [
    day("2026-12-10", [{ code: "1", name: "a", entry: 10, exit: null, style: "trend", variant: "trend-stop8" }]),
    day("2026-12-11", [{ code: "2", name: "b", entry: 10, exit: 11, style: "trend" }]),
  ];
  const variants: VariantDef[] = [{ id: "trend-stop8", style: "trend", name: "趋势回踩·止损微调", status: "running", stopPct: 8 }];
  const rows = buildLifecycle(days, variants);

  const variant = rows.find((r) => r.id === "trend-stop8")!;
  const mother = rows.find((r) => r.id === "trend")!;

  assert.equal(variant.state, "运行中", "变体自己标 running 就该是运行中，不被母策略连坐");
  assert.equal(mother.state, "已淘汰", "母策略原版仍按 RETIRED_STYLES 判淘汰");
  assert.notEqual(variant.state, mother.state, "两个策略状态必须独立");
});

test("变体被 challengers.json 判 rejected → 淘汰（看它自己的判决，不是母策略）", () => {
  const days = [day("2026-12-11", [{ code: "1", name: "a", entry: 10, exit: 11, style: "trend", variant: "trend-stop10" }])];
  const variants: VariantDef[] = [{ id: "trend-stop10", style: "trend", name: "趋势回踩·止损放宽至10", status: "rejected", stopPct: 10 }];
  const s = buildLifecycle(days, variants).find((r) => r.id === "trend-stop10")!;
  assert.equal(s.state, "已淘汰");
  assert.match(s.basis, /challengers\.json 判 rejected/, "依据要写清是它自己被判决");
});

test("未登记的变体不查母策略名单，按账本活跃度判", () => {
  const days = [
    day("2026-12-10", [{ code: "1", name: "a", entry: 10, exit: null, style: "rebound", variant: "rebound-hold12" }]),
    day("2026-12-11", [{ code: "2", name: "b", entry: 10, exit: 11, style: "value" }]),
  ];
  // challengers.json 里没登记 rebound-hold12；母策略 rebound 已淘汰
  const s = buildLifecycle(days, []).find((r) => r.id === "rebound-hold12")!;
  assert.equal(s.state, "运行中", "账本近期在下单就是运行中，不因母策略淘汰被连坐");
});


test("2026-12-15：promoted 变体是仍在运行的独立策略（不是历史）", () => {
  const days = [
    day("2026-12-10", [{ code: "1", name: "a", entry: 10, exit: null, style: "value", variant: "value-stop10" }]),
    day("2026-12-11", [{ code: "2", name: "b", entry: 10, exit: null, style: "value" }]),
  ];
  const variants: VariantDef[] = [{ id: "value-stop10", style: "value", name: "低估值·止损放宽", status: "promoted", stopPct: 10 }];
  const s = buildLifecycle(days, variants).find((r) => r.id === "value-stop10")!;
  assert.equal(s.state, "运行中", "promoted 的独立策略仍在建仓，应算运行中");
  assert.equal(s.configStatus, "promoted");
});
