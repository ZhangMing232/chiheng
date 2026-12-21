/**
 * 这个文件是干什么的：
 * 因子与策略的 AI 闭环面板（2026-10-13 从 /ai 页抽出，区块代码原样搬运）。
 *
 * 为什么抽出来：旧 /ai 页原本把「接口配置 + 进化控制台 + 用量监控」和
 * 「因子待验队列 + 决策者记分牌 + 挑战者提名」混在一页——后者是因子/策略的研究闭环，
 * 属于因子发掘页的领域。用户 2026-10-13 指出「AI 管理里面还有很多因子类或者其他功能的」。
 * 现在这一块独立成组件挂在因子发掘页，/ai 页只留 AI 接入本身。
 *
 * 数据与动作：serverFn 全部来自 quotes.functions（和原来一致），
 * 不依赖宿主页面 loader——挂到任何页面都不用改那边。
 */

import { useEffect, useState } from "react";
import { Link, useRouter } from "@tanstack/react-router";
import { Table, thClass } from "@/components/terminal";
import { StateBlock } from "@/components/state-block";
import { CollapsibleSection } from "@/components/collapsible";
import {
  getAIStatus,
  getChallengerSamples,
  getChallengers,
  getDecisionLedger,
  getFactorQueue,
  getServerJournal,
  getTombstones,
  runFactorAI,
  runStrategyAI,
} from "@/lib/market/quotes.functions";
import type { DecisionLedger } from "@/lib/market/decision-ledger";
import type { QueueEntry, QueuePayload } from "@/lib/market/factor-queue";
import type { Challenger } from "@/lib/market/challenger";
import type { TombstoneRecord } from "@/lib/market/factor-tombstones";
import { STYLES } from "@/lib/market/strategies";
import { MAX_POSITIONS_DEFAULT } from "@/lib/market/sizing";

/** 区块外壳（ai.tsx 的 Section 是页面私有组件，这里自带一份同款）。 */
function Section({ id, title, hint, children }: { id?: string; title: string; hint?: string; children: React.ReactNode }) {
  return (
    <section id={id} className="scroll-mt-24 overflow-hidden rounded border border-line bg-surface">
      <div className="border-b border-line px-3.5 py-2">
        <h2 className="text-sm font-medium">{title}</h2>
        {hint ? <p className="mt-0.5 text-[12px] leading-relaxed text-muted">{hint}</p> : null}
      </div>
      {children}
    </section>
  );
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

const QUEUE_STATUS: Record<QueueEntry["status"], { label: string; className: string }> = {
  pending: { label: "待开始验证", className: "text-fg" },
  tested: { label: "本轮未过·继续验证", className: "text-warn" },
  passed: { label: "已过 6 关", className: "text-up" },
  monitoring: { label: "观察中·有衰减迹象", className: "text-warn" },
  decayed: { label: "已衰减·停跑", className: "text-muted line-through" },
  tombstone: { label: "已淘汰", className: "text-muted line-through" },
};

const CHAL_STATUS: Record<Challenger["status"], { label: string; className: string }> = {
  running: { label: "在跑", className: "text-fg" },
  promoted: { label: "已转正", className: "text-up" },
  rejected: { label: "已淘汰", className: "text-down" },
  inconclusive: { label: "停跑·未分胜负", className: "text-muted" },
};

type Loader = {
  queue: QueuePayload;
  ai: { allowed: boolean; configured: boolean };
  chal: Challenger[];
  /** 在跑挑战者攒到的已平仓样本数（每侧目标数由运行时规则 minTrades 决定，见 challenger-rule.json），id → {n, target, champN}。 */
  samples: Record<string, { n: number; target: number; champN: number }>;
  ledger: { allowed: boolean; ledger: DecisionLedger | null };
  /** 各策略当前未平仓只数（策略池饱和度：满池时挑战者成交会被挤掉）。 */
  openByStyle: Record<string, number>;
  /** 因子死因档案（最近 100 条，新的在前）。 */
  tombstones: TombstoneRecord[];
};

/** 判决进度环：x/30，环满才够 Welch 双样本判决。两边（挑战者/冠军）各画一个。 */
function ProgressRing({ n, target, label }: { n: number; target: number; label: string }) {
  const pct = Math.min(1, n / target);
  const R = 8;
  const C = 2 * Math.PI * R;
  return (
    <span className="inline-flex items-center gap-1" title={`${label} ${n}/${target} 笔`}>
      <svg width="20" height="20" viewBox="0 0 20 20" aria-hidden className="-rotate-90">
        <circle cx="10" cy="10" r={R} fill="none" stroke="var(--color-surface-2)" strokeWidth="3" />
        <circle
          cx="10"
          cy="10"
          r={R}
          fill="none"
          stroke={pct >= 1 ? "var(--color-up)" : "var(--color-accent)"}
          strokeWidth="3"
          strokeDasharray={C}
          strokeDashoffset={C * (1 - pct)}
          strokeLinecap="round"
        />
      </svg>
      <span className="tabular-nums text-muted">
        {label} {n}/{target}
      </span>
    </span>
  );
}

/** 因子死因档案：每个被淘汰的因子留一行，点开看败在哪几关、当初为什么信它。
 *  可观测性原则——死因不摊开，「AI 在进化」就只是一句口号。 */
function DeathsArchive({ records }: { records: TombstoneRecord[] }) {
  const [open, setOpen] = useState(false);
  const shown = open ? records : records.slice(0, 3);
  return (
    <div className="border-t border-line px-3.5 py-2">
      <button
        type="button"
        onClick={() => setOpen((v) => !v)}
        className="flex w-full items-baseline justify-between gap-2 text-xs text-muted transition hover:text-fg"
        aria-expanded={open}
      >
        <span>
          死因档案 <span className="tabular-nums">{records.length}</span> 条
          <span className="ml-2 text-[12px] text-muted/70">败在哪几关、当初的经济逻辑，全留底</span>
        </span>
        <span className="shrink-0">{open ? "收起 ▲" : "展开 ▼"}</span>
      </button>
      <ul className="mt-1.5 space-y-1.5">
        {shown.map((r) => (
          <li key={`${r.id}-${r.diedAt}`} className="text-[12px] leading-relaxed">
            <span className="font-medium text-fg">{r.name}</span>
            <span className="ml-2 text-muted">
              {r.source === "ai" ? "AI 提" : "人工提"} · 跑 {r.runs} 轮 · 连败 {r.failCount}
              {r.failedGates.length ? ` · 败于 ${r.failedGates.join("/")}` : " · 衰减退役（非 6 关打死的）"}
            </span>
            <span className="mt-0.5 block text-muted">{r.note}</span>
            {r.rationale ? <span className="mt-0.5 block text-muted/70">当初的逻辑：{r.rationale}</span> : null}
          </li>
        ))}
      </ul>
    </div>
  );
}

/** 决策者记分牌（区块代码从 ai.tsx 原样搬来）。 */function LedgerSection({ ledger }: { ledger: Loader["ledger"] }) {
  if (!ledger.allowed) {
    return <p className="px-3.5 py-3 text-xs text-muted">只有主人账号能看记分牌。</p>;
  }
  const L = ledger.ledger;
  if (!L) {
    return (
      <div className="px-3.5 py-3">
        <StateBlock kind="empty" title="记分牌还没数据" hint="第一次因子判决 / 挑战者判决跑完后自动有。判定产物在 data/ 下，不在 git 里。" />
      </div>
    );
  }
  const col = (title: string, f: DecisionLedger["factors"]["ai"], c: DecisionLedger["challengers"]["ai"], deaths: number) => (
    <div className="bg-surface px-3.5 py-3">
      <div className="text-xs font-medium text-fg">{title}</div>
      <dl className="mt-2 space-y-1 text-xs text-muted">
        <div className="flex justify-between"><dt>因子提议</dt><dd className="text-fg">{f.proposed}</dd></div>
        <div className="flex justify-between"><dt>过 6 关</dt><dd className={f.passed > 0 ? "text-up" : "text-fg"}>{f.passed}{f.proposed > 0 ? `（${Math.round((f.passed / f.proposed) * 100)}%）` : ""}</dd></div>
        <div className="flex justify-between"><dt>在验</dt><dd className="text-fg">{f.pending}</dd></div>
        <div className="flex justify-between"><dt>淘汰/衰减</dt><dd className="text-down">{f.dead}{deaths > f.dead ? `（死因档案另记 ${deaths} 条）` : ""}</dd></div>
        <div className="mt-2 border-t border-line pt-2 flex justify-between"><dt>挑战者提名</dt><dd className="text-fg">{c.proposed}</dd></div>
        <div className="flex justify-between"><dt>已转正</dt><dd className={c.promoted > 0 ? "text-up" : "text-fg"}>{c.promoted}</dd></div>
        <div className="flex justify-between"><dt>已淘汰 / 未决</dt><dd className="text-fg">{c.rejected} / {c.inconclusive}</dd></div>
      </dl>
    </div>
  );
  return (
    <div className="grid gap-px bg-line sm:grid-cols-2">
      {col("AI 提议", L.factors.ai, L.challengers.ai, L.tombstones.ai)}
      {col("人工登记", L.factors.manual, L.challengers.manual, L.tombstones.manual)}
    </div>
  );
}

/** 因子状态分组共用的表头。 */
function QueueHead() {
  return (
    <thead>
      <tr className="border-b border-line">
        <th className={thClass()}>状态</th>
        <th className={thClass("text-left")}>因子</th>
        <th className={thClass()}>方向</th>
        <th className={thClass("text-left")}>表达式</th>
        <th className={thClass("text-left")}>经济逻辑</th>
        <th className={thClass()}>跑过/失败</th>
        <th className={thClass()}>运气线 DSR</th>
        <th className={thClass()}>IC / ICIR</th>
      </tr>
    </thead>
  );
}

/** 因子状态表格的一行。 */
function QueueRow({ e }: { e: QueueEntry }) {
  const st = QUEUE_STATUS[e.status] ?? { label: String(e.status), className: "text-muted" };
  return (
    <tr key={e.id} className="border-b border-line last:border-b-0">
      <td data-l="状态" className={`px-2.5 py-1.5 ${st.className}`}>{st.label}</td>
      <td data-l="因子" className="px-2.5 py-1.5 text-left">
        <span className="font-medium">{e.name}</span>
        <span className="ml-1.5 text-[12px] text-muted">{e.id}</span>
        {e.note ? <span className="ml-1.5 text-[12px] text-muted">（{e.note}）</span> : null}
      </td>
      <td data-l="方向" className="px-2.5 py-1.5">{e.direction > 0 ? "正向" : "反向"}</td>
      <td data-l="表达式" className="px-2.5 py-1.5 font-mono text-[12px] text-muted">{e.expr}</td>
      <td data-l="经济逻辑" className="max-w-[36ch] px-2.5 py-1.5 text-[12px] leading-relaxed text-muted">{e.rationale}</td>
      <td data-l="跑过/失败" className="px-2.5 py-1.5 text-[12px] text-muted">{e.runs} 次{e.failCount > 0 ? ` · 连续失败 ${e.failCount}` : ""}</td>
      <td data-l="运气线 DSR" className="px-2.5 py-1.5 text-[12px]" title="试 N 个因子时运气最好的显著性基准线：per-period 夏普高过这条线=不像是搜出来的。只展示，不改 6 关判决。">
        {e.lastDsr ? (
          <span className={e.lastDsr.survives ? "text-emerald-500" : "text-amber-500"}>
            {(e.lastDsr.value * 100).toFixed(0)}%{e.lastDsr.survives ? " ✓" : ""}
            <span className="ml-1 text-muted">线 {(e.lastDsr.expectedMax * 100).toFixed(0)}% · N={e.lastDsr.nTrials}</span>
          </span>
        ) : (
          <span className="text-muted">—</span>
        )}
      </td>
      <td data-l="IC / ICIR" className="px-2.5 py-1.5 text-[12px]" title="逐日横截面「因子值 vs 未来超额」的 Spearman 秩相关：IC=均值，ICIR=均值/标准差（日频）。读数按原始方向存，对照「方向」列看正负。只展示，不改 6 关判决。">
        {e.lastIc && e.lastIc.mean != null ? (
          <span>
            <span className={e.lastIc.mean * e.direction > 0 ? "text-emerald-500" : "text-amber-500"}>
              IC {e.lastIc.mean >= 0 ? "+" : ""}
              {e.lastIc.mean.toFixed(3)}
            </span>
            {e.lastIc.icir != null ? (
              <span className="ml-1 text-muted">ICIR {e.lastIc.icir >= 0 ? "+" : ""}{e.lastIc.icir.toFixed(2)}</span>
            ) : null}
            <span className="ml-1 text-muted">{e.lastIc.days} 天</span>
          </span>
        ) : (
          <span className="text-muted">{e.lastIc ? "样本不足" : "—"}</span>
        )}
      </td>
    </tr>
  );
}

function QueueGroup({
  title,
  hint,
  entries,
}: {
  title: string;
  hint: string;
  entries: QueueEntry[];
}) {
  if (entries.length === 0) return null;
  return (
    <section className="overflow-hidden rounded border border-line bg-surface">
      <header className="border-b border-line px-3 py-2">
        <h3 className="text-xs font-medium">{title} <span className="tabular-nums text-muted">{entries.length}</span></h3>
        <p className="mt-0.5 text-[12px] leading-relaxed text-muted">{hint}</p>
      </header>
      <Table className="data-table" caption={`${title}因子列表`}>
        <QueueHead />
        <tbody>{[...entries].reverse().map((entry) => <QueueRow key={entry.id} e={entry} />)}</tbody>
      </Table>
    </section>
  );
}

/** 因子 + 策略两层 AI 闭环（队列 / 记分牌 / 挑战者）。挂在因子发掘页。 */
export function FactorLoopPanels() {
  const router = useRouter();
  const [data, setData] = useState<Loader | null>(null);
  const [factorMsg, setFactorMsg] = useState<string | null>(null);
  const [stratMsg, setStratMsg] = useState<string | null>(null);
  const [busy, setBusy] = useState<"factor" | "strategy" | null>(null);

  useEffect(() => {
    let alive = true;
    void (async () => {
      const [queue, chalRes, samplesRes, ledgerRes, aiRes, journal, tombstones] = await Promise.all([
        getFactorQueue().catch((e: unknown): QueuePayload => ({ entries: [], missing: messageOf(e) })),
        getChallengers().then((res) => res.list).catch((): Challenger[] => []),
        getChallengerSamples().catch((): Loader["samples"] => ({})),
        getDecisionLedger().catch((): Loader["ledger"] => ({ allowed: false, ledger: null })),
        getAIStatus().catch(() => ({ allowed: false, configured: false })),
        getServerJournal().catch(() => ({ days: [], personal: false, why: null })),
        getTombstones().catch((): TombstoneRecord[] => []),
      ]);
      if (!alive) return;
      // 策略池饱和度：每套策略未平仓只数（池满 = 挑战者今天大概率挤不进成交）。
      const openByStyle: Record<string, number> = {};
      for (const day of journal.days) {
        for (const trade of day.trades) {
          if (trade.exit == null) {
            const style = trade.style ?? "other";
            openByStyle[style] = (openByStyle[style] ?? 0) + 1;
          }
        }
      }
      setData({ queue, chal: chalRes, samples: samplesRes, ledger: ledgerRes, ai: { allowed: aiRes.allowed, configured: aiRes.configured }, openByStyle, tombstones });
    })();
    return () => {
      alive = false;
    };
  }, []);

  if (!data) return <StateBlock kind="loading" title="正在读闭环数据" hint="队列、挑战者、记分牌" />;
  const { queue, chal, samples, ledger, ai, openByStyle, tombstones } = data;

  const waitingEntries = queue.entries.filter((e) => e.status === "pending" || e.status === "tested");
  const passedEntries = queue.entries.filter((e) => e.status === "passed");
  const monitoringEntries = queue.entries.filter((e) => e.status === "monitoring");
  const decayedEntries = queue.entries.filter((e) => e.status === "decayed");
  const tombstoneEntries = queue.entries.filter((e) => e.status === "tombstone");
  const stoppedCount = decayedEntries.length + tombstoneEntries.length;

  const runFactor = async () => {
    setBusy("factor");
    setFactorMsg(null);
    try {
      const res = await runFactorAI();
      setFactorMsg(
        res.ok
          ? `本轮提议 ${res.proposed} 个进队列` +
              (res.rejected > 0 ? `，拒了 ${res.rejected} 个（${res.rejectReasons.slice(0, 2).join("；")}${res.rejectReasons.length > 2 ? "…" : ""}）` : "") +
              "。收盘后记账进程会自动跑 6 关判决（等不及也可以手动 BT_FACTOR=1）。"
          : `没跑成：${res.error ?? "未知原因"}`,
      );
      await router.invalidate();
    } catch (err) {
      setFactorMsg(err instanceof Error ? err.message : "运行失败");
    } finally {
      setBusy(null);
    }
  };

  const runStrategy = async () => {
    setBusy("strategy");
    setStratMsg(null);
    try {
      const res = await runStrategyAI();
      setStratMsg(
        res.ok
          ? `本轮提名 ${res.proposed} 个挑战者` +
              (res.rejected > 0 ? `，拒了 ${res.rejected} 个（${res.rejectReasons.slice(0, 2).join("；")}${res.rejectReasons.length > 2 ? "…" : ""}）` : "") +
              "。记账进程当天开始并行攒样本（每策略每天限 1 只）。"
          : `没跑成：${res.error ?? "未知原因"}`,
      );
      await router.invalidate();
    } catch (err) {
      setStratMsg(err instanceof Error ? err.message : "运行失败");
    } finally {
      setBusy(null);
    }
  };

  const styleName = (id: string) => STYLES.find((s) => s.id === id)?.name ?? id;
  const runningCount = chal.filter((c) => c.status === "running" || c.status === "promoted").length;

  return (
    <div className="space-y-3">
      <Section
        title="决策者记分牌"
        hint="同一个问题用记账回答：AI 做的决策到底行不行。因子层看 6 关过关率，策略层看挑战者转正率，两列对照——AI 列长期难看就该怀疑闭环，不该怀疑判据。数据缺哪边就空哪边，不补 0 冒充。"
      >
        <LedgerSection ledger={ledger} />
        {tombstones.length > 0 ? <DeathsArchive records={tombstones} /> : null}
      </Section>

      <Section
        id="ai-queue"
        title="因子生命周期"
        hint="先看验证阶段，再看通过和衰减状态。通过 6 关只代表统计检验过关，不等于策略已验证或可以跟单。"
      >
        <div className="border-b border-line px-3.5 py-2">
          {ai.allowed ? (
            <div className="flex items-center gap-2">
              <button
                type="button"
                disabled={busy !== null || !ai.configured}
                onClick={() => void runFactor()}
                className="shrink-0 rounded border border-brand px-2.5 py-1 text-xs font-medium text-brand transition hover:bg-brand hover:text-white disabled:cursor-not-allowed disabled:opacity-40"
              >
                {busy === "factor" ? "AI 思考中…" : "让 AI 提议一轮新因子"}
              </button>
              {factorMsg ? <span className="min-w-0 text-xs text-muted">{factorMsg}</span> : null}
            </div>
          ) : (
            <p className="text-xs text-muted">主人账号登录后可运行 AI 闭环。</p>
          )}
        </div>
        <div className="space-y-3 px-3.5 py-3">
          <div className="grid gap-px overflow-hidden rounded border border-line bg-line sm:grid-cols-2 xl:grid-cols-4">
            {[
              { label: "验证中", count: waitingEntries.length, hint: "待开始 / 本轮未过" },
              { label: "通过六关", count: passedEntries.length, hint: "统计检验通过" },
              { label: "衰减观察", count: monitoringEntries.length, hint: "仍在观察，已有衰减迹象" },
              { label: "已停止", count: stoppedCount, hint: `衰减停跑 ${decayedEntries.length} · 连续未过淘汰 ${tombstoneEntries.length}` },
            ].map((item) => (
              <div key={item.label} className="bg-surface px-3 py-2">
                <div className="text-[12px] text-muted">{item.label}</div>
                <div className="mt-0.5 text-lg font-medium tabular-nums">{item.count}</div>
                <div className="text-[11px] leading-relaxed text-muted">{item.hint}</div>
              </div>
            ))}
          </div>

          <QueueGroup
            title="待完成验证"
            hint="待开始的因子和本轮未过但还没达到连续淘汰条件的因子。"
            entries={waitingEntries}
          />
          <QueueGroup
            title="已通过六关"
            hint="通过本批统计门槛；仍需看策略层回测与纸面验证，不能直接当成可跟单信号。"
            entries={passedEntries}
          />
          <QueueGroup
            title="衰减观察中"
            hint="之前通过检验，近期出现衰减迹象，目前仍在观察；它和已停止的因子分开。"
            entries={monitoringEntries}
          />

          {stoppedCount > 0 ? (
            <CollapsibleSection
              className="mt-3"
              storageKey="ch-collapse-dead-factors"
              defaultOpen={false}
              headerClassName="bg-surface-2"
              header={
                <>
                  <h2 className="text-sm font-medium">已停止因子</h2>
                  <p className="text-xs text-muted">
                    衰减停跑 {decayedEntries.length} 个 · 连续未过关淘汰 {tombstoneEntries.length} 个；目前都不再进入回测
                  </p>
                </>
              }
            >
              <div className="space-y-3 p-2">
                <QueueGroup
                  title="衰减停跑"
                  hint="因子先前通过检验，之后出现严重衰减，系统停止继续纳入回测。"
                  entries={decayedEntries}
                />
                <QueueGroup
                  title="连续未过关淘汰"
                  hint="连续两轮未通过六关后淘汰；具体失败关卡和原始经济逻辑见上方死因档案。"
                  entries={tombstoneEntries}
                />
              </div>
            </CollapsibleSection>
          ) : null}
          {queue.entries.length === 0 ? (
            <StateBlock
              kind={queue.missing ? "error" : "empty"}
              title={queue.missing ? "因子队列暂不可读" : "还没有因子实验记录"}
              hint={queue.missing ?? (ai.allowed ? "可以登记或让 AI 提议因子，再等判决进入对应状态区。" : "主人账号配置 AI 接口后可以运行因子提议。")}
            />
          ) : null}
        </div>
      </Section>

      <Section
        title="策略层：冠军-挑战者提名"
        hint="AI 只许调出场参数（持有天数/止损/目标价），选股名单不许动。提名通过的直接开跑纸面（每策略每天限 1 只），攒够 minTrades 笔后过 Welch 判决（当前值见挑战者面板标题）——判决在记账进程里，AI 碰不到。名单详情在策略追踪页。"
      >
        <div className="border-b border-line px-3.5 py-2">
          {ai.allowed ? (
            <div className="flex items-center gap-2">
              <button
                type="button"
                disabled={busy !== null || !ai.configured}
                onClick={() => void runStrategy()}
                className="shrink-0 rounded border border-brand px-2.5 py-1 text-xs font-medium text-brand transition hover:bg-brand hover:text-white disabled:cursor-not-allowed disabled:opacity-40"
              >
                {busy === "strategy" ? "AI 思考中…" : "让 AI 提名挑战者"}
              </button>
              {stratMsg ? <span className="min-w-0 text-xs text-muted">{stratMsg}</span> : null}
            </div>
          ) : (
            <p className="text-xs text-muted">主人账号登录后可运行 AI 闭环。</p>
          )}
        </div>
        <div className="px-3.5 py-3">
          {chal.length > 0 ? (
            <ul className="space-y-1">
              {chal.slice(-12).reverse().map((c) => {
                const st = CHAL_STATUS[c.status] ?? { label: String(c.status), className: "text-muted" };
                const smp = samples[c.id];
                const open = openByStyle[c.style] ?? 0;
                const poolFull = (c.status === "running" || c.status === "promoted") && open >= MAX_POSITIONS_DEFAULT;
                return (
                  <li key={c.id} className="flex flex-wrap items-center gap-x-2 gap-y-1 text-xs">
                    <span className={`shrink-0 ${st.className}`}>{st.label}</span>
                    <span className="font-medium">{c.name}</span>
                    {poolFull ? (
                      <span
                        className="rounded bg-warn-soft px-1.5 py-0.5 text-[12px] text-warn"
                        title={`${styleName(c.style)}池 ${open} 仓已满（上限 ${MAX_POSITIONS_DEFAULT}），挑战者成交会变慢`}
                      >
                        池满 · 成交缓慢
                      </span>
                    ) : null}
                    <span className="text-muted">
                      {styleName(c.style)} · 持有{c.holdDays ?? "沿用冠军"}天 · 止损{c.stopPct ?? "沿用冠军"}% · 目标
                      {c.targetPct ?? "沿用冠军"}% · {c.since} 开跑
                    </span>
                    {smp ? (
                      <span className="flex flex-wrap items-center gap-x-3">
                        <ProgressRing n={smp.n} target={smp.target} label="挑战者" />
                        <ProgressRing n={smp.champN} target={smp.target} label="冠军" />
                      </span>
                    ) : null}
                    {c.note ? <span className="w-full text-[12px] text-muted">{c.note}</span> : null}
                  </li>
                );
              })}
            </ul>
          ) : (
            <StateBlock kind="empty" title="还没有挑战者" hint="点上面的「让 AI 提名挑战者」，或手工编辑 data/challengers.json（README 有模板）。" />
          )}
          <p className="mt-2 text-[12px] text-muted">
            当前 {runningCount} 个在跑 · 持仓明细在侧栏「策略 → 策略跟踪」
          </p>
        </div>
      </Section>
      <p className="px-1 text-[12px] text-muted">
        AI 接口与例行开关在「<Link to="/ai" className="text-brand-text underline-offset-2 hover:underline">小机</Link>」页。
      </p>
    </div>
  );
}
