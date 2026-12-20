import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildCanonicalKlines, buildCanonicalSymbolPayload, buildHybridSymbolPayload, canAssumeZeroPriorHigh, canonicalRowsFromPayload, loadCanonicalKlineFile, calibratedLegacyHistoricalHigh, compactCanonicalPayload } from "./canonical-kline.mjs";

const packet = (date, rows) => ({ date, source: "tdx.com.cn", rows });
const row = (id, values = {}) => ({
  id,
  prevClose: 10,
  open: 10,
  high: 10.5,
  low: 9.5,
  close: 10,
  volume: 1_000,
  amount: 10_000,
  ...values,
});

test("TDX 收盘参考价把历史价格接成统一除权序列，同时保留可交易原价", () => {
  const { files, manifest } = buildCanonicalKlines([
    packet("2026-01-01", [row("sh600000", { close: 100, prevClose: 100, open: 100, high: 101, low: 99 })]),
    packet("2026-01-02", [row("sh600000", { prevClose: 90, open: 90, high: 92, low: 89, close: 91 })]),
  ]);
  const { metadata, rows } = files.get("sh600000");
  assert.equal(manifest.packageCount, 2);
  assert.equal(metadata.source, "tdx.com.cn");
  assert.equal(metadata.priceBasis, "back-adjusted-from-prevClose");
  assert.equal(metadata.volumeUnit, "shares");
  assert.equal(rows[0].adjustmentFactor, 0.9);
  assert.equal(rows[0].c, 90);
  assert.equal(rows[1].c, 91);
  assert.equal(rows[0].rawC, 100);
  assert.equal(rows[1].rawC, 91);
  assert.ok(Math.abs((rows[1].c / rows[0].c - 1) - (91 / 90 - 1)) < 1e-12, "除息参考价把现金分红加回总收益序列");
});

test("成交量统一保存为股，成交额直接保留数据源金额", () => {
  const { files } = buildCanonicalKlines([
    packet("2026-01-01", [row("sh688048", { volume: 2_560_000, amount: 92_450_000 })]),
  ]);
  const { rows } = files.get("sh688048");
  assert.equal(rows[0].v, 2_560_000);
  assert.equal(rows[0].amountYuan, 92_450_000);
});

test("停牌日零成交量不把旧收盘价伪装成当天 OHLC", () => {
  const { files } = buildCanonicalKlines([
    packet("2026-01-01", [row("sh600000", { volume: 0, amount: 0, open: 0, high: 0, low: 0 })]),
    packet("2026-01-02", [row("sh600000")]),
  ]);
  assert.deepEqual(files.get("sh600000").rows.map((item) => item.date), ["2026-01-02"]);
});

test("Baostock 裸日线也能走同一套除权调整构造", () => {
  const payload = buildCanonicalSymbolPayload("sz000001", [
    { date: "2025-01-02", open: 100, high: 101, low: 99, close: 100, volume: 1_000, amount: 100_000 },
    { date: "2025-01-03", open: 90, high: 92, low: 89, close: 91, prevClose: 90, volume: 1_200, amount: 110_000 },
  ], "baostock");
  assert.equal(payload.metadata.source, "baostock");
  assert.equal(payload.rows[0].c, 90);
  assert.equal(payload.rows[1].c, 91);
  assert.equal(canonicalRowsFromPayload("sz000001", payload, "baostock").length, 2);
  assert.throws(() => canonicalRowsFromPayload("sz000001", payload), /metadata missing/);
});

test("来源、日期和单票重复行异常时拒绝生成数据", () => {
  assert.throws(() => buildCanonicalKlines([]), /No TDX/);
  assert.throws(() => buildCanonicalKlines([{ date: "2026-01-01", source: "unknown", rows: [] }]), /Unsupported daily source/);
  assert.throws(() => buildCanonicalKlines([
    packet("2026-01-01", [row("sh600000"), row("sh600000")]),
  ]), /duplicate sh600000/);
});

test("读取缓存时缺来源元数据或量价字段会 fail closed", () => {
  const { files } = buildCanonicalKlines([
    packet("2026-01-01", [row("sh600000")]),
  ]);
  const payload = files.get("sh600000");
  assert.equal(canonicalRowsFromPayload("sh600000", payload).length, 1);
  assert.throws(() => canonicalRowsFromPayload("sh600000", payload.rows), /metadata missing/);
  assert.throws(() => canonicalRowsFromPayload("sh600000", {
    ...payload,
    rows: [{ ...payload.rows[0], amountYuan: undefined }],
  }), /missing or invalid fields/);
});

test("严格指数基准缓存校验代码、来源、日期顺序和元数据边界", async () => {
  const root = await mkdtemp(join(tmpdir(), "chiheng-canonical-benchmark-"));
  const file = join(root, "sh000300.json");
  const payload = buildCanonicalSymbolPayload("sh000300", [
    { date: "2026-01-02", open: 10, high: 10.5, low: 9.5, close: 10, prevClose: 9.9, volume: 1000, amount: 10000 },
    { date: "2026-01-05", open: 10, high: 11, low: 9.8, close: 10.5, prevClose: 10, volume: 1200, amount: 12000 },
  ], "baostock");
  try {
    await writeFile(file, JSON.stringify(payload));
    const loaded = await loadCanonicalKlineFile(file, "sh000300", "baostock");
    assert.equal(loaded.metadata.source, "baostock");
    assert.equal(loaded.rows.length, 2);
    await assert.rejects(loadCanonicalKlineFile(file, "sh000300", "tdx.com.cn"), /metadata missing or unsupported/);
    await writeFile(file, JSON.stringify({ ...payload, metadata: { ...payload.metadata, startDate: "2026-01-01" } }));
    await assert.rejects(loadCanonicalKlineFile(file, "sh000300", "baostock"), /date metadata does not match/);
    await writeFile(file, JSON.stringify({ ...payload, rows: [...payload.rows].reverse() }));
    await assert.rejects(loadCanonicalKlineFile(file, "sh000300", "baostock"), /missing or invalid fields/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("窗口外历史高点按最新共同日线校准价格基准并标记来源", () => {
  const result = calibratedLegacyHistoricalHigh([
    { date: "2025-01-01", h: 200, c: 190 },
    { date: "2025-12-31", h: 100, c: 95 },
  ], [
    { date: "2025-12-31", c: 50 },
  ], "2026-01-01");
  assert.equal(result.value, 105.26315789);
  assert.equal(result.source, "legacy-unlabelled-cache");
  assert.equal(result.calibrationRatio, 50 / 95);
  assert.equal(result.barCount, 2);
});

test("只有显式完整覆盖和上市日期证据才允许 priorHigh 为零", () => {
  assert.equal(canAssumeZeroPriorHigh({
    coverageComplete: true,
    listingDate: "2025-08-04",
    historyStartDate: "2025-08-04",
    tdxOverlayStart: "2026-01-01",
  }), true);
  assert.equal(canAssumeZeroPriorHigh({
    coverageComplete: true,
    listingDate: "2025-08-04",
    historyStartDate: "2025-08-05",
  }), true, "explicitly complete data may begin on the first session after a non-trading listing date");
  assert.equal(canAssumeZeroPriorHigh({
    historyStartDate: "2026-01-05",
    tdxOverlayStart: "2026-01-01",
  }), false, "legacy date relationship alone is not proof of full history");
  assert.equal(canAssumeZeroPriorHigh({
    coverageComplete: false,
    listingDate: "2025-08-04",
    historyStartDate: "2025-08-04",
  }), false);
  assert.equal(canAssumeZeroPriorHigh({
    coverageComplete: true,
    listingDate: "2025-02-30",
    historyStartDate: "2025-08-04",
  }), false, "invalid calendar dates cannot establish coverage");
  assert.equal(canAssumeZeroPriorHigh({
    coverageComplete: true,
    listingDate: "2025-08-04",
    historyStartDate: "2025-08-03",
  }), false, "history cannot begin before the stated listing date");
});

test("hybrid 合并统一来源最近窗口与历史缓存，并根据重叠交易量识别单位", () => {
  const days = Array.from({ length: 20 }, (_, i) => `2026-01-${String(i + 1).padStart(2, "0")}`);
  const current = buildCanonicalKlines(days.map((date, i) => packet(date, [
    row("sh600000", {
      prevClose: i === 0 ? 9 : 9 + (i - 1) * 0.01,
      open: 9 + i * 0.01,
      high: 9.2 + i * 0.01,
      low: 8.9 + i * 0.01,
      close: 9 + i * 0.01,
      volume: (1_000_000 + i * 10_000),
      amount: (9_000_000 + i * 100_000),
    }),
  ]))).files.get("sh600000");
  const legacy = [
    { date: "2025-12-30", o: 19, h: 20, l: 18, c: 19, v: 10_000 },
    ...days.map((date, i) => ({ date, o: 9 + i * 0.01, h: 10 + i * 0.01, l: 8 + i * 0.01, c: 9 + i * 0.01, v: 10_000 + i * 100 })),
  ];
  const hybrid = buildHybridSymbolPayload("sh600000", legacy, current);
  assert.equal(hybrid.metadata.historyPriceCalibration.volumeFactor, 100);
  assert.equal(hybrid.rows.length, 21, "TDX overlap replaces same-date legacy bars");
  assert.equal(hybrid.rows[0].h, 20, "prehistory is scaled to latest source price basis");
  assert.equal(hybrid.rows.at(-1).amountYuan, 10_900_000, "TDX direct amount takes precedence");
  assert.match(hybrid.metadata.amountMethod, /estimated/);
  assert.equal(canonicalRowsFromPayload("sh600000", hybrid)[0].v, 1_000_000);
});

test("缩短回测缓存时保留被裁掉的历史高点", () => {
  const packages = Array.from({ length: 252 }, (_, i) => {
    const date = new Date(Date.UTC(2026, 0, 1 + i)).toISOString().slice(0, 10);
    return packet(date, [row("sh600000", {
      prevClose: 100,
      high: i === 0 ? 500 : 101,
      close: 100,
    })]);
  });
  const { files } = buildCanonicalKlines(packages);
  const payload = files.get("sh600000");
  payload.metadata.historicalHigh = { source: "legacy-unlabelled-cache", value: 600, barCount: 30 };
  const compact = compactCanonicalPayload(payload, 250);
  assert.equal(compact.rows.length, 250);
  assert.equal(compact.metadata.historicalHigh.value, 600, "保留旧源峰值与被裁掉的精确行情两者较高者");
  assert.equal(compact.metadata.historicalHigh.droppedRowsHigh, 500);
});

test("TDX 短窗口没有历史峰值时不能冒充完整上市以来覆盖", () => {
  const payload = buildCanonicalKlines([
    packet("2026-01-01", [row("sh600000")]),
  ]).files.get("sh600000");
  const compact = compactCanonicalPayload(payload, 250);
  assert.equal(compact.metadata.historicalHigh.value, null);
  assert.equal(compact.metadata.historyStartDate, compact.metadata.historicalHigh.tdxOverlayStart);
  assert.equal(canAssumeZeroPriorHigh(compact.metadata), false, "日期碰巧相等不足以证明从上市以来完整覆盖");
});
