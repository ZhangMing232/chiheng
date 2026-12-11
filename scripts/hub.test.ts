/**
 * 统一策略视图的口径测试：一本账本、多种策略平级。
 *
 * 钉住用户的口径（2026-12-11）：变体是**独立策略**，不挂在母策略名下——
 * value-stop10 和 value 是两个策略，各占一行。
 */
import test from "node:test";
import assert from "node:assert/strict";
import {
  sixOf,
  strategyIdOf,
  strategyNameOf,
  paramsOf,
  buildStrategyBoard,
  bookTotal,
  styleNameOf,
  type BookDay,
  type VariantDef,
} from "../src/lib/market/hub.ts";

/** 简化版收益率：毛收益，不扣费——测试只验汇总口径，真实收益走 rowReturn。 */
const ret = (entry: number, exit: number | null) => (exit == null ? null : exit / entry - 1);

function day(date: string, trades: BookDay["trades"]): BookDay {
  return { date, trades };
}

test("sixOf：去掉 sh/sz 前缀取六位码", () => {
  assert.equal(sixOf("sh600000"), "600000");
  assert.equal(sixOf("sz000001"), "000001");
  assert.equal(sixOf("600000"), "600000");
  assert.equal(sixOf(null), "");
});

test("strategyIdOf：有 variant 就是变体（独立策略），没有才是母策略", () => {
  assert.equal(strategyIdOf({ style: "value", variant: "value-stop10" }), "value-stop10");
  assert.equal(strategyIdOf({ style: "value", variant: null }), "value");
  assert.equal(strategyIdOf({ style: "relay", variant: "foresight" }), "foresight");
  assert.equal(strategyIdOf({}), "未标");
});

test("paramsOf：只列实际改了参数", () => {
  assert.equal(paramsOf({ id: "a", style: "value", holdDays: 12, stopPct: 7 }), "持12天 / 止损7%");
  assert.equal(paramsOf({ id: "b", style: "value", stopPct: 10 }), "止损10%");
  assert.equal(paramsOf({ id: "c", style: "value" }), "", "没写参数就是空，不编");
});

test("buildStrategyBoard：变体和母策略各占一行，不合并", () => {
  const days = [
    day("2026-12-01", [
      { code: "600000", name: "甲", entry: 10, exit: 11, style: "value" },
      { code: "600001", name: "乙", entry: 10, exit: 12, style: "value", variant: "value-stop10" },
    ]),
  ];
  const board = buildStrategyBoard(days, [{ id: "value-stop10", style: "value", name: "低估值·止损放宽", stopPct: 10 }], ret);
  const ids = board.map((s) => s.id).sort();
  assert.deepEqual(ids, ["value", "value-stop10"], "两个策略必须各占一行");
});

test("buildStrategyBoard：胜率/累计收益只算已平仓，持仓单独计数", () => {
  const days = [
    day("2026-12-01", [
      { code: "1", name: "赚", entry: 10, exit: 11, style: "value" },
      { code: "2", name: "亏", entry: 10, exit: 9, style: "value" },
      { code: "3", name: "持仓", entry: 10, exit: null, style: "value" },
    ]),
  ];
  const board = buildStrategyBoard(days, [], ret);
  const s = board.find((x) => x.id === "value")!;
  assert.equal(s.n, 3, "累计笔数含持仓");
  assert.equal(s.closed, 2, "已平仓只算有 exit 的");
  assert.equal(s.holding, 1, "未平仓单独计数");
  assert.equal(s.winRate, 0.5, "胜率 = 1赚/2平仓");
  assert.ok(Math.abs(s.cumRet! - 0) < 1e-9, "累计收益 = +10% 和 -10% 相加 ≈ 0");
});

test("buildStrategyBoard：没有已平仓的策略 winRate/cumRet 是 null，不编 0", () => {
  const days = [day("2026-12-01", [{ code: "1", name: "只有持仓", entry: 10, exit: null, style: "value" }])];
  const s = buildStrategyBoard(days, [], ret)[0];
  assert.equal(s.winRate, null);
  assert.equal(s.cumRet, null);
  assert.equal(s.holding, 1);
});

test("buildStrategyBoard：变体拿 challengers 的中文名+参数+状态，母策略标原版", () => {
  const days = [
    day("2026-12-01", [
      { code: "1", name: "甲", entry: 10, exit: 11, style: "value" },
      { code: "2", name: "乙", entry: 10, exit: 11, style: "value", variant: "value-stop10" },
    ]),
  ];
  const board = buildStrategyBoard(
    days,
    [{ id: "value-stop10", style: "value", name: "低估值·止损放宽", status: "running", stopPct: 10, holdDays: 8 }],
    ret,
  );
  const v = board.find((s) => s.id === "value-stop10")!;
  assert.equal(v.name, "低估值·止损放宽");
  assert.equal(v.origin, "变体");
  assert.equal(v.params, "持8天 / 止损10%");
  assert.equal(v.status, "running");

  const m = board.find((s) => s.id === "value")!;
  assert.equal(m.name, "低估值");
  assert.equal(m.origin, "原版");
  assert.equal(m.params, "", "母策略没有变体参数");
});

test("buildStrategyBoard：challengers.json 里没登记的变体也要列出，标母策略·id", () => {
  const days = [day("2026-12-01", [{ code: "1", name: "甲", entry: 10, exit: 11, style: "rebound", variant: "rebound-hold12" }])];
  const s = buildStrategyBoard(days, [], ret)[0];
  assert.equal(s.id, "rebound-hold12");
  assert.equal(s.name, "中期反转·rebound-hold12", "没登记也要有可读名字");
});

test("buildStrategyBoard：默认按累计收益高的在前，没平仓的沉底", () => {
  const days = [
    day("2026-12-01", [
      { code: "1", name: "亏", entry: 10, exit: 5, style: "rebound" },
      { code: "2", name: "赚", entry: 10, exit: 20, style: "value" },
      { code: "3", name: "只有持仓", entry: 10, exit: null, style: "trend" },
    ]),
  ];
  const board = buildStrategyBoard(days, [], ret);
  assert.deepEqual(board.map((s) => s.id), ["value", "rebound", "trend"], "赚钱的在前，只有持仓的沉底");
});

test("bookTotal：一本账本的总账", () => {
  const days = [
    day("2026-12-01", [
      { code: "1", name: "赚", entry: 10, exit: 11, style: "value" },
      { code: "2", name: "持仓", entry: 10, exit: null, style: "rebound" },
    ]),
  ];
  const t = bookTotal(days, ret);
  assert.equal(t.n, 2);
  assert.equal(t.closed, 1);
  assert.equal(t.holding, 1);
  assert.equal(t.winRate, 1);
  assert.ok(Math.abs(t.cumRet! - 0.1) < 1e-9);
});

test("styleNameOf：没登记的策略 id 原样返回，不吞掉", () => {
  assert.equal(styleNameOf("value"), "低估值");
  assert.equal(styleNameOf("没见过的"), "没见过的");
});

test("strategyNameOf：变体显示变体自己的名字，不标成母策略（2026-12-11 用户口径）", () => {
  const variants: VariantDef[] = [
    { id: "value-stop10", style: "value", name: "低估值·止损放宽", status: "running", stopPct: 10 },
    { id: "rebound-hold12", style: "rebound", name: "中期反转·持12天", status: "running", holdDays: 12 },
  ];
  // 有登记的变体 → challengers.json 的中文名
  assert.equal(strategyNameOf({ style: "value", variant: "value-stop10" }, variants), "低估值·止损放宽");
  assert.equal(strategyNameOf({ style: "rebound", variant: "rebound-hold12" }, variants), "中期反转·持12天");
  // 母策略（无 variant）→ 母策略中文名
  assert.equal(strategyNameOf({ style: "value", variant: null }, variants), "低估值");
  // 前瞻腿
  assert.equal(strategyNameOf({ style: "relay", variant: "foresight" }, variants), "前瞻验证");
  // 没登记的变体 → 母策略名·变体id
  assert.equal(strategyNameOf({ style: "rebound", variant: "rebound-hold10" }, variants), "中期反转·rebound-hold10");
  // 不传 variants 也一样有可读名
  assert.equal(strategyNameOf({ style: "value", variant: "value-stop8" }), "低估值·value-stop8");
});

test("strategyNameOf：变体和母策略名字必须不同（否则标错）", () => {
  const variants: VariantDef[] = [{ id: "value-stop10", style: "value", name: "低估值·止损放宽", stopPct: 10 }];
  const mother = strategyNameOf({ style: "value", variant: null }, variants);
  const variant = strategyNameOf({ style: "value", variant: "value-stop10" }, variants);
  assert.notEqual(mother, variant, "变体是独立策略，名字不能跟母策略一样");
});
