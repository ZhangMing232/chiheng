/**
 * money-path-evidence 单测：钉住「回测好看 ≠ 赚钱已验证」的几道关。
 */

import assert from "node:assert/strict";
import { test } from "node:test";
import { buildEvidenceReport, dailyExcessOf, type EvidenceTrade } from "@/lib/market/money-path-evidence";

const dateAt = (i: number) => new Date(Date.UTC(2026, 0, 1 + i)).toISOString().slice(0, 10);

/** nDays 个平仓日、每天 perDay 笔，超额由 fn 给（ret = bench + excess）。 */
function series(nDays: number, perDay: number, fn: (day: number, trade: number) => number): EvidenceTrade[] {
  const out: EvidenceTrade[] = [];
  for (let d = 0; d < nDays; d += 1) {
    for (let j = 0; j < perDay; j += 1) {
      const bench = 0.002;
      out.push({ exitDate: dateAt(d), bench, ret: bench + fn(d, j) });
    }
  }
  return out;
}

test("dailyExcessOf：同一平仓日多笔先等权压成一天，不是按笔数加权", () => {
  const trades: EvidenceTrade[] = [
    { exitDate: "2026-01-02", bench: 0, ret: 0.02 },
    { exitDate: "2026-01-02", bench: 0, ret: 0.04 },
    { exitDate: "2026-01-01", bench: 0, ret: -0.01 },
    { exitDate: "2026-01-01", bench: 0, ret: 0.03 },
  ];
  const daily = dailyExcessOf(trades);
  assert.equal(daily.length, 2);
  assert.equal(daily[0]!.date, "2026-01-01");
  assert.equal(daily[1]!.date, "2026-01-02");
  assert.ok(Math.abs(daily[0]!.ret - 0.01) < 1e-9, "(-0.01+0.03)/2 = 0.01");
  assert.ok(Math.abs(daily[1]!.ret - 0.03) < 1e-9, "(0.02+0.04)/2 = 0.03");
});

test("稳健正 edge：统计关全过 = 纸面候选，但幸存者偏差没修就绝不可 actionable", () => {
  const good = series(40, 2, (d) => 0.005 + 0.001 * Math.sin(d));
  const report = buildEvidenceReport({ good }, { at: "2026-12-16T00:00:00.000Z" });
  const e = report.strategies.good!;
  assert.equal(e.grade, "纸面候选");
  assert.equal(e.paperCandidate, true);
  assert.equal(e.actionable, false, "股票池只含今日幸存者，不能上真钱");
  assert.ok(e.clusterT != null && e.clusterT >= 2, `t=${e.clusterT}`);
  assert.equal(e.halvesSameSign, true);
  assert.ok(e.walkForward && e.walkForward.consistencyRate === 1);
  assert.ok(e.bootstrap && e.bootstrap.probPositive >= 0.9);
  assert.ok(e.blockers.some((b) => b.includes("幸存者偏差")));
  assert.equal(report.counts.actionable, 0);
});

test("survivorshipAware=true 时纸面候选才可能变 actionable（当前真实数据默认关）", () => {
  const good = series(40, 2, (d) => 0.005 + 0.001 * Math.sin(d));
  const report = buildEvidenceReport({ good }, { survivorshipAware: true });
  assert.equal(report.strategies.good!.actionable, true);
  assert.equal(report.counts.actionable, 1);
});

test("前后半段翻脸：t 再高也不是纸面候选，walk-forward 一致性会被拦", () => {
  const flip = series(40, 2, (d) => (d < 20 ? 0.006 : -0.006));
  const report = buildEvidenceReport({ flip });
  const e = report.strategies.flip!;
  assert.equal(e.paperCandidate, false);
  assert.equal(e.halvesSameSign, false);
  assert.ok(e.blockers.some((b) => b.includes("前后半段")));
  assert.ok(e.walkForward && e.walkForward.consistencyRate <= 0.6);
  assert.notEqual(e.grade, "纸面候选");
});

test("稳定负超额：聚类 t 很负 = 证伪，不许当「只是没测出来」", () => {
  const bad = series(40, 2, (d) => -0.005 + 0.001 * Math.sin(d));
  const report = buildEvidenceReport({ bad });
  assert.equal(report.strategies.bad!.grade, "证伪");
  assert.ok(report.strategies.bad!.clusterT! <= -2);
  assert.equal(report.strategies.bad!.paperCandidate, false);
});

test("样本不足：不判生死，只写样本不足", () => {
  const tiny = series(6, 2, () => 0.01);
  const report = buildEvidenceReport({ tiny });
  assert.equal(report.strategies.tiny!.grade, "样本不足");
  assert.ok(report.strategies.tiny!.blockers.some((b) => b.includes("样本不足")));
});

test("参数敏感度：基准正、邻点负 → fragile=true（10% 是悬崖不是平台）", () => {
  const base = series(40, 2, (d) => 0.005 + 0.001 * Math.sin(d));
  const low = series(40, 2, (d) => -0.003 + 0.001 * Math.sin(d));
  const high = series(40, 2, (d) => 0.004 + 0.001 * Math.sin(d));
  const report = buildEvidenceReport(
    { "value-stop8": low, "value-stop10": base, "value-stop12": high },
    { sensitivityGroups: { "value-stop10": ["value-stop8", "value-stop12"] } },
  );
  const s = report.sensitivity["value-stop10"];
  assert.ok(s);
  assert.equal(s.fragile, true, "邻域变号 = 踩在悬崖尖上");
  assert.equal(s.results.length, 2);
});

test("缺邻点时不编敏感度报告", () => {
  const report = buildEvidenceReport(
    { "value-stop10": series(40, 2, () => 0.005) },
    { sensitivityGroups: { "value-stop10": ["value-stop8"] } },
  );
  assert.equal(report.sensitivity["value-stop10"], null);
});

test("2026-12-18：survivorshipAware=true 时 limitations 不许再写「已退市的不在里面」", () => {
  const good = series(40, 2, (d) => 0.005 + 0.001 * Math.sin(d));
  const aware = buildEvidenceReport({ good }, { survivorshipAware: true });
  assert.ok(aware.limitations[0]!.includes("已校正"), "校正过就要说已校正");
  assert.ok(!aware.limitations.some((l) => l.includes("幸存者偏差未校正")), "不许自相矛盾");
  assert.ok(!aware.limitations.some((l) => l.includes("已退市的不在里面")), "校正后不能说退市票不在池里");

  const unaware = buildEvidenceReport({ good });
  assert.ok(unaware.limitations.some((l) => l.includes("幸存者偏差未校正")), "没校正就如实说没校正");
});

test("2026-12-20：名单读到但退市票 K 线覆盖为 0，证据报告不认作已校正", () => {
  const good = series(40, 2, (d) => 0.005 + 0.001 * Math.sin(d));
  const report = buildEvidenceReport(
    { good },
    { survivorship: { enabled: true, listRead: true, listed: 12, added: 12, covered: 0 } },
  );
  assert.equal(report.survivorshipAware, false, "读到名单不等于校正生效");
  assert.equal(report.survivorship.reason.includes("覆盖为 0"), true);
  assert.ok(report.limitations[0]!.includes("没有可用 K 线"));
  assert.equal(report.strategies.good!.paperCandidate, true, "统计关本身仍然过了");
  assert.equal(report.strategies.good!.actionable, false, "但幸存者偏差没生效校正就不能上真钱");
  assert.ok(report.strategies.good!.blockers.some((b) => b.includes("校正未生效")));
});
