/**
 * KDJ 与 MACD 计算（纯函数，无 IO）。
 *
 * 这是用户「低位企稳反转」信号的基础：周线选股、日线定买点都靠这两个指标的三态
 * （下跌 / 企稳拐头 / 介入穿破）。项目此前完全没有 MACD/KDJ，这里从零实现，
 * 参数按用户口径：
 *   - KDJ：(18, 3, 3)（也可切 27,9,3，参数可配）
 *   - MACD：(6, 13, 5) = EMA6、EMA13、DEA=EMA5(DIF)
 *
 * 所有计算只用 <= i 的数据，无前视。
 */

export type Bar = { date: string; c: number; h: number; l: number; o?: number };

export type KdjParams = { n: number; kSmooth: number; dSmooth: number };
export type MacdParams = { fast: number; slow: number; signal: number };

export const KDJ_DEFAULT: KdjParams = { n: 18, kSmooth: 3, dSmooth: 3 };
export const MACD_DEFAULT: MacdParams = { fast: 6, slow: 13, signal: 5 };

export type KdjPoint = { k: number; d: number; j: number };
export type MacdPoint = { dif: number; dea: number; hist: number }; // hist = 2*(dif-dea)，>0 红柱

/**
 * 列式存储的 KDJ/MACD 序列（省内存，供回测大批量票使用）。
 * 和上面的对象数组等价，只是把 k/d/j、dif/dea/hist 各存成一列 Float64Array，
 * 用 NaN 表示「数据不足」。回测里 1200 只票 × 750 根，对象数组会 OOM，
 * 列式存储把内存降到 ~1/6。
 */
export type KdjColumns = { k: Float64Array; d: Float64Array; j: Float64Array };
export type MacdColumns = { dif: Float64Array; dea: Float64Array; hist: Float64Array };

export function kdjColumns(bars: Bar[], p: KdjParams = KDJ_DEFAULT): KdjColumns {
  const n = bars.length;
  const k = new Float64Array(n).fill(NaN);
  const d = new Float64Array(n).fill(NaN);
  const j = new Float64Array(n).fill(NaN);
  if (p.n <= 0) return { k, d, j };
  let prevK = 50;
  let prevD = 50;
  for (let i = p.n - 1; i < n; i++) {
    let hi = -Infinity;
    let lo = Infinity;
    for (let t = i - p.n + 1; t <= i; t++) {
      if (bars[t].h > hi) hi = bars[t].h;
      if (bars[t].l < lo) lo = bars[t].l;
    }
    if (!(hi > lo)) {
      k[i] = prevK; d[i] = prevD; j[i] = 3 * prevK - 2 * prevD;
      continue;
    }
    const rsv = ((bars[i].c - lo) / (hi - lo)) * 100;
    const kk = prevK * (1 - 1 / p.kSmooth) + rsv * (1 / p.kSmooth);
    const dd = prevD * (1 - 1 / p.dSmooth) + kk * (1 / p.dSmooth);
    k[i] = kk; d[i] = dd; j[i] = 3 * kk - 2 * dd;
    prevK = kk; prevD = dd;
  }
  return { k, d, j };
}

export function macdColumns(bars: Bar[], p: MacdParams = MACD_DEFAULT): MacdColumns {
  const n = bars.length;
  const dif = new Float64Array(n).fill(NaN);
  const dea = new Float64Array(n).fill(NaN);
  const hist = new Float64Array(n).fill(NaN);
  const closes = bars.map((b) => b.c);
  const fast = ema(closes, p.fast);
  const slow = ema(closes, p.slow);
  for (let i = p.slow - 1; i < n; i++) {
    if (fast[i] != null && slow[i] != null) dif[i] = fast[i]! - slow[i]!;
  }
  const first = p.slow - 1;
  let prevDea = dif[first];
  dea[first] = prevDea;
  hist[first] = 2 * (dif[first] - prevDea);
  const k = 2 / (p.signal + 1);
  for (let i = first + 1; i < n; i++) {
    prevDea = (dif[i] - prevDea) * k + prevDea;
    dea[i] = prevDea;
    hist[i] = 2 * (dif[i] - prevDea);
  }
  return { dif, dea, hist };
}

/** EMA 序列（标准递推，首值用第一个数据点）。 */
export function ema(values: number[], period: number): (number | null)[] {
  const out: (number | null)[] = new Array(values.length).fill(null);
  if (period <= 0 || values.length === 0) return out;
  const k = 2 / (period + 1);
  out[0] = values[0];
  for (let i = 1; i < values.length; i++) {
    out[i] = (values[i] - out[i - 1]!) * k + out[i - 1]!;
  }
  return out;
}

/**
 * 计算 KDJ 序列。返回与 bars 等长，前 n-1 个点是 null（数据不足）。
 * 标准公式：RSV = (C - Ln) / (Hn - Ln) * 100；K = (1-1/kSmooth)*prevK + (1/kSmooth)*RSV
 * 初始 K/D 用 50。J = 3K - 2D。
 */
export function kdj(bars: Bar[], p: KdjParams = KDJ_DEFAULT): (KdjPoint | null)[] {
  const n = bars.length;
  const out: (KdjPoint | null)[] = new Array(n).fill(null);
  if (p.n <= 0) return out;
  let prevK = 50;
  let prevD = 50;
  for (let i = 0; i < n; i++) {
    if (i < p.n - 1) continue;
    let hi = -Infinity;
    let lo = Infinity;
    for (let j = i - p.n + 1; j <= i; j++) {
      if (bars[j].h > hi) hi = bars[j].h;
      if (bars[j].l < lo) lo = bars[j].l;
    }
    if (!(hi > lo)) {
      out[i] = { k: prevK, d: prevD, j: 3 * prevK - 2 * prevD };
      continue;
    }
    const rsv = ((bars[i].c - lo) / (hi - lo)) * 100;
    const k = prevK * (1 - 1 / p.kSmooth) + rsv * (1 / p.kSmooth);
    const d = prevD * (1 - 1 / p.dSmooth) + k * (1 / p.dSmooth);
    const j = 3 * k - 2 * d;
    out[i] = { k, d, j };
    prevK = k;
    prevD = d;
  }
  return out;
}

/**
 * 计算 MACD 序列。返回与 bars 等长，前 slow-1 个点是 null。
 * DIF = EMA(fast) - EMA(slow)；DEA = EMA(DIF, signal)；hist = 2*(DIF-DEA)。
 */
export function macd(bars: Bar[], p: MacdParams = MACD_DEFAULT): (MacdPoint | null)[] {
  const n = bars.length;
  const out: (MacdPoint | null)[] = new Array(n).fill(null);
  const closes = bars.map((b) => b.c);
  const fast = ema(closes, p.fast);
  const slow = ema(closes, p.slow);
  const dif: (number | null)[] = new Array(n).fill(null);
  for (let i = 0; i < n; i++) {
    // DIF 从 slow-1 根起才算（需要慢线站稳），与 KDJ 的「前 n-1 为空」口径一致。
    if (i < p.slow - 1) continue;
    if (fast[i] != null && slow[i] != null) dif[i] = fast[i]! - slow[i]!;
  }
  // DEA = EMA(dif, signal)，跳过 null 段（前面 slow-1 个点）
  const firstDif = dif.findIndex((d) => d != null);
  if (firstDif < 0) return out;
  const difVals = dif.slice(firstDif).map((d) => d!) as number[];
  const deaVals = ema(difVals, p.signal) as number[];
  for (let k = 0; k < deaVals.length; k++) {
    const i = firstDif + k;
    out[i] = { dif: dif[i]!, dea: deaVals[k]!, hist: 2 * (dif[i]! - deaVals[k]!) };
  }
  return out;
}

/**
 * 三态：下跌 / 企稳(拐头) / 介入(穿破)。用于周线选股与日线买点。
 *
 * 用户口径（2026-12-18 确认）：
 * - 下跌：KDJ 的 J 在 K、D 下方；MACD 的 DIF 在 DEA 下方（持续弱势）
 * - 企稳：拐头向上（连续 2 根上升，方案 B）——「拐头向上」本身即企稳，不要求还在下方
 * - 介入：J 上穿 K 且上穿 D；DIF 上穿 DEA 且红柱（hist>0 且前一根 <=0）
 */
export type SignalState = "下跌" | "企稳" | "介入";

export function kdjState(prev: KdjPoint | null, cur: KdjPoint | null, prev2: KdjPoint | null): SignalState {
  if (!cur || !prev) return "下跌";
  const turningUp = cur.j > prev.j && (prev2 == null || prev.j > prev2.j); // 连续2根上升
  const crossUp = cur.j >= cur.k && cur.j >= cur.d && prev.j < prev.k && prev.j < prev.d;
  if (crossUp) return "介入";
  if (turningUp) return "企稳";
  return "下跌";
}

export function macdState(prev: MacdPoint | null, cur: MacdPoint | null, prev2: MacdPoint | null): SignalState {
  if (!cur || !prev) return "下跌";
  const turningUp = cur.dif > prev.dif && (prev2 == null || prev.dif > prev2.dif);
  const crossUp = cur.dif >= cur.dea && prev.dif < prev.dea && cur.hist > 0 && prev.hist <= 0;
  if (crossUp) return "介入";
  if (turningUp) return "企稳";
  return "下跌";
}
