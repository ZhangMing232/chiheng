/**
 * 策略基因组（/strategies/genome）：AI 提的策略候选 + 每套的回测判决。
 *
 * 这个页面为什么要有（2026-11-05）：
 * 之前 data/strategy-genome.json 和 data/strategy-verdicts.json **只有服务端在读**
 * ——策略闸靠前者决定停不停用某套策略，可「AI 到底在提什么、判得对不对」在界面上
 * 一个字都看不见。用户没法监督 AI 提了什么、判得对不对，这跟「AI 只有请求权」的
 * 前提是矛盾的：看不见就谈不上监督。因子页同理——因子过了 6 关之后有没有长成策略、
 * 那套策略判得怎么样，全是断的。
 *
 * 这一页露三件事：
 * 1. **候选清单**：AI 提的每套 spec（选股/排序/定价/持有/止损/目标）+ 状态
 *    （proposed 待判 / testing 判了样本不够 / promoted 站住 / rejected 判死）。
 * 2. **判决数字**：信噪比、超额、笔数、前后半段是否同向。门槛=白皮书 §4
 *    （聚类 |t|≥2 **且**前后同向）。逐笔 t 不作数——同一天平仓的票共享当天
 *    beta，逐笔 t 能虚高 5~7 倍（10-28 实测）。
 * 3. **它用了哪些因子**：因子→策略融合的溯源（seededFactors）。没这条线，
 *    「因子挖掘完融合」在界面上看不见。
 *
 * 纪律：
 * - 判决门槛写死在服务端（genome-verdict.ts），这一页只**显示**结果，不自己判。
 * - 读不到文件 → 空态带原因，不显示 0 套的假条目（还没提过是正常状态）。
 * - 这一页不改任何账、不下买卖建议。「站住」也只表示过闸门，不等于能上实盘。
 */

import { createFileRoute, useLoaderData } from "@tanstack/react-router";
import { Frame } from "@/components/screener/nav";
import { Panel, Stat, Tag } from "@/components/terminal";
import { SectionTabs } from "@/components/section-tabs";
import { BACKTEST_SUB_TABS } from "@/lib/ui/strategy-tabs";
import { StateBlock } from "@/components/state-block";
import { CollapsibleSection } from "@/components/collapsible";
import { getGenomeView } from "@/lib/market/quotes.functions";
import type { GenomeCandidate } from "@/lib/market/strategy-genome";
import type { BacktestVerdict } from "@/lib/market/strategy-gate";
import type { EvidenceReport, StrategyEvidence } from "@/lib/market/money-path-evidence";
import { FlaskConical, GitBranch, ShieldCheck, XCircle } from "lucide-react";
import { PixelHeader } from "@/components/pixel-header";
import { PixelSummary } from "@/components/pixel-summary";

export const Route = createFileRoute("/strategies/genome")({
  loader: async () => {
    return await getGenomeView().catch(() => ({
      candidates: [] as GenomeCandidate[],
      strategyVerdicts: {} as Record<string, BacktestVerdict>,
      evidence: null as EvidenceReport | null,
    }));
  },
  component: GenomePage,
});

/** 候选状态 → 展示用的中文 + 色调。状态机在 strategy-genome.ts（服务端）。 */
const STATUS_META: Record<string, { label: string; tone: "brand" | "up" | "down" | "warn" | "muted" }> = {
  proposed: { label: "待回测", tone: "brand" },
  testing: { label: "样本不够·继续攒", tone: "warn" },
  promoted: { label: "回测通过", tone: "up" },
  rejected: { label: "回测未过", tone: "down" },
  tombstone: { label: "已退役", tone: "muted" },
};

const PAPER_STATUS_META: Record<string, { label: string; tone: "brand" | "up" | "down" | "warn" | "muted" }> = {
  queued: { label: "等待名额", tone: "brand" },
  running: { label: "纸面验证中", tone: "warn" },
  qualified: { label: "相对超额通过·非盈利证明", tone: "up" },
  rejected: { label: "纸面验证未过", tone: "down" },
};

function GenomePage() {
  const { candidates, strategyVerdicts, evidence } = useLoaderData({ from: "/strategies/genome" });
  const judged = candidates.filter((c) => c.verdict != null).length;
  const promoted = candidates.filter((c) => c.status === "promoted").length;
  const stopped = candidates.filter((c) => c.status === "rejected" || c.status === "tombstone").length;
  const waiting = candidates.filter((c) => c.status === "proposed" || c.status === "testing").length;
  const waitingCandidates = candidates.filter((c) => c.status === "proposed" || c.status === "testing");
  const promotedCandidates = candidates.filter((c) => c.status === "promoted");
  const stoppedCandidates = candidates.filter((c) => c.status === "rejected" || c.status === "tombstone");
  const styles = Object.entries(strategyVerdicts);

  return (
    <Frame wide decorHeader={false}>
      <PixelHeader label="STRATEGY // GENOME" meta="参数与基因视图 · 变体判赢也未必有现役席位" />
      <PixelSummary
        label="STRATEGY // GENOME"
        note="变体判赢也未必有现役席位"
        stats={[
          { label: "候选", value: candidates?.length ?? null, tone: "brand", hero: true },
          { label: "策略判决", value: strategyVerdicts ? Object.keys(strategyVerdicts).length : null, hint: "套" },
        ]}
      />
      <SectionTabs tabs={BACKTEST_SUB_TABS} ariaLabel="回测审计" />
      <div className="flex flex-col gap-4">
        <Panel
          title="策略基因组"
          note="AI 提的每套策略都在这儿过一遍回测。判据写死在服务端：聚类 |t|≥2 且前后同向。"
          bodyClassName="px-3.5 py-3"
        >
          <div className="grid gap-3 sm:grid-cols-4">
            <Stat label="候选总数" value={candidates.length} />
            <Stat label="已判决" value={judged} />
            <Stat label="站住" value={promoted} tone={promoted > 0 ? "up" : "muted"} />
            <Stat label="未通过 / 退役" value={stopped} tone={stopped > 0 ? "down" : "muted"} />
          </div>
          {waiting > 0 ? (
            <p className="mt-3 text-[12px] text-muted">
              还有 {waiting} 套待判。判决在收盘封印后自动跑（每天一轮全池回测），判完写回本页。
            </p>
          ) : null}
        </Panel>

        <Panel title="策略候选生命周期" note="按回测阶段分组；纸面状态在通过回测的候选卡中单独标出" bodyClassName="px-3.5 py-3">
          {candidates.length === 0 ? (
            <StateBlock
              kind="empty"
              title="还没有策略候选"
              hint="AI 提的策略 spec 会出现在这儿（收盘后自动进化时产出）。没有候选是正常状态——还没提过，或者这轮全被近亲封禁拒了。"
            />
          ) : (
            <div className="space-y-3">
              <CandidateGroup
                title="待回测 / 样本积累中"
                hint="待跑判决，或目前样本不足；这些状态都还没有回测通过结论。"
                candidates={waitingCandidates}
              />
              <CandidateGroup
                title="回测通过 · 纸面阶段"
                hint="回测通过的候选会继续显示纸面验证状态；这仍不自动获得实盘或跟单许可。"
                candidates={promotedCandidates}
              />
              {stoppedCandidates.length > 0 ? (
                <CollapsibleSection
                  storageKey="ch-collapse-genome-stopped"
                  defaultOpen={false}
                  headerClassName="bg-surface-2"
                  header={
                    <>
                      <h3 className="text-sm font-medium">回测未通过 / 已退役</h3>
                      <p className="text-[12px] text-muted">
                        {stoppedCandidates.length} 套 · 未通过 {stoppedCandidates.filter((c) => c.status === "rejected").length} · 已退役 {stoppedCandidates.filter((c) => c.status === "tombstone").length}；历史判决保留
                      </p>
                    </>
                  }
                >
                  <div className="grid gap-3 p-2 md:grid-cols-2">
                    {stoppedCandidates.map((c) => <CandidateCard key={c.id} c={c} />)}
                  </div>
                </CollapsibleSection>
              ) : null}
            </div>
          )}
        </Panel>

        <Panel
          title="赚钱路径证据（Stage 1）"
          note="同一份全池回测再过 walk-forward / bootstrap / DSR / 参数邻域。t 过线只是入场券，不是能上真钱。"
          bodyClassName="px-3.5 py-3"
        >
          {!evidence ? (
            <StateBlock
              kind="empty"
              title="证据报告还没生成"
              hint="收盘判决跑完后会落 data/evidence-report.json。生成前这里不显示任何假数字。"
            />
          ) : (
            <>
              <div className="grid gap-3 sm:grid-cols-4">
                <Stat label="策略数" value={evidence.counts.total} />
                <Stat label="纸面候选" value={evidence.counts.paperCandidates} tone={evidence.counts.paperCandidates > 0 ? "up" : "muted"} />
                <Stat label="可上真钱" value={evidence.counts.actionable} tone={evidence.counts.actionable > 0 ? "up" : "warn"} />
                <Stat label="幸存者偏差" value={evidence.survivorshipAware ? "已校正" : "未校正"} tone={evidence.survivorshipAware ? "up" : "warn"} />
              </div>

              <div className="mt-3 grid gap-2 sm:grid-cols-2 lg:grid-cols-3">
                {Object.values(evidence.strategies)
                  .slice()
                  .sort((a, b) => Number(b.paperCandidate) - Number(a.paperCandidate) || (b.clusterT ?? -99) - (a.clusterT ?? -99))
                  .map((e) => (
                    <EvidenceCard key={e.key} e={e} sensitivity={evidence.sensitivity[e.key]?.fragile ?? null} />
                  ))}
              </div>

              <details className="mt-3 text-[12px] text-muted">
                <summary className="cursor-pointer select-none">口径限制与参数邻域（{evidence.limitations.length} 条限制）</summary>
                <ul className="mt-1.5 list-disc space-y-1 pl-5 leading-relaxed">
                  {evidence.limitations.map((x) => (
                    <li key={x}>{x}</li>
                  ))}
                </ul>
                {Object.entries(evidence.sensitivity).length > 0 ? (
                  <div className="mt-2 border-t border-line pt-2">
                    {Object.entries(evidence.sensitivity).map(([key, s]) => (
                      <div key={key} className="tabular-nums">
                        {key}：{s == null ? "邻点不足，不算" : s.fragile ? `悬崖（${s.min.toFixed(2)}pp ~ ${s.max.toFixed(2)}pp）` : `平台（${s.min.toFixed(2)}pp ~ ${s.max.toFixed(2)}pp）`}
                      </div>
                    ))}
                  </div>
                ) : null}
              </details>
            </>
          )}
        </Panel>

        <Panel
          title="现役与历史策略的全池判决"
          note="同一套回测跑出来的聚类稳健 t。|t|≤-2 的会被闸门停用。"
          bodyClassName="px-3.5 py-3"
        >
          {styles.length === 0 ? (
            <StateBlock
              kind="empty"
              title="还没有全池判决"
              hint="判决每天收盘后自动刷新一次（全池 2646 只回测）。第一轮跑完这里就有数了。"
            />
          ) : (
            <div className="grid gap-2 sm:grid-cols-2 lg:grid-cols-3">
              {styles
                .slice()
                .sort((a, b) => a[1].clusterT - b[1].clusterT)
                .map(([key, v]) => (
                  <div key={key} className="rounded-lg border border-line bg-surface px-2.5 py-2 text-xs">
                    <div className="flex items-center justify-between gap-2">
                      <span className="truncate font-medium">{key}</span>
                      <span className={`tabular-nums ${v.clusterT <= -2 ? "text-down" : v.clusterT >= 2 ? "text-up" : "text-muted"}`}>
                        t={v.clusterT >= 0 ? "+" : ""}
                        {v.clusterT.toFixed(2)}
                      </span>
                    </div>
                    <div className="mt-1 flex items-center justify-between text-[12px] text-muted">
                      <span className="tabular-nums">超额 {(v.excess * 100).toFixed(2)}pp</span>
                      <span className="tabular-nums">
                        {v.n} 笔 / {v.days} 天
                      </span>
                    </div>
                  </div>
                ))}
            </div>
          )}
        </Panel>
      </div>
    </Frame>
  );
}

function CandidateGroup({
  title,
  hint,
  candidates,
}: {
  title: string;
  hint: string;
  candidates: GenomeCandidate[];
}) {
  if (candidates.length === 0) return null;
  return (
    <section className="rounded-lg border border-line bg-surface-2/40 p-2.5">
      <header className="mb-2 px-1">
        <h3 className="text-sm font-medium">{title} <span className="tabular-nums text-muted">{candidates.length}</span></h3>
        <p className="mt-0.5 text-[12px] leading-relaxed text-muted">{hint}</p>
      </header>
      <div className="grid gap-3 md:grid-cols-2">
        {candidates.map((candidate) => <CandidateCard key={candidate.id} c={candidate} />)}
      </div>
    </section>
  );
}

function EvidenceCard({ e, sensitivity }: { e: StrategyEvidence; sensitivity: boolean | null }) {
  const tone =
    e.grade === "纸面候选"
      ? ("up" as const)
      : e.grade === "证伪"
        ? ("down" as const)
        : e.grade === "样本不足"
          ? ("muted" as const)
          : ("warn" as const);
  const pp = (x: number | null) => (x == null ? "—" : `${x >= 0 ? "+" : ""}${x.toFixed(2)}pp`);
  const pct = (x: number | null) => (x == null ? "—" : `${(x * 100).toFixed(0)}%`);
  return (
    <div className="rounded-lg border border-line bg-surface px-2.5 py-2 text-xs">
      <div className="flex items-center justify-between gap-2">
        <span className="truncate font-medium">{e.key}</span>
        <Tag tone={tone}>{e.grade}</Tag>
      </div>
      <div className="mt-1.5 grid grid-cols-2 gap-x-3 gap-y-1 text-[12px]">
        <div className="text-muted">
          t <span className="tabular-nums text-fg">{e.clusterT == null ? "—" : e.clusterT.toFixed(2)}</span>
        </div>
        <div className="text-muted">
          超额 <span className="tabular-nums text-fg">{pp(e.excessPp)}</span>
        </div>
        <div className="text-muted">
          窗口盈利 <span className="tabular-nums text-fg">{pct(e.walkForward?.consistencyRate ?? null)}</span>
        </div>
        <div className="text-muted">
          P(夏普&gt;0) <span className="tabular-nums text-fg">{pct(e.bootstrap?.probPositive ?? null)}</span>
        </div>
        <div className="text-muted">
          DSR <span className="tabular-nums text-fg">{e.dsr == null ? "—" : e.dsr.dsr.toFixed(2)}</span>
        </div>
        <div className="text-muted">
          邻域 <span className={sensitivity === true ? "text-down" : "text-fg"}>{sensitivity == null ? "—" : sensitivity ? "悬崖" : "平台"}</span>
        </div>
      </div>
      <p className="mt-1.5 text-[12px] leading-relaxed text-muted">
        {e.n} 笔 / {e.days} 天 · {e.note}
      </p>
      {e.blockers.length > 0 ? (
        <p className="mt-1 text-[11px] leading-relaxed text-warn" title={e.blockers.join("；")}>
          卡点：{e.blockers.slice(0, 2).join("；")}
        </p>
      ) : null}
    </div>
  );
}

function CandidateCard({ c }: { c: GenomeCandidate }) {
  const meta = STATUS_META[c.status] ?? { label: c.status, tone: "muted" as const };
  const v = c.verdict;
  const seeded = c.seededFactors;
  // P1-3 修误导标签：promoted 只表示过了白皮书 §4 两道关（|t|≥2 且前后同向），
  // 但闸门不卡超额符号——超额为负时它是「稳定输家」，标签写「站住了」会误导成可用。
  // 这里只改**显示文案**，不改成判决口径（改判据需单独拍板）。
  const reversed = c.status === "promoted" && v != null && v.excessPp != null && v.excessPp < 0;
  const statusLabel = reversed ? "反向·不可用" : meta.label;
  const statusTone = reversed ? ("warn" as const) : meta.tone;
  return (
    <div className="rounded-lg border border-line bg-surface px-3 py-2.5 text-xs">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2">
          <span className="text-sm font-medium">{c.name}</span>
          <span className="text-[12px] text-muted tabular-nums">{c.id}</span>
          <Tag tone={statusTone}>{statusLabel}</Tag>
        </div>
        <span className="text-[12px] text-muted">{c.since}</span>
      </div>

      <div className="mt-2 space-y-1 text-[12px]">
        <div className="flex gap-2">
          <span className="w-10 shrink-0 text-muted">选股</span>
          <span className="font-mono text-[12px] leading-relaxed">{c.select.join(" 且 ")}</span>
        </div>
        <div className="flex gap-2">
          <span className="w-10 shrink-0 text-muted">排序</span>
          <span className="font-mono text-[12px]">{c.rankBy}</span>
        </div>
        <div className="flex gap-2">
          <span className="w-10 shrink-0 text-muted">定价</span>
          <span className="font-mono text-[12px]">{c.pricing.shape}</span>
          <span className="text-muted">持有 {c.holdDays} 天 · 止损 {c.stopPct}% · 目标 {c.targetPct}%</span>
        </div>
      </div>

      {seeded && seeded.factorIds.length > 0 ? (
        <div className="mt-2 flex items-center gap-1.5 text-[12px]">
          <GitBranch size={12} className="text-brand" />
          <span className="text-muted">融合自因子</span>
          <span className="font-mono">{seeded.factorIds.join("、")}</span>
          <span className="text-muted">（{seeded.how === "fusion" ? "代码直接熔的" : "AI 声明用的"}）</span>
        </div>
      ) : null}

      {v ? (
        <div className="mt-2 rounded-lg border border-line bg-surface-2 px-2.5 py-2">
          <div className="flex items-center gap-1.5 text-[12px] font-medium">
            <FlaskConical size={12} className="text-brand" />
            全池回测判决
          </div>
          <div className="mt-1.5 grid grid-cols-2 gap-x-4 gap-y-1 text-[12px] sm:grid-cols-4">
            <div>
              <span className="text-muted">信噪比 </span>
              <span className={`tabular-nums ${v.clusteredT != null && Math.abs(v.clusteredT) >= 2 ? "text-up" : "text-muted"}`}>
                {v.clusteredT == null ? "算不出来" : v.clusteredT.toFixed(2)}
              </span>
            </div>
            <div>
              <span className="text-muted">超额 </span>
              <span className="tabular-nums">{v.excessPp == null ? "?" : `${v.excessPp >= 0 ? "+" : ""}${v.excessPp.toFixed(2)}pp`}</span>
            </div>
            <div>
              <span className="text-muted">笔数 </span>
              <span className="tabular-nums">{v.trades}</span>
            </div>
            <div>
              <span className="text-muted">前后半段 </span>
              <span>{v.halvesSameSign == null ? "没算" : v.halvesSameSign ? "同向" : "翻脸"}</span>
            </div>
            <div>
              <span className="text-muted">胜率 </span>
              <span className="tabular-nums">{v.winRate == null ? "—" : `${(v.winRate * 100).toFixed(1)}%`}</span>
            </div>
            <div>
              <span className="text-muted">平均收益 </span>
              <span className="tabular-nums">{v.avgRetPct == null ? "—" : `${v.avgRetPct >= 0 ? "+" : ""}${v.avgRetPct.toFixed(2)}%`}</span>
            </div>
            <div>
              <span className="text-muted">跑赢基准 </span>
              <span className="tabular-nums">{v.beatRate == null ? "—" : `${(v.beatRate * 100).toFixed(1)}%`}</span>
            </div>
          </div>
          <p className="mt-1.5 text-[12px] text-muted">{v.reason}</p>
        </div>
      ) : null}

      {c.status === "promoted" || c.paperStatus ? (
        <div className="mt-2 rounded-lg border border-brand/30 bg-surface-2 px-2.5 py-2">
          <div className="flex flex-wrap items-center gap-2 text-[12px] font-medium">
            <FlaskConical size={12} className="text-brand" />
            <span>独立纸面验证</span>
            {c.paperStatus ? (
              <Tag tone={PAPER_STATUS_META[c.paperStatus]?.tone ?? "muted"}>
                {c.paperStatus === "queued" && c.paperStartedAt
                  ? "暂停新开·旧仓继续结算（如有）"
                  : PAPER_STATUS_META[c.paperStatus]?.label ?? c.paperStatus}
              </Tag>
            ) : (
              <Tag tone="brand">等待进入纸面队列</Tag>
            )}
            {c.paperStartedAt ? (
              <span className="ml-auto text-muted">
                {c.paperResumedAt ? `本轮恢复于 ${c.paperResumedAt.slice(0, 10)}` : `开始于 ${c.paperStartedAt.slice(0, 10)}`}
              </span>
            ) : null}
          </div>
          {c.paperVerdict ? (
            <>
              {/* 2026-12-18（WorkBuddy 语义审查）：qualified 只代表「相对基准超额」过闸，
                  不代表扣费后绝对盈利。正超额 + 负绝对收益时就明说，别让人误读成赚钱已验证。 */}
              {c.paperStatus === "qualified" && c.paperVerdict.avgRetPct != null && c.paperVerdict.avgRetPct <= 0 && (
                <p className="mt-1.5 text-[11px] leading-relaxed text-warn">
                  ⚠ 相对超额为正，但扣费后绝对收益为负——这是「亏得比基准少」，不是赚钱已验证；仅研究观察，不构成跟单许可。
                </p>
              )}
              <div className="mt-1.5 grid grid-cols-2 gap-x-4 gap-y-1 text-[12px] sm:grid-cols-4">
                <div>
                  <span className="text-muted">扣费后平均收益 </span>
                  <span className={`tabular-nums ${c.paperVerdict.avgRetPct == null ? "text-muted" : c.paperVerdict.avgRetPct > 0 ? "text-up" : "text-down"}`}>
                    {c.paperVerdict.avgRetPct == null ? "—" : `${c.paperVerdict.avgRetPct >= 0 ? "+" : ""}${c.paperVerdict.avgRetPct.toFixed(2)}%`}
                  </span>
                </div>
                <div>
                  <span className="text-muted">胜率 </span>
                  <span className="tabular-nums">{c.paperVerdict.winRate == null ? "—" : `${(c.paperVerdict.winRate * 100).toFixed(1)}%`}</span>
                </div>
                <div>
                  <span className="text-muted">跑赢沪深300 </span>
                  <span className="tabular-nums">{c.paperVerdict.beatRate == null ? "—" : `${(c.paperVerdict.beatRate * 100).toFixed(1)}%`}</span>
                </div>
                <div>
                  <span className="text-muted">相对超额 </span>
                  <span className={`tabular-nums ${c.paperVerdict.excessPp == null ? "text-muted" : c.paperVerdict.excessPp > 0 ? "text-up" : "text-down"}`}>
                    {c.paperVerdict.excessPp == null ? "—" : `${c.paperVerdict.excessPp >= 0 ? "+" : ""}${c.paperVerdict.excessPp.toFixed(2)}pp`}
                  </span>
                </div>
                <div><span className="text-muted">有效平仓 </span><span className="tabular-nums">{c.paperVerdict.trades} 笔 / {c.paperVerdict.exitDays ?? 0} 天</span></div>
                <div><span className="text-muted">聚类 t </span><span className="tabular-nums">{c.paperVerdict.clusteredT == null ? "—" : c.paperVerdict.clusteredT.toFixed(2)}</span></div>
                <div><span className="text-muted">前后半段 </span><span>{c.paperVerdict.halvesSameSign == null ? "没算" : c.paperVerdict.halvesSameSign ? "同向" : "翻脸"}</span></div>
              </div>
              <p className="mt-1.5 text-[11px] leading-relaxed text-muted">
                盈利看扣费后平均收益是否大于 0；跑赢基准看相对沪深300的笔数比例；超额是平均收益减去同期基准收益。三者含义不同。基准按开仓日与平仓日收盘价计算，股票可能盘中成交，开仓时点存在近似。
              </p>
              <p className="mt-1 text-[12px] text-muted">{c.paperVerdict.reason}</p>
            </>
          ) : (
            <p className="mt-1.5 text-[11px] text-muted">纸面样本尚未形成有效平仓判决。此阶段只记录观察结果，不代表实盘或跟单许可。</p>
          )}
        </div>
      ) : null}

      {c.failedGates && c.failedGates.length > 0 ? (
        <div className="mt-2 flex items-center gap-1.5 text-[12px] text-down">
          <XCircle size={12} />
          败于：{c.failedGates.join(" / ")}
        </div>
      ) : null}

      {c.status === "promoted" ? (
        reversed ? (
          <div className="mt-2 flex items-center gap-1.5 text-[12px] text-warn">
            <ShieldCheck size={12} />
            过了白皮书 §4 的两道关（|t|≥2 且前后同向），但**超额为负**——反向信号，不能进实盘，要单独拍板。
          </div>
        ) : (
          <div className="mt-2 flex items-center gap-1.5 text-[12px] text-up">
            <ShieldCheck size={12} />
            过了白皮书 §4 的两道关（|t|≥2 且前后同向）——但**还没进实盘**，要单独拍板。
          </div>
        )
      ) : null}

      {c.note ? <p className="mt-2 text-[12px] leading-relaxed text-muted">{c.note}</p> : null}
    </div>
  );
}
