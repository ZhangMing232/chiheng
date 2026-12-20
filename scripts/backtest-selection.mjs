/** Return only requested, registered strategies; an invalid name is a hard error. */
export function selectBacktestStrategies(strategies, value) {
  const requested = [...new Set(String(value ?? "").split(",").map((name) => name.trim()).filter(Boolean))];
  if (requested.length === 0) return strategies;
  const unknown = requested.filter((name) => !Object.hasOwn(strategies, name));
  if (unknown.length > 0) {
    throw new Error(`BT_ONLY 指定了未注册的策略：${unknown.join(", ")}。检查对应的 BT_* 注册开关。`);
  }
  return Object.fromEntries(requested.map((name) => [name, strategies[name]]));
}

/** Rank candidates and reserve capacity before any next-session fill is examined. */
export function selectBacktestPicks(picks, maxPositions) {
  if (!Number.isInteger(maxPositions) || maxPositions < 0) {
    throw new Error(`maxPositions must be a non-negative integer, got ${maxPositions}`);
  }
  return [...picks]
    .sort((a, b) => b.sig.score - a.sig.score || a.id.localeCompare(b.id))
    .slice(0, maxPositions);
}

/** Validate a frozen, source-labelled universe before using it for a strict rerun. */
export function parseBacktestUniverse(payload) {
  const ids = Array.isArray(payload) ? payload : payload?.ids;
  if (!Array.isArray(ids) || ids.length === 0) throw new Error("BT_UNIVERSE_FILE must contain a non-empty ids array");
  if (ids.some((id) => typeof id !== "string" || !/^(sh|sz)\d{6}$/.test(id))) {
    throw new Error("BT_UNIVERSE_FILE contains an invalid or unsupported security id");
  }
  if (new Set(ids).size !== ids.length) throw new Error("BT_UNIVERSE_FILE contains duplicate security ids");
  return { ids: [...ids], source: payload?.source ?? null, asOfDate: payload?.asOfDate ?? null };
}

/** Fetch every page in a paged universe, stopping only at a short page. */
export async function collectCompleteBacktestUniverse(fetchPage, options = {}) {
  const pageSize = options.pageSize ?? 100;
  const maxPages = options.maxPages ?? 100;
  if (!Number.isInteger(pageSize) || pageSize < 1) throw new Error(`pageSize must be a positive integer, got ${pageSize}`);
  if (!Number.isInteger(maxPages) || maxPages < 1) throw new Error(`maxPages must be a positive integer, got ${maxPages}`);

  const ids = [];
  const pageSummary = [];
  for (let page = 1; page <= maxPages; page += 1) {
    const rows = await fetchPage(page);
    if (!Array.isArray(rows)) throw new Error(`universe page ${page} was not an array`);
    if (rows.length > pageSize) throw new Error(`universe page ${page} exceeded pageSize (${rows.length} > ${pageSize})`);
    pageSummary.push({ page, rows: rows.length });
    for (const row of rows) {
      const symbol = typeof row?.symbol === "string" ? row.symbol : "";
      if (/^(sh|sz)\d{6}$/.test(symbol)) ids.push(symbol);
    }
    if (rows.length < pageSize) {
      if (ids.length === 0) throw new Error("universe pages contained no supported sh/sz security ids");
      if (new Set(ids).size !== ids.length) throw new Error("universe pages contained duplicate security ids");
      return { ids, pageSummary };
    }
  }
  throw new Error(`universe pagination reached the ${maxPages}-page safety limit without a short final page; refusing a potentially truncated universe`);
}

/** Select a spread sample; offsets are reserved for genuinely disjoint batches. */
export function selectBacktestUniverseSample(ids, sampleLimit, offset = 0) {
  if (!Array.isArray(ids)) throw new Error("ids must be an array");
  if (!Number.isInteger(sampleLimit) || sampleLimit < 1) {
    throw new Error(`sampleLimit must be a positive integer, got ${sampleLimit}`);
  }
  if (!Number.isInteger(offset) || offset < 0) throw new Error(`offset must be a non-negative integer, got ${offset}`);
  if (ids.length <= sampleLimit) return [...ids];

  const batchCount = Math.floor(ids.length / sampleLimit);
  if (batchCount >= 2) {
    return ids.filter((_, index) => (index + offset) % batchCount === 0).slice(0, sampleLimit);
  }
  if (offset !== 0) {
    throw new Error(
      `BT_OFFSET=${offset} cannot select a non-overlapping batch when BT_SAMPLE=${sampleLimit} exceeds half the ${ids.length}-security universe; lower BT_SAMPLE to at most ${Math.floor(ids.length / 2)}`,
    );
  }
  return Array.from({ length: sampleLimit }, (_, index) => ids[Math.floor(((index + 0.5) * ids.length) / sampleLimit)]);
}

/** A strategy version may not open a second concurrent lot in the same security. */
export function excludeActiveBacktestSecurities(picks, activeIds) {
  const active = activeIds instanceof Set ? activeIds : new Set(activeIds);
  return picks.filter((pick) => !active.has(pick.id));
}
