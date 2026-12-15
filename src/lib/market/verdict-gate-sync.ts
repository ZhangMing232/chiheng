/**
 * 判决与闸门的唯一口径（任务书 005-②）：同一事实只有一个权威出处。
 *
 * 权威 = data/strategy-verdicts.json 的 clusterT/n/days；
 * gates 的 reason 必须由它派生，不许手工写死数字（旧 breakout reason 写 t=-2.35/691笔，
 * 而 verdicts 004 新口径是 t=-2.257/619笔——同一事实两个数，绩效归因会算错）。
 *
 * 纯函数，零 IO，单测钉死「gate 与 verdict 永远同数」。
 */

export type VerdictLike = { clusterT: number; n: number; days: number };
export type GateLike = { state: string; reason: string; since?: string };

/** 闸门 reason 的唯一生成器。所有写 gates 的地方都必须走这里。 */
export function gateReasonOf(style: string, v: VerdictLike, threshold: number): string {
  return `全池回测信噪比=${v.clusterT.toFixed(2)} ≤ ${threshold}（${v.n} 笔 / ${v.days} 天），策略无 alpha`;
}

/**
 * 检查 gates 与 verdicts 是否同数。
 * 返回不一致清单（仅 reason 数字部分；since/state 由闸门自己管，不在此比对）。
 */
export function gateVerdictDrift(
  gates: Record<string, GateLike>,
  verdicts: Record<string, VerdictLike>,
  threshold: number,
): { style: string; gateReason: string; expectedReason: string }[] {
  const out: { style: string; gateReason: string; expectedReason: string }[] = [];
  for (const [style, gate] of Object.entries(gates)) {
    const v = verdicts[style];
    if (!v) continue; // 没有 verdict 的 gate 由其他规则管（比如手工停用）
    const expected = gateReasonOf(style, v, threshold);
    if (gate.reason !== expected) out.push({ style, gateReason: gate.reason, expectedReason: expected });
  }
  return out;
}

/** 生成同步补丁：把 drift 的 reason 换成权威值，其余字段不变。 */
export function syncGateReasons(
  gates: Record<string, GateLike>,
  verdicts: Record<string, VerdictLike>,
  threshold: number,
): { gates: Record<string, GateLike>; changed: string[] } {
  const drift = gateVerdictDrift(gates, verdicts, threshold);
  const next = { ...gates };
  for (const d of drift) next[d.style] = { ...next[d.style], reason: d.expectedReason };
  return { gates: next, changed: drift.map((d) => d.style) };
}
