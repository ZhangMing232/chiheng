import test from "node:test";
import assert from "node:assert/strict";
import { judgeWeather } from "./weather.ts";
import { matchWeapons } from "./weapons.ts";
import { dailySignal } from "./signal.ts";
import { parseDerivatives, marginChange3dPct } from "./derivatives.ts";
import { makeEntry, judgeEntry, accuracy } from "./weather-ledger.ts";

test("12-25 真实数据判防守未出清", () => {
  const v = judgeWeather({ indexVsMa20Pct: -2, breadthUpPct: 14, limitUp: 33, limitDown: 146, qvixPercentile: 15, pcr: 0.68, marginChange3dPct: -1.22, futuresDiscountPct: -7.3 });
  assert.equal(v.state, "防守未出清"); assert.equal(v.stance, "防守"); assert.deepEqual(v.missing, []);
});
test("缺失明示不填补", () => {
  assert.ok(judgeWeather({}).missing.length > 0);
  assert.equal(dailySignal(judgeWeather({})).action, "观望");
});
test("武器匹配", () => {
  const { enabled, disabled } = matchWeapons("防守未出清");
  assert.ok(enabled.map(w => w.id).includes("value-defense"));
  assert.ok(disabled.map(w => w.id).includes("deep-valley"));
});
test("衍生品解析与融资新鲜度", () => {
  assert.deepEqual(parseDerivatives("截至 2026-12-25 沪深300 主力年化基差, -7.3%, 沪深300 隐波 IV, 14.77%, 15% 分位, 沪深300 PCR(持仓), 0.68"),
    { asOf: "2026-12-25", qvixPercentile: 15, pcr: 0.68, futuresDiscountPct: -7.3 });
  assert.equal(marginChange3dPct("2026-12-27"), -1.22);
  assert.equal(marginChange3dPct("2027-01-10"), undefined);
});
test("回流记账判对错", () => {
  const v = judgeWeather({ breadthUpPct: 10, limitUp: 10, limitDown: 100, indexVsMa20Pct: -3 });
  const e = makeEntry("2026-12-27", v, dailySignal(v));
  assert.equal(judgeEntry(e, -1.2).verdict, "判对");
  assert.equal(accuracy([judgeEntry(e, -1.2)]), 1);
});
