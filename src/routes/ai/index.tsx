/**
 * 这个文件是干什么的：
 * 「概览」页（/ai）—— 小机的工作驾驶舱。AI 板块重整后的总部首页：
 * 总开关、状态灯、例行动作（原进化流水线/诊断/规则审批收编）、统一时间线、工单。
 *
 * 你需要知道的：
 * - 2026-11-14 重整：AI = 小机一个员工。旧「AI 控制中枢」（历史名）的区块全部收编：
 *   进化流水线/运行账本 → 例行动作 + 统一时间线；诊断报告 → 例行动作内；
 *   规则变更审批 → 例行动作内（它是例行的产物）。
 *   删掉的两个重复入口：跑一轮进化/诊断按钮（派活框取代）、自动进化独立开关
 *   （收编为例行区块内的子开关）。
 * - 两本账（ai-log 例行 + agent-jobs 派活）经 timeline.ts 合成一条时间线；
 *   原始文件不动——例行账仍是例行 prompt 的自我记忆。
 * - 总开关 off = 例行/派活/定时/工单执行/对话全停（record-journal 与
 *   agent-runner / agent-scheduler / askButler 四处读同一个开关文件）。
 */

import { useEffect, useState } from "react";
import { createFileRoute, useRouter } from "@tanstack/react-router";
import { Frame } from "@/components/screener/nav";
import { Table, thClass, Tag } from "@/components/terminal";
import { StateBlock } from "@/components/state-block";
import { CollapsibleSection } from "@/components/collapsible";
import { GlowPanel, Pipeline, type PipelineStage } from "@/components/ai-kit";
import { AISectionTabs, Section, type AIStatusPayload } from "@/components/ai-panels";
import { PixelHeader } from "@/components/pixel-header";
import {
  applyRuleChange,
  rejectRuleChange,
  runEvolve,
  runAgentDiagnose,
  decideAgentProposal,
  getAgentJobs,
  getAgentSchedules,
  getAIStatus,
  getAIUsage,
  getAgentDiagnosis,
  getAILog,
  getChallengers,
  getIndices,
  getPendingRuleChanges,
  getRecorder,
  getRuleChangeEffects,
  setAgentMasterSwitch,
  saveAIPrefs,
} from "@/lib/market/quotes.functions";
import { buildTimeline, type TimelineItem } from "@/lib/market/timeline";
import type { AILogEntry } from "@/lib/market/ai-log";
import type { AIUsageEntry } from "@/lib/market/ai-usage";
import type { AgentJob } from "@/lib/market/agent-jobs";
import type { AgentProposal } from "@/lib/market/agent-schedules";
import { CircleDashed } from "lucide-react";
import { formatShanghaiDateTime } from "@/lib/market/format";
import { shanghaiDate } from "@/lib/market/session";

const DAY = 86_400_000;

export const Route = createFileRoute("/ai/")({
  loader: async () => {
    const [ai, logRes, usageRes, jobsRes, schedRes, diagnosis, rulesRes, effectsRes, chalRes, recorder, indices] = await Promise.all([
      getAIStatus().catch((): AIStatusPayload => ({ allowed: false, configured: false, baseUrl: null, model: null, keyTail: null, autoEvolve: false, activeId: null, profiles: [], fallbackOrder: [] })),
      getAILog().catch((): { allowed: boolean; entries: AILogEntry[] } => ({ allowed: false, entries: [] })),
      getAIUsage().catch((): { allowed: false; entries: AIUsageEntry[]; stats: null } => ({ allowed: false, entries: [], stats: null })),
      getAgentJobs().catch(() => ({ allowed: false as const, master: { enabled: false, at: "", reason: "read-failed" as const }, jobs: [] as AgentJob[], budget: null })),
      getAgentSchedules().catch(() => ({ allowed: false as const, schedules: [], proposals: [] as AgentProposal[] })),
      getAgentDiagnosis().catch(() => null),
      getPendingRuleChanges().catch(() => ({ pending: [], log: [] })),
      getRuleChangeEffects().catch(() => ({ effects: [] as never[], why: "读不到" })),
      getChallengers().catch(() => ({ list: [] as { id: string; status: string }[], champions: {}, rule: null })),
      getRecorder().catch(() => ({ at: null as number | null, ok: true })),
      getIndices().catch(() => []),
    ]);
    return {
      ai,
      log: logRes.entries,
      usage: usageRes,
      master: jobsRes.master,
      jobs: jobsRes.jobs,
      budget: jobsRes.budget,
      schedules: schedRes.schedules,
      proposals: schedRes.proposals,
      diagnosis,
      rules: rulesRes,
      effects: effectsRes.effects,
      chal: chalRes.list,
      chalRule: chalRes.rule,
      recorder,
      indexCount: indices.length,
      serverNow: Date.now(),
    };
  },
  component: AIOverviewPage,
});

function AIOverviewPage() {
  const d = Route.useLoaderData();
  const router = useRouter();
  const [masterBusy, setMasterBusy] = useState(false);
  const [ruleBusy, setRuleBusy] = useState<string | null>(null);
  const [evolveBusy, setEvolveBusy] = useState<"evolve" | "diagnose" | null>(null);
  const [proposalBusy, setProposalBusy] = useState<string | null>(null);
  const [msg, setMsg] = useState<string | null>(null);
  const masterOn = d.master?.enabled === true;

  // 有任务在跑时保持刷新，让「进行中」状态自己更新；页面不可见时不轮询。
  const hasRunning = d.jobs.some((j) => j.status === "running");
  useEffect(() => {
    if (!hasRunning) return;
    const timer = window.setInterval(() => {
      if (document.visibilityState === "visible") void router.invalidate();
    }, 15_000);
    return () => window.clearInterval(timer);
  }, [hasRunning, router]);

  const toggleMaster = async (next: boolean) => {
    setMasterBusy(true);
    setMsg(null);
    try {
      const res = await setAgentMasterSwitch({ data: { enabled: next } });
      if (!res.ok) {
        setMsg(res.error ?? "总开关保存失败");
        return;
      }
      await router.invalidate();
    } catch (err) {
      setMsg(err instanceof Error ? err.message : "总开关保存失败");
    } finally {
      setMasterBusy(false);
    }
  };

  /** 例行子开关（原「自动进化」）：只在总开关开着时有效。 */
  const toggleRoutine = async (next: boolean) => {
    setMsg(null);
    try {
      const res = await saveAIPrefs({ data: { autoEvolve: next } });
      if (!res.ok) {
        setMsg(res.error ?? "保存失败");
        return;
      }
      await router.invalidate();
    } catch (err) {
      setMsg(err instanceof Error ? err.message : "保存失败");
    }
  };

  /** 批准/驳回一条工单。批准只是记状态，会生成派活草稿文本（去岗位页确认发送才算派）。 */
  const decideProposal = async (p: AgentProposal, decision: "approved" | "dismissed") => {
    setProposalBusy(p.id);
    setMsg(null);
    try {
      const res = await decideAgentProposal({ data: { id: p.id, decision } });
      if (!res.ok) {
        setMsg(res.error ?? "操作失败");
        return;
      }
      setMsg(decision === "approved"
        ? `已批准。派活草稿：「${p.suggestion || p.finding}」——去「岗位」页粘贴到派活框确认发送。`
        : "已驳回。");
      await router.invalidate();
    } catch (err) {
      setMsg(err instanceof Error ? err.message : "操作失败");
    } finally {
      setProposalBusy(null);
    }
  };

  /** 手动跑一轮完整进化（旧版入口补回；总开关 off 时由 server fn 直接拒）。 */
  const runEvolveOnce = async () => {
    setEvolveBusy("evolve");
    setMsg(null);
    try {
      const res = await runEvolve();
      const part = (label: string, r: { ok: boolean; proposed: number; error?: string }) =>
        `${label} ${r.ok ? `进 ${r.proposed} 个` : `没跑成（${r.error ?? "?"}）`}`;
      setMsg(`${part("因子层", res.factor)} · ${part("策略层", res.strategy)} · ${part("基因组层", res.genome)}`);
      await router.invalidate();
    } catch (err) {
      setMsg(err instanceof Error ? err.message : "运行失败");
    } finally {
      setEvolveBusy(null);
    }
  };

  /** 手动跑一轮全局诊断（旧版入口补回）。 */
  const runDiagnoseOnce = async () => {
    setEvolveBusy("diagnose");
    setMsg(null);
    try {
      const res = await runAgentDiagnose();
      setMsg(res.ok ? `诊断完成：${res.diagnosis?.summary ?? ""}` : `诊断失败（${res.error ?? "?"}）`);
      await router.invalidate();
    } catch (err) {
      setMsg(err instanceof Error ? err.message : "运行失败");
    } finally {
      setEvolveBusy(null);
    }
  };

  /** 批准/驳回一条例行产物（核心规则变更）。 */
  const decideRule = async (id: string, action: "apply" | "reject") => {
    setRuleBusy(id);
    setMsg(null);
    try {
      const res = action === "apply"
        ? await applyRuleChange({ data: { id } })
        : await rejectRuleChange({ data: { id } });
      setMsg(res.ok ? (action === "apply" ? "已批准，写入规则文件" : "已驳回") : (("error" in res && res.error) || "操作失败"));
      await router.invalidate();
    } catch (err) {
      setMsg(err instanceof Error ? err.message : "操作失败");
    } finally {
      setRuleBusy(null);
    }
  };

  // ── 真实计数 ──
  const todayIso = shanghaiDate(d.serverNow);
  const dayOf = (at: string) => {
    const timestamp = Date.parse(at);
    return Number.isFinite(timestamp) ? shanghaiDate(timestamp) : "";
  };
  // 统计用完整账本，页面表格仍只展示最新 20 条，避免 40 条截断后少算当天花费。
  const timeline = buildTimeline(d.log, d.jobs, d.usage.entries ?? [], d.log.length + d.jobs.length);
  const spentToday = timeline.filter((t) => dayOf(t.at) === todayIso && t.status !== "running").reduce((a, t) => a + (t.costCny ?? 0), 0);
  const spentMonth = timeline.filter((t) => dayOf(t.at).startsWith(todayIso.slice(0, 7)) && t.status !== "running").reduce((a, t) => a + (t.costCny ?? 0), 0);
  const running = d.chal.filter((c) => c.status === "running").length;
  const judged = d.chal.filter((c) => c.status !== "running").length;
  const pendingRules = d.rules.pending.filter((p) => p.status === "pending").length;
  const pendingProposals = d.proposals.filter((p) => p.status === "pending").length;
  const todayRoutine = d.log.filter((e) => dayOf(e.at) === todayIso && e.trigger === "auto");
  const routineStages: PipelineStage[] = [
    { icon: <CircleDashed size={16} />, step: "01", title: "诊断", desc: "读全部账本", metric: todayRoutine.some((e) => e.layer === "agent") ? "今日已跑" : "待今日 15:03", done: todayRoutine.some((e) => e.layer === "agent") },
    { icon: <CircleDashed size={16} />, step: "02", title: "因子层", desc: "提议新候选", metric: `${todayRoutine.filter((e) => e.layer === "factor").reduce((a, e) => a + e.proposed.length, 0)} 进`, done: todayRoutine.some((e) => e.layer === "factor") },
    { icon: <CircleDashed size={16} />, step: "03", title: "策略层", desc: "提名挑战者", metric: "每日例行动作", done: todayRoutine.some((e) => e.layer === "strategy") },
    { icon: <CircleDashed size={16} />, step: "04", title: "基因组层", desc: "产策略 spec", metric: "每日例行动作", done: todayRoutine.some((e) => e.layer === "genome") },
  ];
  const sevenDaysAgo = shanghaiDate(d.serverNow - 6 * DAY);
  const recent = (d.usage.entries ?? []).filter((e) => dayOf(e.at) >= sevenDaysAgo);
  const successRate = recent.length > 0 ? Math.round((recent.filter((e) => e.ok).length / recent.length) * 100) : null;
  const statusItems = [
    { label: "总开关", value: masterOn ? "在岗" : "已停用", detail: masterOn ? "AI 任务入口可用" : "各 AI 入口按设置停用", tone: masterOn ? "up" as const : "muted" as const },
    {
      label: "模型服务",
      value: !d.ai.configured ? "未配置" : recent.length === 0 ? "已配置·空闲" : `成功率 ${successRate}%`,
      detail: !d.ai.configured ? "没有启用中的接口档案" : recent.length === 0 ? "近 7 天没有调用记录" : `近 7 天 ${recent.length} 次调用`,
      tone: !d.ai.configured ? "warn" as const : recent.length === 0 ? "muted" as const : (successRate ?? 0) >= 50 ? "up" as const : "warn" as const,
    },
    { label: "例行动作", value: d.ai.autoEvolve ? "已开启" : "已关闭", detail: d.ai.autoEvolve ? "交易日 15:03 计划运行" : "这是独立开关，不代表系统故障", tone: d.ai.autoEvolve ? "up" as const : "muted" as const },
    { label: "记账心跳", value: d.recorder.at != null && d.serverNow - d.recorder.at < 5 * 60_000 ? "正常" : "需检查", detail: d.recorder.at ? `${Math.round((d.serverNow - d.recorder.at) / 60_000)} 分钟前` : "还没有心跳记录", tone: d.recorder.at != null && d.serverNow - d.recorder.at < 5 * 60_000 ? "up" as const : "warn" as const },
    { label: "行情数据", value: d.indexCount > 0 ? `${d.indexCount} 个指数` : "暂不可用", detail: d.indexCount > 0 ? "已读到指数数据" : "当前没有可用指数数据", tone: d.indexCount > 0 ? "up" as const : "warn" as const },
    { label: "挑战者档案", value: d.chal.length > 0 ? `${d.chal.length} 个` : "暂无", detail: "档案数量是研究状态，不作为运行健康判分", tone: "muted" as const },
  ];
  const sourceLabel = (s: TimelineItem["source"]): string => (s === "routine" ? "例行" : s === "manual" ? "手动" : "定时");
  const sourceTone = (s: TimelineItem["source"]): "brand" | "muted" | "warn" => (s === "routine" ? "muted" : s === "manual" ? "brand" : "warn");

  return (
    <Frame wide aside="AI · 小机" decorHeader={false}>
      <PixelHeader label="AGENT // HQ" meta="AI = 小机一个员工 · 例行 + 派活 + 对话，一本账" />
      <AISectionTabs />

      {/* 总开关：唯一开关 */}
      <div
        className={
          "mt-3 flex flex-wrap items-center gap-x-4 gap-y-2 rounded border px-4 py-3 " +
          (masterOn ? "border-ai-line bg-ai-soft" : "border-warn/50 bg-warn-soft")
        }
      >
        <label className="flex cursor-pointer items-center gap-2 text-sm font-medium text-fg">
          <input type="checkbox" checked={masterOn} disabled={masterBusy} onChange={(e) => void toggleMaster(e.target.checked)} className="size-4 accent-brand" />
          小机在岗
        </label>
        <span className="min-w-0 flex-1 text-[12px] text-muted">
          {masterOn
            ? "总开关开着：例行（交易日 15:03）、派活、定时任务、对话都可用。要单独停例行，用下面「例行动作」里的子开关。"
            : "总开关关了：例行 / 派活 / 定时 / 工单执行 / 对话全部停。清单、预算、账本原样保留，重开照旧。"}
        </span>
        {msg ? <span className="basis-full text-xs text-muted" role="status" aria-live="polite">{msg}</span> : null}
      </div>

      {/* 状态概览：运行状况、用户开关和研究档案分开展示，不再混成一个健康分。 */}
      <GlowPanel className="mt-3">
        <div className="flex flex-wrap items-center gap-x-6 gap-y-4 px-5 py-4">
          <div className="min-w-0 flex-1 basis-80">
            <div className="flex flex-wrap items-center gap-2">
              <p className="text-lg font-medium text-fg">运行状态</p>
              <Tag tone={masterOn ? "up" : "muted"}>{masterOn ? "小机在岗" : "小机已停用"}</Tag>
            </div>
            <div className="mt-3 grid grid-cols-2 gap-2 sm:grid-cols-3">
              {statusItems.map((item) => (
                <div key={item.label} title={item.detail} className="min-w-0 rounded border border-line bg-surface/60 px-2.5 py-2">
                  <p className="text-[11px] text-muted">{item.label}</p>
                  <div className="mt-1 flex flex-wrap items-center gap-1.5">
                    <Tag tone={item.tone}>{item.value}</Tag>
                  </div>
                  <p className="mt-1 text-[11px] leading-snug text-muted">{item.detail}</p>
                </div>
              ))}
            </div>
          </div>
          <div className="flex gap-6">
            <div className="text-center">
              <div className="text-xs text-muted">今日已花</div>
              <div className="text-2xl font-semibold tabular-nums text-ai">¥{spentToday.toFixed(2)}</div>
              <div className="text-[12px] text-muted">
                {d.budget
                  ? `今日 ¥${d.budget.perDayCny} 上限 · 本月 ¥${spentMonth.toFixed(2)} / ¥${d.budget.perMonthCny}`
                  : "预算未设"}
              </div>
            </div>
            <div className="text-center">
              <div className="text-xs text-muted">待你拍板</div>
              <div className={`text-2xl font-semibold tabular-nums ${pendingRules + pendingProposals > 0 ? "text-warn" : "text-fg"}`}>{pendingRules + pendingProposals}</div>
              <div className="text-[12px] text-muted">规则 {pendingRules} · 工单 {pendingProposals}</div>
            </div>
          </div>
        </div>
      </GlowPanel>

      {/* 例行动作（收编：流水线 + 诊断 + 规则审批 + 子开关） */}
      <Section
        id="ai-routine"
        title="例行动作（每日反思链条）"
        hint="小机每个交易日 15:03 的规定动作：诊断 → 因子层 → 策略层 → 基因组层。提议过闸由预登记判据说了算，小机无权修改。"
      >
        <div className="px-3.5 py-3">
          <div className="mb-3 flex flex-wrap items-center gap-x-4 gap-y-1.5">
            <label className="flex cursor-pointer items-center gap-1.5 text-xs text-muted">
              <input type="checkbox" checked={d.ai.autoEvolve} disabled={!masterOn} onChange={(e) => void toggleRoutine(e.target.checked)} className="accent-brand" />
              交易日 15:03 自动跑例行（子开关）
            </label>
            <span className="text-[12px] text-muted">判定数据：挑战者 {running} 在跑 / {judged} 已判</span>
            {/* 手动入口（重整时丢过，2026-11-15 补回）：总开关 off 时按钮禁用，server fn 另有硬闸。 */}
            <div className="ml-auto flex gap-2">
              <button
                type="button"
                disabled={!masterOn || !d.ai.configured || evolveBusy !== null}
                onClick={() => void runEvolveOnce()}
                className="rounded bg-brand px-2.5 py-1 text-[12px] font-medium text-white disabled:cursor-not-allowed disabled:opacity-40"
              >
                {evolveBusy === "evolve" ? "进化中…" : "跑一轮完整进化"}
              </button>
              <button
                type="button"
                disabled={!masterOn || !d.ai.configured || evolveBusy !== null}
                onClick={() => void runDiagnoseOnce()}
                className="rounded border border-brand px-2.5 py-1 text-[12px] font-medium text-brand disabled:cursor-not-allowed disabled:opacity-40"
              >
                {evolveBusy === "diagnose" ? "诊断中…" : "跑一轮全局诊断"}
              </button>
            </div>
          </div>
          {masterOn ? (
            <>
              <Pipeline stages={routineStages} />
              {todayRoutine.length === 0 ? (
                <p className="mt-2 text-[12px] text-muted">今天还没跑：交易日 15:03 收盘封印后自动触发；休市日不跑（数据没变，跑了也是白跑）。</p>
              ) : null}
            </>
          ) : (
            <StateBlock kind="empty" title="例行已随总开关停用" hint="打开顶部「小机在岗」恢复。" />
          )}
          {pendingRules > 0 ? (
            <div className="mt-3 rounded border border-warn bg-warn-soft px-3 py-2">
              <p className="text-xs font-medium text-warn">例行产物里有 {pendingRules} 条核心规则变更等你拍板</p>
              <div className="mt-2 flex flex-col gap-1.5">
                {d.rules.pending.filter((p) => p.status === "pending").map((p) => (
                  <div key={p.id} className="text-xs">
                    <div className="flex flex-wrap items-baseline justify-between gap-2">
                      <span className="text-warn">{p.key}：{p.from} → {p.to}</span>
                      <span className="text-[12px] text-muted">{formatShanghaiDateTime(p.at)}</span>
                    </div>
                    <p className="mt-0.5 text-muted">{p.why}</p>
                    <div className="mt-1 flex gap-2">
                      <button type="button" disabled={ruleBusy === p.id} onClick={() => void decideRule(p.id, "apply")} className="rounded-full border border-line bg-brand px-2.5 py-0.5 text-[12px] text-white disabled:opacity-40">批准</button>
                      <button type="button" disabled={ruleBusy === p.id} onClick={() => void decideRule(p.id, "reject")} className="rounded-full border border-line bg-surface px-2.5 py-0.5 text-[12px] text-muted disabled:opacity-40">驳回</button>
                    </div>
                  </div>
                ))}
              </div>
            </div>
          ) : null}
          {d.diagnosis ? (
            <CollapsibleSection
              className="mt-3 overflow-hidden rounded border border-line bg-surface-2"
              storageKey="ai-routine-diagnosis-2026-11"
              defaultOpen={false}
              headerClassName="border-b border-line px-3.5 py-2"
              header={
                <span className="text-xs">
                  <span className="font-medium">最近诊断报告</span>
                  <span className="ml-2 text-muted">{formatShanghaiDateTime(d.diagnosis.at)}</span>
                </span>
              }
            >
              <div className="px-3.5 py-2.5 text-xs leading-relaxed">
                <p className="text-up">总评：{d.diagnosis.summary || "—"}</p>
                <p className="mt-1 text-muted">因子层：{d.diagnosis.factorLayer || "—"}</p>
                <p className="mt-0.5 text-muted">策略层：{d.diagnosis.strategyLayer || "—"}</p>
                {d.diagnosis.suggestions.length > 0 ? (
                  <ul className="mt-1 list-disc space-y-0.5 pl-4 text-muted">
                    {d.diagnosis.suggestions.slice(0, 5).map((s: string, i: number) => <li key={i}>{s}</li>)}
                  </ul>
                ) : null}
              </div>
            </CollapsibleSection>
          ) : null}
          {/* 规则变更审计 + 回验结论（重整时 d.effects 拉了不渲染，2026-11-15 补回）。 */}
          {d.rules.log.length > 0 ? (
            <div className="mt-3 border-t border-line pt-2">
              <p className="mb-1 text-[12px] font-medium text-muted">
                最近规则变更审计
                <span className="ml-2 font-normal">· 右侧是改完之后的回验结论（观察期满才有）</span>
              </p>
              <ul className="flex flex-col gap-1 text-[12px] text-muted">
                {d.rules.log.slice(0, 8).map((a, i) => {
                  const fx = (d.effects as { at: string; key: string; verdict: string; reason: string; revertAdvice: string | null }[])
                    .filter((e) => e.at === a.at && e.key === a.key)[0];
                  const tone = fx?.verdict === "effective" ? "text-up" : fx?.verdict === "ineffective" ? "text-warn" : "text-muted";
                  const label = fx == null ? "还没回验"
                    : fx.verdict === "effective" ? "有效·保留"
                      : fx.verdict === "ineffective" ? "无效·建议回滚"
                        : fx.verdict === "pending" ? "观察中" : "样本不足";
                  return (
                    <li key={`${a.at}-${a.key}-${i}`} className="flex flex-wrap items-baseline gap-x-2 tabular-nums">
                      <span>{a.at.slice(0, 16).replace("T", " ")} · {a.mode === "auto" ? "自动" : a.mode === "approved" ? "人工批准" : "驳回"} · {a.key} {a.from}→{a.to}</span>
                      <span className={"shrink-0 font-medium " + tone} title={fx?.reason ?? ""}>[{label}]</span>
                      {fx?.revertAdvice ? <span className="text-[11px] text-muted">{fx.revertAdvice}</span> : null}
                    </li>
                  );
                })}
              </ul>
              <p className="mt-1.5 text-[11px] leading-relaxed text-muted">
                回验判据：改动后 ≥10 个交易日 + 前后各 ≥30 笔 + 差值超 ±0.3pp 噪声区才下结论。「无效」只给回滚建议，不会自动改回去。
              </p>
            </div>
          ) : null}
        </div>
      </Section>

      {/* 统一时间线（一本账） */}
      <Section
        id="ai-timeline"
        title="统一时间线（一本账）"
        hint={masterOn
          ? "例行四层 + 手动派活 + 定时任务按时间混排；徽章区分来源。花费两条口径（例行按 usage 回填、派活自带），实打实不加总虚数。"
          : "当前总开关已停用：以下是历史运行记录，不代表正在运行。"}
      >
        <div className="px-3.5 py-3">
          {!masterOn ? (
            <p role="status" className="mb-2 rounded border border-warn/50 bg-warn-soft px-3 py-2 text-[12px] leading-relaxed text-warn">
              当前已停用：例行 / 派活 / 定时 / 工单执行 / 对话全部停。下面的记录只是历史，不会继续执行。
            </p>
          ) : null}
          {timeline.length === 0 ? (
            <StateBlock kind="empty" title="还没有活动记录" hint="例行会在交易日 15:03 自动跑；想立刻看到它干活，去「岗位」页派个只读小任务。" />
          ) : (
            <Table className="data-table" caption="小机统一时间线：例行 + 派活 + 定时">
              <thead>
                <tr className="border-b border-line">
                  <th className={thClass()}>时间</th>
                  <th className={thClass()}>来源</th>
                  <th className={thClass()}>状态</th>
                  <th className={thClass()}>花费</th>
                  <th className={thClass("text-left")}>内容</th>
                  <th className={thClass("text-left")}>明细</th>
                </tr>
              </thead>
              <tbody>
                {timeline.slice(0, 20).map((t: TimelineItem, i) => (
                  <tr key={`${t.at}-${i}`} className="border-b border-line last:border-b-0">
                    <td data-l="时间" className="whitespace-nowrap px-2.5 py-1.5 text-[12px] text-muted">{formatShanghaiDateTime(t.at)}</td>
                    <td data-l="来源" className="px-2.5 py-1.5"><Tag tone={sourceTone(t.source)}>{sourceLabel(t.source)}</Tag></td>
                    <td data-l="状态" className={`px-2.5 py-1.5 text-[12px] ${t.status === "ok" ? "text-up" : t.status === "running" && masterOn ? "text-brand-text" : t.status === "running" ? "text-warn" : "text-down"}`}>
                      {t.status === "ok" ? "完成" : t.status === "running" ? (masterOn ? "进行中" : "已中断（总开关停用）") : t.status === "budget-killed" ? "超预算" : "失败"}
                    </td>
                    <td data-l="花费" className="px-2.5 py-1.5 font-mono text-[12px] text-fg">{t.costCny != null ? `¥${t.costCny.toFixed(2)}` : "—"}</td>
                    <td data-l="内容" className="max-w-[30ch] px-2.5 py-1.5 text-[12px] text-fg" title={t.title}>{t.title}</td>
                    <td data-l="明细" className="max-w-[36ch] truncate px-2.5 py-1.5 text-[12px] text-muted" title={t.detail ?? undefined}>{t.detail ?? "—"}</td>
                  </tr>
                ))}
              </tbody>
            </Table>
          )}
          <p className="mt-2 text-[12px] text-muted">要看单次调用的 token/模型/耗时流水，去「账目」页；要派新的活，去「岗位」页。</p>
        </div>
      </Section>

      {/* 工单收件箱 */}
      <Section
        id="ai-proposals-inbox"
        title="工单收件箱"
        hint="小机干活时「顺手发现」的问题：批准 = 转成派活草稿，你再去岗位页确认发送。驳回 = 否决。它自己没有动手入口。"
      >
        <div className="px-3.5 py-3">
          {d.proposals.length === 0 ? (
            <StateBlock kind="empty" title="没有工单" hint="小机发现问题时会写到这里等你拍板。" />
          ) : (
            <div className="flex flex-col gap-2">
              {[...d.proposals].reverse().slice(0, 8).map((p) => (
                <div key={p.id} className={`rounded border px-3 py-2 text-xs ${p.status === "pending" ? "border-warn bg-warn-soft" : "border-line bg-surface-2"}`}>
                  <div className="flex flex-wrap items-baseline justify-between gap-2">
                    <span className="text-[12px] text-muted">{formatShanghaiDateTime(p.at)}</span>
                    <Tag tone={p.status === "pending" ? "warn" : p.status === "approved" ? "up" : "muted"}>
                      {p.status === "pending" ? "待拍板" : p.status === "approved" ? "已批准（去岗位页发送）" : "已驳回"}
                    </Tag>
                  </div>
                  <p className="mt-1 leading-relaxed text-fg">{p.finding}</p>
                  {p.suggestion ? <p className="mt-0.5 text-muted">建议：{p.suggestion}</p> : null}
                  {p.status === "pending" ? (
                    <div className="mt-1.5 flex gap-2">
                      <button
                        type="button"
                        disabled={proposalBusy === p.id}
                        onClick={() => void decideProposal(p, "approved")}
                        className="rounded-full border border-line bg-brand px-2.5 py-0.5 text-[12px] text-white disabled:opacity-40"
                      >
                        批准（生成派活草稿）
                      </button>
                      <button
                        type="button"
                        disabled={proposalBusy === p.id}
                        onClick={() => void decideProposal(p, "dismissed")}
                        className="rounded-full border border-line bg-surface px-2.5 py-0.5 text-[12px] text-muted disabled:opacity-40"
                      >
                        驳回
                      </button>
                    </div>
                  ) : null}
                </div>
              ))}
            </div>
          )}
        </div>
      </Section>

      <p className="mt-3 px-1 text-[12px] leading-relaxed text-warn">
        边界不变：小机与例行链条都只有提议权，判决函数写死在代码里；核心阈值变更永远等人拍板。谁能改什么，见「法条」页。
      </p>
    </Frame>
  );
}
