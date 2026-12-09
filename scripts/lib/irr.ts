/**
 * IRR 二分求解（2026-12-09 从 dca-plan.ts 抽出）——单一出处，测试直接钉这里。
 *
 * 口径：现金流 t 以**年**为单位（可分数），NPV = Σ amt/(1+r)^t，二分求 r 使 NPV=0。
 * 每月投入记负现金流、期末市值记正现金流（dcaStats 的用法）。
 *
 * 为什么要抽出来单测：dca-plan.test 原来钉的是 data/dca-plan.json 的**活数据**
 * （窗口逐月变长、价格每天动），注定漂红——第 23 轮独立 XIRR 复核的结论应该钉在
 * 算法上，不是钉在一份每天重算的输出上。固定现金流的期望值由独立实现复核
 * （Python 二分 + 一组可手算的二次方程精确解）。
 */
export function irr(flows: { t: number; amt: number }[]): number | null {
  const npv = (r: number) => flows.reduce((s, f) => s + f.amt / Math.pow(1 + r, f.t), 0);
  let lo = -0.999, hi = 2;
  if (npv(lo) * npv(hi) > 0) return null;
  for (let i = 0; i < 120; i++) {
    const mid = (lo + hi) / 2;
    if (npv(lo) * npv(mid) <= 0) hi = mid; else lo = mid;
  }
  return (lo + hi) / 2;
}
