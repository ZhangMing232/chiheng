import assert from "node:assert/strict";
import { test } from "node:test";
import { runTrade } from "./reversal-trade.ts";
import { existsSync, readFileSync } from "node:fs";

/**
 * ⚠️ 当前 skip：状态机（reversal-trade.ts 的 runTrade）还在实现中，
 * 等实现到位后去掉 .skip 启用验收（2026-12-19 TODO）。
 *
 * 用四个真实案例（用户实盘/观察样本）做验收。
 * 这些是「预期买点/卖点」，来自用户口述 + 数据反推，是状态机的验收标准。
 *
 * 注意：临时数据文件（/tmp/*.json）是 baostock 拉的完整日线，
 * 如果文件不存在则跳过测试（避免 CI 环境无数据报错）。
 */

type Row = { date: string; o: number; h: number; l: number; c: number; v: number };
function load(path: string): { date: string; c: number; h: number; l: number; o: number }[] {
  if (!existsSync(path)) return [];
  const rows = JSON.parse(readFileSync(path, "utf8")) as Row[];
  return rows.map((r) => ({ date: r.date, c: r.c, h: r.h, l: r.l, o: r.o }));
}

test.skip("天脉301626：周线低位拐头后日线双金叉买点 ≈ 12-09（用户实盘200.49）", () => {
  const bars = load("/tmp/tianmai.json");
  if (bars.length === 0) return;
  const t = runTrade(bars, { dropPct: 40 });
  assert.ok(t, "应该有交易");
  // 用户实盘 12-09 买 200.49；无前视规则应在 12-09 或 12-10 触发
  assert.ok(
    t!.buyDate === "2026-12-09" || t!.buyDate === "2026-12-10",
    `买点应是 12-09/12-10，实际 ${t!.buyDate}`,
  );
});

test.skip("大普微301666：深跌75%后周线J拐头，日线双金叉买点 ≈ 11-30，周线拐头清仓 12-18", () => {
  const bars = load("/tmp/dapu.json");
  if (bars.length === 0) return;
  const t = runTrade(bars, { dropPct: 40 });
  assert.ok(t, "应该有交易");
  // 用户说 11-26/27 金叉、12-08 二次金叉买、12-14/15 预警、周线 12-18 清仓
  assert.ok(t!.exitDate === "2026-12-18" || t!.state === "warned" || t!.state === "closed",
    `应清仓在12-18或已预警，实际 ${t!.exitDate} / ${t!.state}`);
});

test.skip("慧博301316：双金叉买点 11-26/27，日线预警 12-11 附近", () => {
  const bars = load("/tmp/huibo.json");
  if (bars.length === 0) return;
  const t = runTrade(bars, { dropPct: 40 });
  assert.ok(t, "应该有交易");
  // 用户 11-25~11-27 买
  assert.ok(
    t!.buyDate >= "2026-11-24" && t!.buyDate <= "2026-11-28",
    `买点应在 11-24~11-28，实际 ${t!.buyDate}`,
  );
});
