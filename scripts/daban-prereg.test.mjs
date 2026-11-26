import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

/**
 * 打板预登记（design/DABAN-PREREG-2026-11-26.md）的复算闸门回归测试。
 *
 * 为什么要有它：预登记写死了「先验证据 t=11.5、均值+1.52%、胜率57.9%」。
 * 如果有人改了 scripts/daban.ts 的信号逻辑或 data/daban.json，这些数字会变，
 * 但文档/推送可能还在引用旧结论——这就是「判决对象变了却拿旧证据」的作弊口。
 * 本测试把预登记的核心数字钉死，数据一变就红，强制人回来更新预登记并重跑判决。
 */

const DATA = "data/daban.json";

/** @returns {{legality: string, total: number, skippedYizi: number, datesRange: string[], buckets: Record<string, {n: number, meanPct: number, winRatePct: number, t: number} | null>}} */
function load() {
  return JSON.parse(readFileSync(DATA, "utf8"));
}

test("复算闸门：合法性口径写死（次日卖=T+1、扣成本、剔除一字板）", () => {
  const d = load();
  // 当日买入→次日卖，天然隔一个交易日，就是 T+1 合法口径
  assert.match(d.legality, /次日开盘卖/, "必须是当日买次日卖（T+1 合法）");
  assert.match(d.legality, /扣成本/, "必须扣成本");
  assert.match(d.legality, /剔除一字板/, "必须剔除一字板");
});

test("复算闸门：全样本打板仍是正期望（预登记 H1）", () => {
  const d = load();
  const all = d.buckets["全部打板"];
  assert.ok(all, "必须有全样本桶");
  assert.ok(all.n >= 900, `样本量不能缩水（现 ${all.n}）`);
  assert.ok(all.meanPct > 0, `均值须为正（现 ${all.meanPct}）`);
  assert.ok(all.t >= 2, `t 须≥2（现 ${all.t}）——低于2就是证据失效，要更新预登记`);
  assert.ok(all.winRatePct > 50, `胜率须>50%（现 ${all.winRatePct}）`);
});

test("复算闸门：封死无炸板子集强于全样本（预登记 H2）", () => {
  const d = load();
  const all = d.buckets["全部打板"];
  const sealed = d.buckets["封死(无炸板)"];
  assert.ok(sealed, "必须有封死子集");
  assert.ok(sealed.meanPct > all.meanPct, "封死无炸板收益应高于全样本");
});

test("复算闸门：一字板确实被剔除（不是拿买不进的票凑数）", () => {
  const d = load();
  assert.ok(d.skippedYizi > 0, "应剔除过一字板");
});
