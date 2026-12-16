/**
 * 这个文件是干什么的：
 * /today 的「今日跟单方案」面板——把 09:26 审核通过的信号按账户预算换算成
 * 可执行清单：触发价、股数、金额、最大亏损、跟单标记、风控规则。
 *
 * 口径全部来自服务端 getFollowPlan（follow-plan.ts 纯函数），这里只负责画。
 * 未配置预算（样本工厂模式）时明确标出「股数按 1 手示意」，不假装已经账户化。
 */

import type { FollowPlan } from "@/lib/market/follow-plan";

export type FollowPlanResult = { plan: FollowPlan | null; why: string | null };

const th = "px-2 py-1.5 text-left text-[12px] font-medium text-muted whitespace-nowrap";
const td = "px-2 py-1.5 align-top text-[12px] whitespace-nowrap";

function yuan(n: number): string {
  return `¥${Math.round(n)}`;
}

export function FollowPlanPanel({ result }: { result: FollowPlanResult | null }) {
  const plan = result?.plan ?? null;
  if (!plan) {
    return (
      <div className="border border-line bg-surface px-4 py-3 text-[13px] text-muted">
        今日跟单方案读不到：{result?.why ?? "服务端没返回"}。
      </div>
    );
  }
  const budget = plan.budget;
  const modeBadge =
    plan.mode === "budget" && budget
      ? `预算模式 · 持仓 ${plan.openPositions}/${budget.maxOpenPositions} · 剩余名额 ${plan.slotsLeft ?? 0}`
      : "样本工厂模式（未配置预算）";
  return (
    <div className="border border-line bg-surface px-4 py-3">
      <div className="flex flex-wrap items-baseline gap-x-3 gap-y-1">
        <span className="px-num text-[12px] tracking-widest text-brand">FOLLOW PLAN // 今日跟单方案</span>
        <span className="px-num text-[12px] text-muted">{plan.date}</span>
        <span className={"px-num text-[12px] " + (plan.mode === "budget" ? "text-up" : "text-warn")}>{modeBadge}</span>
        <span className="px-num text-[12px] text-muted">
          可跟 {plan.executableCount}/{plan.orders.length} 只
        </span>
        {plan.mode === "budget" && budget ? (
          <>
            <span className="px-num text-[12px] text-muted">可用资金 {yuan(plan.remainingCapital ?? 0)}</span>
            <span className="px-num text-[12px] text-muted">单笔上限 {yuan(budget.perTrade)}</span>
          </>
        ) : null}
      </div>

      {result?.why ? <div className="mt-1.5 text-[12px] text-warn">{result.why}</div> : null}

      {plan.orders.length > 0 ? (
        <>
          <div className="mt-3 overflow-x-auto">
            <table className="px-tbl w-full min-w-[860px]">
              <thead>
                <tr className="border-b border-line">
                  <th className={th}>名称</th>
                  <th className={th}>策略</th>
                  <th className={th}>触发价</th>
                  <th className={th}>触发条件（09:25 竞价审核）</th>
                  <th className={th}>股数</th>
                  <th className={th}>金额</th>
                  <th className={th}>止损</th>
                  <th className={th}>最大亏损</th>
                  <th className={th}>跟单标记</th>
                  <th className={th}>状态</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-line">
                {plan.orders.map((o, i) => (
                  <tr key={`${o.code}-${i}`} className={o.allowed ? "" : "opacity-60"}>
                    <td className={td}>
                      <span className="font-medium text-fg">{o.name}</span>{" "}
                      <span className="px-code text-muted">{o.code}</span>
                    </td>
                    <td className={td}>{o.strategy}</td>
                    <td className={"px-num " + td}>
                      {o.entry.toFixed(2)}
                      {o.orderPrice != null && Math.abs(o.orderPrice - o.entry) > 0.005 ? (
                        <span className="text-muted">（挂 {o.orderPrice.toFixed(2)}）</span>
                      ) : null}
                    </td>
                    <td className="px-2 py-1.5 text-[12px] text-muted" title={o.trigger ?? ""}>
                      {(o.trigger ?? "竞价审核通过，09:30 前按竞价价挂限价单").slice(0, 40)}
                    </td>
                    <td className={"px-num " + td}>{o.allowed ? o.shares : "—"}</td>
                    <td className={"px-num " + td}>{o.allowed ? yuan(o.amount) : "—"}</td>
                    <td className={"px-num " + td}>{o.stop != null ? o.stop.toFixed(2) : "—"}</td>
                    <td className={"px-num text-down " + td}>{o.maxLoss != null ? yuan(o.maxLoss) : "—"}</td>
                    <td className={td}>{o.tag ?? "—"}</td>
                    <td className={"text-[12px] " + (o.allowed ? "px-num text-up" : "text-warn")}>
                      {o.allowed ? "可跟" : (o.blockReason ?? "被拦")}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          <div className="mt-2 flex flex-wrap gap-x-5 gap-y-1 border-t border-line pt-2 text-[12px]">
            <span className="px-num text-fg">
              本方案合计：{plan.executableCount} 只 · 金额 {yuan(plan.totalAmount)} · 最大亏损{" "}
              <b className="text-down">{yuan(plan.totalMaxLoss)}</b>
            </span>
            <span className="text-muted">
              触发：09:25 集合竞价出清后审核通过 → 09:30 前按触发价挂限价单；没触发不买。
            </span>
          </div>
        </>
      ) : (
        <div className="mt-2 text-[13px] text-muted">今天没有通过 09:26 竞价审核的可跟单信号。</div>
      )}

      {plan.notes.length > 0 ? (
        <div className="mt-2 flex flex-col gap-1 border-t border-line pt-2 text-[12px] leading-relaxed text-warn">
          {plan.notes.map((note) => (
            <div key={note}>{note}</div>
          ))}
        </div>
      ) : null}

      <details className="mt-2 text-[12px] text-muted">
        <summary className="cursor-pointer select-none">风控规则（{plan.rules.length} 条）</summary>
        <ul className="mt-1.5 list-disc space-y-1 pl-5 leading-relaxed">
          {plan.rules.map((rule) => (
            <li key={rule}>{rule}</li>
          ))}
        </ul>
      </details>
    </div>
  );
}
