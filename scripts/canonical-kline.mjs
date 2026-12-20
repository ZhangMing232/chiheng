/**
 * Build strict, source-labelled backtest caches from raw daily bars.
 * Input rows contain raw tradable OHLC, actual-share volume, yuan turnover and
 * the exchange ex-right reference close. Indicator prices are back-adjusted
 * with consecutive `prevClose / previousRawClose` factors.
 */

import { mkdir, readFile, readdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

const ID_RE = /^(sh|sz|bj)\d{6}$/;
const roundPrice = (value) => Math.round(value * 1e8) / 1e8;
const PRICE_BASIS = "back-adjusted-from-prevClose";
const ADJUSTMENT_METHOD = "product of each later bar prevClose / prior raw close";

function positiveNumber(value, label, id, date, allowZero = false) {
  const n = Number(value);
  if (!Number.isFinite(n) || (allowZero ? n < 0 : n <= 0)) {
    throw new Error(`${id} ${date}: invalid ${label}=${String(value)}`);
  }
  return n;
}

function isCalendarDate(value) {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const parsed = new Date(`${value}T00:00:00.000Z`);
  return Number.isFinite(parsed.getTime()) && parsed.toISOString().slice(0, 10) === value;
}

/**
 * A missing historical high may be treated as zero only when the cache carries
 * an explicit coverage assertion and a valid listing date. The recorded start
 * of retained history must not precede listing. Legacy date relationships such
 * as historyStartDate >= tdxOverlayStart are not evidence of full coverage.
 */
export function canAssumeZeroPriorHigh(metadata) {
  return metadata?.coverageComplete === true &&
    isCalendarDate(metadata.listingDate) &&
    isCalendarDate(metadata.historyStartDate) &&
    metadata.historyStartDate >= metadata.listingDate;
}

export function buildCanonicalSymbolPayload(id, inputRows, source) {
  if (!ID_RE.test(id)) throw new Error(`Invalid security id: ${id}`);
  if (!Array.isArray(inputRows) || inputRows.length === 0) throw new Error(`${id}: no raw daily bars`);
  if (typeof source !== "string" || !source) throw new Error(`${id}: source is required`);
  const sourceRows = inputRows.map((r) => {
    const date = r.date;
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date ?? "")) throw new Error(`${id}: invalid date ${String(date)}`);
    const rawO = positiveNumber(r.rawO ?? r.open ?? r.o, "open", id, date);
    const rawH = positiveNumber(r.rawH ?? r.high ?? r.h, "high", id, date);
    const rawL = positiveNumber(r.rawL ?? r.low ?? r.l, "low", id, date);
    const rawC = positiveNumber(r.rawC ?? r.close ?? r.c, "close", id, date);
    const rawPrev = r.rawPrevClose ?? r.prevClose;
    const rawPrevClose = rawPrev == null || rawPrev === ""
      ? null
      : positiveNumber(rawPrev, "prevClose", id, date);
    const v = positiveNumber(r.v ?? r.volume, "volumeShares", id, date, true);
    const amountYuan = positiveNumber(r.amountYuan ?? r.amount, "amountYuan", id, date, true);
    return { date, rawO, rawH, rawL, rawC, rawPrevClose, v, amountYuan };
  }).sort((a, b) => a.date.localeCompare(b.date));

  for (let i = 1; i < sourceRows.length; i += 1) {
    if (sourceRows[i - 1].date === sourceRows[i].date) throw new Error(`${id}: duplicate date ${sourceRows[i].date}`);
    if (sourceRows[i].rawPrevClose == null) throw new Error(`${id} ${sourceRows[i].date}: missing ex-right reference close`);
  }
  const factors = new Array(sourceRows.length).fill(1);
  for (let i = sourceRows.length - 2; i >= 0; i -= 1) {
    const current = sourceRows[i];
    const next = sourceRows[i + 1];
    const eventFactor = next.rawPrevClose / current.rawC;
    if (!Number.isFinite(eventFactor) || eventFactor <= 0 || eventFactor > 100 || eventFactor < 0.01) {
      throw new Error(`${id} ${next.date}: implausible ex-right factor ${eventFactor}`);
    }
    factors[i] = factors[i + 1] * eventFactor;
  }

  const rows = sourceRows.map((r, index) => {
    const factor = factors[index];
    return {
      date: r.date,
      o: roundPrice(r.rawO * factor),
      h: roundPrice(r.rawH * factor),
      l: roundPrice(r.rawL * factor),
      c: roundPrice(r.rawC * factor),
      v: r.v,
      amountYuan: r.amountYuan,
      rawO: r.rawO,
      rawH: r.rawH,
      rawL: r.rawL,
      rawC: r.rawC,
      rawPrevClose: r.rawPrevClose,
      adjustmentFactor: factor,
    };
  });
  return {
    metadata: {
      schemaVersion: 1,
      source,
      priceBasis: PRICE_BASIS,
      rawPriceBasis: "unadjusted-tradable-OHLC",
      adjustmentMethod: ADJUSTMENT_METHOD,
      volumeUnit: "shares",
      amountUnit: "CNY",
      startDate: rows[0].date,
      endDate: rows.at(-1).date,
      rowCount: rows.length,
    },
    rows,
  };
}

export function buildCanonicalKlines(packages) {
  if (!Array.isArray(packages) || packages.length === 0) throw new Error("No TDX daily packages provided");
  const byId = new Map();
  const seenDates = new Set();

  for (const packet of packages) {
    if (packet?.source !== "tdx.com.cn") throw new Error(`Unsupported daily source: ${String(packet?.source)}`);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(packet.date ?? "") || seenDates.has(packet.date)) {
      throw new Error(`Invalid or duplicate package date: ${String(packet.date)}`);
    }
    seenDates.add(packet.date);
    if (!Array.isArray(packet.rows)) throw new Error(`${packet.date}: rows missing`);

    const packetIds = new Set();
    for (const sourceRow of packet.rows) {
      const id = sourceRow?.id;
      if (!ID_RE.test(id ?? "")) throw new Error(`${packet.date}: invalid security id ${String(id)}`);
      if (packetIds.has(id)) throw new Error(`${packet.date}: duplicate ${id}`);
      packetIds.add(id);
      const volume = positiveNumber(sourceRow.volume, "volumeShares", id, packet.date, true);
      if (volume === 0) continue; // Suspended sessions carry stale close and zero OHLC; omit the bar.
      const row = {
        date: packet.date,
        rawO: positiveNumber(sourceRow.open, "open", id, packet.date),
        rawH: positiveNumber(sourceRow.high, "high", id, packet.date),
        rawL: positiveNumber(sourceRow.low, "low", id, packet.date),
        rawC: positiveNumber(sourceRow.close, "close", id, packet.date),
        rawPrevClose: positiveNumber(sourceRow.prevClose, "prevClose", id, packet.date),
        v: volume,
        amountYuan: positiveNumber(sourceRow.amount, "amountYuan", id, packet.date, true),
      };
      let rows = byId.get(id);
      if (!rows) byId.set(id, (rows = []));
      rows.push(row);
    }
  }

  const orderedDates = [...seenDates].sort();
  const minDate = orderedDates[0];
  const maxDate = orderedDates.at(-1);
  const files = new Map([...byId].map(([id, rows]) => [id, buildCanonicalSymbolPayload(id, rows, "tdx.com.cn")]));

  return {
    files,
    manifest: {
      schemaVersion: 1,
      source: "tdx.com.cn",
      priceBasis: PRICE_BASIS,
      rawPriceBasis: "unadjusted-tradable-OHLC",
      adjustmentMethod: ADJUSTMENT_METHOD,
      volumeUnit: "shares",
      amountUnit: "CNY",
      startDate: minDate,
      endDate: maxDate,
      packageCount: orderedDates.length,
      packageDates: orderedDates,
      symbolCount: files.size,
    },
  };
}

export function canonicalRowsFromPayload(id, payload, expectedSource = "tdx.com.cn") {
  const metadata = payload?.metadata;
  if (
    metadata?.schemaVersion !== 1 ||
    metadata.source !== expectedSource ||
    metadata.priceBasis !== PRICE_BASIS ||
    metadata.volumeUnit !== "shares" ||
    metadata.amountUnit !== "CNY" ||
    !Array.isArray(payload.rows) ||
    metadata.rowCount !== payload.rows.length
  ) {
    throw new Error(`${id}: canonical K-line metadata missing or unsupported`);
  }
  const validRows = payload.rows.every((row, index) =>
    typeof row.date === "string" &&
    /^\d{4}-\d{2}-\d{2}$/.test(row.date) &&
    (index === 0 || payload.rows[index - 1].date < row.date) &&
    [row.o, row.c, row.h, row.l, row.v, row.amountYuan, row.rawO, row.rawC, row.rawH, row.rawL]
      .every((value) => typeof value === "number" && Number.isFinite(value)) &&
    (index === 0 || (typeof row.rawPrevClose === "number" && Number.isFinite(row.rawPrevClose))) &&
    typeof row.adjustmentFactor === "number" && Number.isFinite(row.adjustmentFactor) && row.adjustmentFactor > 0,
  );
  if (!validRows) throw new Error(`${id}: canonical K-line row has missing or invalid fields`);
  return payload.rows;
}

/** Load and validate a single canonical cache file, preserving its source metadata. */
export async function loadCanonicalKlineFile(filePath, id, expectedSource) {
  const payload = JSON.parse(await readFile(filePath, "utf8"));
  const rows = canonicalRowsFromPayload(id, payload, expectedSource);
  if (payload.metadata.startDate !== rows[0]?.date || payload.metadata.endDate !== rows.at(-1)?.date) {
    throw new Error(`${id}: canonical K-line date metadata does not match its rows`);
  }
  return { metadata: payload.metadata, rows };
}

export async function buildCanonicalKlineFromSymbolFiles(sourceDir, outDir, source = "baostock") {
  const existing = await readdir(outDir).catch(() => []);
  if (existing.length > 0) throw new Error(`Output directory is not empty: ${outDir}`);
  const names = (await readdir(sourceDir)).filter((name) => /^(sh|sz|bj)\d{6}\.json$/.test(name)).sort();
  const files = new Map();
  let startDate = "9999-12-31";
  let endDate = "0000-01-01";
  for (const name of names) {
    const id = name.slice(0, -5);
    const raw = JSON.parse(await readFile(join(sourceDir, name), "utf8"));
    if (raw?.metadata?.schemaVersion !== 1 || raw.metadata.source !== source || raw.metadata.priceBasis !== "unadjusted" ||
      raw.metadata.volumeUnit !== "shares" || raw.metadata.amountUnit !== "CNY" || !Array.isArray(raw.rows)) {
      throw new Error(`${id}: raw cache metadata missing or unsupported`);
    }
    const payload = buildCanonicalSymbolPayload(id, raw.rows, source);
    startDate = payload.metadata.startDate < startDate ? payload.metadata.startDate : startDate;
    endDate = payload.metadata.endDate > endDate ? payload.metadata.endDate : endDate;
    files.set(id, payload);
  }
  if (files.size === 0) throw new Error(`No ${source} symbol files found in ${sourceDir}`);
  const manifest = {
    schemaVersion: 1,
    source,
    priceBasis: PRICE_BASIS,
    rawPriceBasis: "unadjusted-tradable-OHLC",
    adjustmentMethod: ADJUSTMENT_METHOD,
    volumeUnit: "shares",
    amountUnit: "CNY",
    startDate,
    endDate,
    symbolCount: files.size,
  };
  await mkdir(outDir, { recursive: true });
  for (const [id, payload] of files) await writeFile(join(outDir, `${id}.json`), JSON.stringify(payload));
  await writeFile(join(outDir, "manifest.json"), JSON.stringify(manifest, null, 2) + "\n");
  return manifest;
}

export function calibratedLegacyHistoricalHigh(legacyRows, currentRows, startDate) {
  if (!Array.isArray(legacyRows) || !Array.isArray(currentRows)) throw new Error("legacy/current rows must be arrays");
  const legacyByDate = new Map(legacyRows
    .filter((row) => typeof row?.date === "string" && typeof row?.c === "number" && row.c > 0 && typeof row?.h === "number" && row.h > 0)
    .map((row) => [row.date.slice(0, 10), row]));
  const currentByDate = new Map(currentRows.map((row) => [row.date, row]));
  const calibrationDate = [...currentByDate.keys()].filter((date) => legacyByDate.has(date)).sort().at(-1);
  if (!calibrationDate) throw new Error("no overlapping date to calibrate legacy price basis");
  const calibrationRatio = currentByDate.get(calibrationDate).c / legacyByDate.get(calibrationDate).c;
  if (!Number.isFinite(calibrationRatio) || calibrationRatio <= 0) throw new Error("invalid price-basis calibration ratio");
  const prehistory = legacyRows.filter((row) =>
    typeof row?.date === "string" && row.date.slice(0, 10) < startDate &&
    typeof row?.h === "number" && Number.isFinite(row.h) && row.h > 0,
  );
  const maximumHigh = prehistory.reduce((max, row) => Math.max(max, row.h), 0);
  return {
    value: maximumHigh > 0 ? roundPrice(maximumHigh * calibrationRatio) : null,
    source: "legacy-unlabelled-cache",
    startDate: prehistory[0]?.date?.slice(0, 10) ?? null,
    endDate: prehistory.at(-1)?.date?.slice(0, 10) ?? null,
    barCount: prehistory.length,
    calibrationDate,
    calibrationRatio,
    limitation: "Historical source and adjustment lineage are unavailable; value is calibrated to the TDX series at the latest common date.",
  };
}

export function buildHybridSymbolPayload(id, legacyRows, currentPayload) {
  if (!Array.isArray(legacyRows) || legacyRows.length === 0) throw new Error(`${id}: legacy history missing`);
  if (currentPayload?.metadata?.source !== "tdx.com.cn" || !Array.isArray(currentPayload.rows) || currentPayload.rows.length === 0) {
    throw new Error(`${id}: current TDX history missing`);
  }
  const legacyValid = legacyRows.filter((row) =>
    typeof row?.date === "string" && typeof row.c === "number" && row.c > 0 &&
    typeof row.o === "number" && row.o > 0 && typeof row.h === "number" && row.h > 0 &&
    typeof row.l === "number" && row.l > 0 && typeof row.v === "number" && row.v >= 0,
  );
  const tdxByDate = new Map(currentPayload.rows.map((row) => [row.date, row]));
  const overlaps = legacyValid.filter((row) => tdxByDate.has(row.date.slice(0, 10)));
  if (overlaps.length < 5) throw new Error(`${id}: only ${overlaps.length} overlapping bars to reconcile legacy cache`);
  const positiveRatios = overlaps
    .filter((row) => row.v > 0 && tdxByDate.get(row.date.slice(0, 10)).v > 0)
    .map((row) => tdxByDate.get(row.date.slice(0, 10)).v / row.v)
    .sort((a, b) => a - b);
  const ratio = positiveRatios[Math.floor(positiveRatios.length / 2)];
  const volumeFactor = Math.abs(ratio - 1) / 1 < 0.05
    ? 1
    : Math.abs(ratio - 100) / 100 < 0.05
      ? 100
      : null;
  if (volumeFactor == null) throw new Error(`${id}: legacy volume unit cannot be reconciled (median TDX/cache=${ratio})`);

  const lastOverlap = overlaps.sort((a, b) => a.date.localeCompare(b.date)).at(-1);
  const currentAnchor = tdxByDate.get(lastOverlap.date.slice(0, 10));
  const priceScale = currentAnchor.c / lastOverlap.c;
  if (!Number.isFinite(priceScale) || priceScale <= 0) throw new Error(`${id}: invalid legacy price alignment ratio`);
  const legacyEnd = currentPayload.metadata.startDate;
  const historical = legacyValid
    .filter((row) => row.date.slice(0, 10) < legacyEnd)
    .map((row, index, source) => {
      const date = row.date.slice(0, 10);
      const c = roundPrice(row.c * priceScale);
      const o = roundPrice(row.o * priceScale);
      const h = roundPrice(row.h * priceScale);
      const l = roundPrice(row.l * priceScale);
      const v = Math.round(row.v * volumeFactor);
      return {
        date, o, h, l, c, v,
        // Historic turnover is an estimate; TDX direct amount replaces the recent overlay.
        amountYuan: v * c,
        rawO: o, rawH: h, rawL: l, rawC: c,
        rawPrevClose: index > 0 ? roundPrice(source[index - 1].c * priceScale) : null,
        adjustmentFactor: priceScale,
      };
    });
  const rows = [...historical, ...currentPayload.rows].sort((a, b) => a.date.localeCompare(b.date));
  const seen = new Set();
  for (const row of rows) {
    if (seen.has(row.date)) throw new Error(`${id}: hybrid cache has duplicate date ${row.date}`);
    seen.add(row.date);
  }
  const metadata = {
    ...currentPayload.metadata,
    historySource: "legacy-unlabelled-cache",
    historyPriceCalibration: {
      date: lastOverlap.date.slice(0, 10),
      priceScale,
      volumeFactor,
      overlapBars: overlaps.length,
      limitation: "Legacy history has no source/adjustment lineage; prices are scalar-aligned to the TDX series and historical turnover is estimated as shares × aligned close.",
    },
    historicalHigh: calibratedLegacyHistoricalHigh(legacyRows, currentPayload.rows, legacyEnd),
    amountMethod: "TDX amount is direct CNY; legacy pre-overlay amount is estimated shares × aligned adjusted close",
    startDate: rows[0].date,
    endDate: rows.at(-1).date,
    rowCount: rows.length,
    tdxOverlayStart: currentPayload.metadata.startDate,
  };
  return { metadata, rows };
}

export async function addLegacyHistoricalHighs(files, legacyDir) {
  let available = 0;
  for (const [id, payload] of files) {
    try {
      const legacy = JSON.parse(await readFile(join(legacyDir, `${id}.json`), "utf8"));
      if (!Array.isArray(legacy) || legacy.length === 0) throw new Error("legacy bars missing");
      const historicalHigh = calibratedLegacyHistoricalHigh(legacy, payload.rows, payload.metadata.startDate);
      payload.metadata.historicalHigh = historicalHigh;
      if (historicalHigh.value != null) available += 1;
    } catch (error) {
      payload.metadata.historicalHigh = {
        value: null,
        source: "legacy-unlabelled-cache",
        limitation: error instanceof Error ? error.message : String(error),
      };
    }
  }
  return available;
}

export async function buildCanonicalKlineDirectory(sourceDir, outDir, legacyDir = "") {
  const existing = await readdir(outDir).catch(() => []);
  if (existing.length > 0) throw new Error(`Output directory is not empty: ${outDir}`);
  const names = (await readdir(sourceDir)).filter((name) => /^\d{4}-\d{2}-\d{2}\.json$/.test(name)).sort();
  const packages = [];
  for (const name of names) packages.push(JSON.parse(await readFile(join(sourceDir, name), "utf8")));
  const { files, manifest } = buildCanonicalKlines(packages);
  if (legacyDir) {
    manifest.historicalHighSource = "legacy-unlabelled-cache";
    manifest.historicalHighAvailable = await addLegacyHistoricalHighs(files, legacyDir);
    manifest.historicalHighCalibration = "latest common date; per-security scalar normalization into TDX adjusted-price basis";
  }
  await mkdir(outDir, { recursive: true });
  for (const [id, payload] of files) {
    await writeFile(join(outDir, `${id}.json`), JSON.stringify(payload));
  }
  await writeFile(join(outDir, "manifest.json"), JSON.stringify(manifest, null, 2) + "\n");
  return manifest;
}

export async function buildHybridCanonicalKlineDirectory(sourceDir, legacyDir, outDir) {
  const existing = await readdir(outDir).catch(() => []);
  if (existing.length > 0) throw new Error(`Output directory is not empty: ${outDir}`);
  const names = (await readdir(sourceDir)).filter((name) => /^\d{4}-\d{2}-\d{2}\.json$/.test(name)).sort();
  const packages = [];
  for (const name of names) packages.push(JSON.parse(await readFile(join(sourceDir, name), "utf8")));
  const { files: currentFiles, manifest: currentManifest } = buildCanonicalKlines(packages);
  const outFiles = new Map();
  const errors = [];
  for (const [id, current] of currentFiles) {
    try {
      const legacy = JSON.parse(await readFile(join(legacyDir, `${id}.json`), "utf8"));
      if (!Array.isArray(legacy) || legacy.length === 0) throw new Error("legacy bars missing");
      outFiles.set(id, buildHybridSymbolPayload(id, legacy, current));
    } catch (error) {
      errors.push({ id, error: error instanceof Error ? error.message : String(error) });
    }
  }
  if (outFiles.size === 0) throw new Error("No securities passed hybrid cache validation");
  await mkdir(outDir, { recursive: true });
  for (const [id, payload] of outFiles) await writeFile(join(outDir, `${id}.json`), JSON.stringify(payload));
  const manifest = {
    ...currentManifest,
    source: "tdx.com.cn + legacy-unlabelled-cache",
    historySource: "legacy-unlabelled-cache",
    priceBasis: PRICE_BASIS,
    amountMethod: "TDX direct CNY overlay; historical amount estimated from normalized shares × aligned adjusted close",
    historyPriceCalibration: "per-security scalar from latest common date; provenance caveat in each file",
    symbolCount: outFiles.size,
    rejectedCount: errors.length,
    rejected: errors,
  };
  await writeFile(join(outDir, "manifest.json"), JSON.stringify(manifest, null, 2) + "\n");
  return manifest;
}

export async function buildCompactCanonicalKlineDirectory(sourceDir, outDir, maxRows = 360) {
  if (!Number.isInteger(maxRows) || maxRows < 250) throw new Error(`maxRows must be an integer ≥250, got ${maxRows}`);
  const existing = await readdir(outDir).catch(() => []);
  if (existing.length > 0) throw new Error(`Output directory is not empty: ${outDir}`);
  const names = (await readdir(sourceDir)).filter((name) => /^(sh|sz|bj)\d{6}\.json$/.test(name)).sort();
  let symbolCount = 0;
  let minDate = "9999-12-31";
  let maxDate = "0000-01-01";
  await mkdir(outDir, { recursive: true });
  for (const name of names) {
    const id = name.slice(0, -5);
    const payload = JSON.parse(await readFile(join(sourceDir, name), "utf8"));
    canonicalRowsFromPayload(id, payload);
    const compact = compactCanonicalPayload(payload, maxRows);
    payload.rows = compact.rows;
    payload.metadata = compact.metadata;
    if (payload.rows.length > 0) {
      minDate = payload.rows[0].date < minDate ? payload.rows[0].date : minDate;
      maxDate = payload.rows.at(-1).date > maxDate ? payload.rows.at(-1).date : maxDate;
    }
    await writeFile(join(outDir, name), JSON.stringify(payload));
    symbolCount += 1;
  }
  const manifest = {
    schemaVersion: 1,
    source: "tdx.com.cn + legacy-unlabelled-cache",
    priceBasis: PRICE_BASIS,
    historySource: "legacy-unlabelled-cache; scalar-calibrated at latest overlapping date",
    recentOverlay: "tdx.com.cn daily packages",
    amountMethod: "TDX direct CNY overlay; historical amount estimated from normalized shares × aligned adjusted close",
    volumeUnit: "shares",
    amountUnit: "CNY",
    retainedRowsPerSecurity: maxRows,
    startDate: minDate,
    endDate: maxDate,
    symbolCount,
  };
  await writeFile(join(outDir, "manifest.json"), JSON.stringify(manifest, null, 2) + "\n");
  return manifest;
}

export function compactCanonicalPayload(payload, maxRows) {
  if (!Number.isInteger(maxRows) || maxRows < 250) throw new Error(`maxRows must be an integer ≥250, got ${maxRows}`);
  const fullRows = payload.rows;
  const cut = Math.max(0, fullRows.length - maxRows);
  const retained = fullRows.slice(cut);
  const dropped = fullRows.slice(0, cut);
  const tdxOverlayStart = payload.metadata.tdxOverlayStart ?? payload.metadata.startDate;
  const legacyHigh = payload.metadata.historicalHigh;
  const droppedHigh = dropped.reduce((max, row) => Math.max(max, row.h), 0);
  const legacyValue = typeof legacyHigh?.value === "number" && Number.isFinite(legacyHigh.value) ? legacyHigh.value : null;
  const historicalHighValue = Math.max(legacyValue ?? 0, droppedHigh) || null;
  const metadata = {
    ...payload.metadata,
    fullHistoryRowCount: fullRows.length,
    historyStartDate: payload.metadata.startDate,
    startDate: retained[0]?.date ?? payload.metadata.startDate,
    rowCount: retained.length,
    compactedToLastRows: maxRows,
    historicalHigh: {
      source: "legacy-unlabelled-cache + tdx.com.cn compacted rows",
      value: historicalHighValue,
      legacySource: legacyHigh?.source ?? null,
      legacyValue,
      droppedRowsHigh: droppedHigh || null,
      droppedRows: cut,
      droppedFrom: dropped[0]?.date ?? null,
      droppedThrough: dropped.at(-1)?.date ?? null,
      tdxOverlayStart,
      calibrationDate: legacyHigh?.calibrationDate ?? null,
      limitation: "Legacy pre-TDX peak comes from the unlabelled cache calibrated at the latest common date; dropped TDX bars are exact within the TDX adjustment series.",
      barCount: (legacyHigh?.barCount ?? 0) + cut,
    },
  };
  return { metadata, rows: retained };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [, , sourceDir, outDir, legacyDir] = process.argv;
  if (!sourceDir || !outDir) {
    console.error("Usage: node scripts/canonical-kline.mjs <tdx-daily-dir> <new-output-dir> [legacy-high-source-dir]");
    process.exit(2);
  }
  const manifest = await buildCanonicalKlineDirectory(sourceDir, outDir, legacyDir);
  console.log(`Built ${manifest.symbolCount} securities from ${manifest.packageCount} TDX sessions (${manifest.startDate}..${manifest.endDate}) → ${outDir}`);
}
