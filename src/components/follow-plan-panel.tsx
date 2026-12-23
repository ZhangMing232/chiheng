/** /today 逐票执行台的账户级摘要。逐票明细在信号表中展示，避免用户跨区对照。 */
import type { FollowPlan } from "@/lib/market/follow-plan";

export type FollowPlanResult = { plan: FollowPlan | null; why: string | null };

function yuan(n: number): string {
  return `¥${Math.round(n)}`;
}

export function FollowPlanPanel({ result }: { result: FollowPlanResult | null }) {
  const plan = result?.plan ?? null;
  if (!plan) {
    return (
      <div className="border border-line bg-surface px-4 py-3 text-[13px] text-muted">
        跟单方案不可用：{result?.why ?? "服务端没返回"}。逐票「执行条件」暂不能确认。
      </div>
    );
  }
  const budget = plan.budget;
  const modeBadge =
    plan.mode === "budget" && budget
      ? `预算模式 · 持仓 ${plan.openPositions}/${budget.maxOpenPositions} · 剩余名额 ${plan.slotsLeft ?? 0}`
      : "样本工厂模式 · 股数仅作示意";

  return (
    <section className="border border-line bg-surface px-3 py-2.5" aria-label="今日执行方案汇总">
      <div className="flex flex-wrap items-baseline gap-x-4 gap-y-1">
        <span className="px-num text-[12px] tracking-widest text-brand">执行方案汇总</span>
        <span className="px-num text-[12px] text-muted">{plan.date} · {modeBadge}</span>
        <span className="px-num text-[12px] text-fg">
          {plan.mode === "budget" ? "执行条件通过" : "条件通过 · 仓位示意"} {plan.executableCount} 只 · 拦截 {plan.blockedCount} 只
        </span>
        {plan.mode === "budget" && budget ? <span className="px-num text-[12px] text-muted">可用资金 {yuan(plan.remainingCapital ?? 0)} · 单笔上限 {yuan(budget.perTrade)}</span> : null}
        <span className="px-num text-[12px] text-muted">计划金额 {yuan(plan.totalAmount)} · 最大亏损合计 <b className="text-down">{yuan(plan.totalMaxLoss)}</b></span>
      </div>
      <p className="mt-1 text-[12px] leading-relaxed text-muted">
        {plan.mode === "budget"
          ? "逐票「执行条件通过」只表示该单符合当前账户预算和风控检查；总体动作还要结合上方“当前打法”，单票通过不覆盖全局建议。按触发条件执行，未触发不买，成交状态以真实账本为准。"
          : "当前未配置账户预算，股数和金额仅按示意仓位计算；「条件通过」只代表信号条件检查通过，不是你的账户可直接照做的仓位。总体动作还要结合上方“当前打法”。成交状态以真实账本为准。"}
      </p>
      {result?.why ? <p className="mt-1 text-[12px] text-warn">{result.why}</p> : null}
      {plan.notes.length > 0 ? <div className="mt-1 flex flex-col gap-1 text-[12px] leading-relaxed text-warn">{plan.notes.map((note) => <div key={note}>{note}</div>)}</div> : null}
      <details className="mt-1 text-[12px] text-muted">
        <summary className="cursor-pointer select-none">风控规则（{plan.rules.length} 条）</summary>
        <ul className="mt-1.5 list-disc space-y-1 pl-5 leading-relaxed">{plan.rules.map((rule) => <li key={rule}>{rule}</li>)}</ul>
      </details>
    </section>
  );
}
