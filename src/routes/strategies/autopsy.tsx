/**
 * 「失败归因」子页（/arena/autopsy）——把「亏在哪、为什么亏」摊到页面上。
 *
 * 读的顺序就是排查的顺序：
 * 1. 按策略拆开：**哪套策略在亏**（占比条 + 它亏在哪个机制）。决定「该调谁」的是这一格，
 *    不是总数——占六成亏损的那套和只亏 4 笔的那套，优先级完全不同。
 * 2. 按亏损机制：每种机制（止损 / 跳空 / 滑点 / 到期）为什么吃掉钱，带样例。
 * 3. 证据来源分档：同一个 cause 可能是原始记录、也可能是事后回填的。两档可信度
 *    差很多（旧口径的价格系统性偏乐观），混成一个数等于骗自己，所以单独摊开。
 * 4. 挑战者判决归因：每次转正/淘汰/停跑一条，带「为什么」和双方均值。
 *
 * 纪律：
 * - 老账没记退出原因 → 2026-10-28 用历史 K 线回填过一次，但**回填不是原始记录**，
 *   所以每档来源都带可信度说明，明写「只能取原因、不能取幅度」。
 *   仍然判不了的（读不到 K 线等）照旧标「退出原因未记」，不拿价格硬编一个原因。
 * - 读不到账本/没有亏损 → 空态带原因，不显示 0 笔的假条目。
 * - 这一页只归因，不改任何账、不下买卖建议。
 */

import { createFileRoute } from "@tanstack/react-router";
import { Frame } from "@/components/screener/nav";
import { ACTIVE_STYLES } from "@/lib/market/strategies";
import { Panel, Prog, Tag } from "@/components/terminal";
import { SectionTabs } from "@/components/section-tabs";
import { BACKTEST_SUB_TABS } from "@/lib/ui/strategy-tabs";
import { StateBlock } from "@/components/state-block";
import { getLossAttribution } from "@/lib/market/quotes.functions";
import {
  CAUSE_LABEL,
  SOURCE_CAVEAT,
  SOURCE_LABEL,
  VERDICT_CAUSE_LABEL,
  type ChallengerVerdict,
  type LossCause,
  type LossSourceSummary,
  type StyleLossSummary,
  type TradeLossSummary,
} from "@/lib/market/loss-attrib";
import { PixelHeader } from "@/components/pixel-header";
import { PixelSummary } from "@/components/pixel-summary";


export const Route = createFileRoute("/strategies/autopsy")({
  loader: async (): Promise<{ summary: TradeLossSummary; verdicts: ChallengerVerdict[] }> => {
    return await getLossAttribution().catch(() => ({
      summary: { total: 0, losses: 0, byCause: [], bySource: [], byStyle: [], missing: ["读不到账本"] },
      verdicts: [] as ChallengerVerdict[],
    }));
  },
  component: AutopsyPage,
});

const VERDICT_ACTION_META: Record<ChallengerVerdict["action"], { label: string; tone: "up" | "down" | "muted" }> = {
  promote: { label: "已转正", tone: "up" },
  reject: { label: "已淘汰", tone: "down" },
  inconclusive: { label: "已停跑 · 未分胜负", tone: "muted" },
};

function pctClass(v: number): string {
  return v >= 0 ? "text-up" : "text-down";
}

/** 一档证据来源：笔数、均亏、以及「这档为什么可信 / 哪里不能当真」。 */
function SourceRow({ item }: { item: LossSourceSummary }) {
  const weak = item.source === "legacy_planned" || item.source === "recorded_price_partial" || item.source === "unknown";
  return (
    <li className="px-3.5 py-2.5 text-xs">
      <div className="flex flex-wrap items-baseline justify-between gap-2">
        <span className="font-medium">
          {SOURCE_LABEL[item.source]}
          {weak ? <span className="ml-1.5 rounded bg-warn-soft px-1.5 py-0.5 text-[12px] text-warn">幅度别当真</span> : null}
        </span>
        <span className="tabular-nums text-muted">
          {item.count} 笔 · 均 <span className={pctClass(item.avgRetPct)}>{item.avgRetPct}%</span>
        </span>
      </div>
      <p className="mt-1 leading-relaxed text-muted">{SOURCE_CAVEAT[item.source]}</p>
    </li>
  );
}

/**
 * 一套策略一行：占比条 + 「它亏在哪个机制」。
 *
 * 这是全页最该先看的一格——决定「该调谁」的从来不是「哪个机制亏得多」，
 * 而是「哪套策略在亏、它亏在哪个机制」。放量突破占六成亏损和某套只亏 4 笔，
 * 调参优先级完全不同。
 */
function StyleRow({ item }: { item: StyleLossSummary }) {
  return (
    <li className="px-3.5 py-2.5 text-xs">
      <div className="flex flex-wrap items-baseline justify-between gap-2">
        <span className="flex items-baseline gap-1.5 text-sm font-medium">
          {item.styleName}
          {/* 已淘汰的策略还在亏——那是历史仓在结算，不是「还要处理」的活。不标的话
              读者会把 50 笔反转亏损当成待办。 */}
          {item.style !== "other" && !(ACTIVE_STYLES as string[]).includes(item.style) ? (
            <Tag tone="muted">已下线·历史仓结算中</Tag>
          ) : null}
        </span>
        <span className="tabular-nums text-muted">
          {item.count} 笔 · 占 {Math.round(item.share * 100)}% · 均{" "}
          <span className={pctClass(item.avgRetPct)}>{item.avgRetPct}%</span>
        </span>
      </div>
      <Prog value={item.share} className="mt-1.5" />
      <div className="mt-1.5 flex flex-wrap gap-x-3 gap-y-0.5 text-[12px] text-muted">
        {item.byCause.map((c) => (
          <span key={c.cause} className="tabular-nums">
            {CAUSE_LABEL[c.cause]} ×{c.count}
            <span className={pctClass(c.avgRetPct)}> 均 {c.avgRetPct}%</span>
          </span>
        ))}
      </div>
    </li>
  );
}

function AutopsyPage() {
  const { summary, verdicts } = Route.useLoaderData();
  const promotedVerdicts = verdicts.filter((v) => v.action === "promote").length;
  const rejectedVerdicts = verdicts.filter((v) => v.action === "reject").length;
  const inconclusiveVerdicts = verdicts.filter((v) => v.action === "inconclusive").length;

  return (
    <Frame aside="策略" wide decorHeader={false}>
      <div className="flex flex-col gap-4">
          <PixelHeader label="STRATEGY // AUTOPSY" meta="失败归因 · 亏在哪一步" />
          <PixelSummary
            label="STRATEGY // AUTOPSY"
            note="亏在哪一步 · 按退出原因分"
            stats={[
              { label: "已平仓亏损", value: summary.losses, tone: "down", hero: true, hint: "笔" },
              { label: "原因类别", value: summary.byCause.length },
              { label: "亏损最多", value: summary.byStyle[0]?.styleName ?? null, hint: summary.byStyle[0] ? `${Math.round(summary.byStyle[0].share * 100)}%` : undefined },
            ]}
          />
          <SectionTabs tabs={BACKTEST_SUB_TABS} ariaLabel="回测审计" />

          {summary.byStyle.length > 0 ? (
            <Panel
              title="按策略拆开"
              note="哪套策略在亏、亏在哪个机制——调参优先级看这一格，别看总数。"
            >
              <ul className="divide-y divide-line">
                {summary.byStyle.map((s) => (
                  <StyleRow key={s.style} item={s} />
                ))}
              </ul>
            </Panel>
          ) : null}

          {summary.byCause.length === 0 ? (
            <StateBlock
              kind="empty"
              title="还没有可归因的亏损"
              hint="收盘结算后，已平仓且亏钱的交易会在这里按退出原因分类。老账没有退出原因，会单列「退出原因未记」并明说判不了。"
            />
          ) : (
            <Panel title="按亏损机制" note="每种机制为什么会吃掉钱——先读懂机制，再回头看是哪套策略在踩它。">
              <div className="flex flex-col gap-2 p-3">
                {summary.byCause.map((c) => (
                  <div key={c.cause} className="rounded border border-line bg-surface p-3 text-xs">
                    <div className="flex flex-wrap items-baseline justify-between gap-2">
                      <span className="text-sm font-medium">{CAUSE_LABEL[c.cause as LossCause]}</span>
                      <span className="tabular-nums text-muted">
                        {c.count} 笔 · 均 <span className={pctClass(c.avgRetPct)}>{c.avgRetPct}%</span> · 最差{" "}
                        <span className="text-down">{c.worstPct}%</span>
                        {c.systematicCount > 0 ? ` · 含系统性 ${c.systematicCount} 笔` : ""}
                      </span>
                    </div>
                    <p className="mt-1 leading-relaxed text-muted">{c.causal}</p>
                    {c.examples.length > 0 ? (
                      <div className="mt-1 flex flex-wrap gap-x-3 gap-y-0.5 text-[12px] text-muted">
                        <span>样例：</span>
                        {c.examples.map((e) => (
                          <span key={e.id} className="tabular-nums">
                            {e.name ?? e.id} <span className={pctClass(e.retPct)}>{e.retPct}%</span>
                          </span>
                        ))}
                      </div>
                    ) : null}
                  </div>
                ))}
              </div>
            </Panel>
          )}

          {summary.missing.length > 0 ? (
            <div className="rounded border border-warn bg-warn-soft px-3 py-2 text-[12px] text-warn">
              读不到的数据（不是没有）：{summary.missing.join("；")}
            </div>
          ) : null}

          {summary.bySource.length > 0 ? (
            <Panel
              title="这些数字有多可信（证据来源）"
              note="同一个亏损原因，来源不同可信度差很多。别把它们混成一个数看。"
            >
              <ul className="divide-y divide-line">
                {summary.bySource.map((s) => (
                  <SourceRow key={s.source} item={s} />
                ))}
              </ul>
            </Panel>
          ) : null}

          <Panel title="策略实验判决记录" note="与已平仓亏损分开：这里记录挑战者为什么转正、淘汰或停跑。">
            {verdicts.length === 0 ? (
              <div className="px-3.5 py-4">
                <StateBlock
                  kind="empty"
                  title="还没有判决档案"
                  hint="挑战者攒够样本、被判转正/淘汰/停跑时，这里会留下一条带因果的档案。"
                />
              </div>
            ) : (
              <>
                <div className="grid grid-cols-3 gap-px border-b border-line bg-line">
                  <div className="bg-surface px-3.5 py-2 text-xs"><span className="text-muted">已转正 </span><span className="tabular-nums text-up">{promotedVerdicts}</span></div>
                  <div className="bg-surface px-3.5 py-2 text-xs"><span className="text-muted">已淘汰 </span><span className="tabular-nums text-down">{rejectedVerdicts}</span></div>
                  <div className="bg-surface px-3.5 py-2 text-xs"><span className="text-muted">停跑未决 </span><span className="tabular-nums">{inconclusiveVerdicts}</span></div>
                </div>
                <ul className="divide-y divide-line">
                  {verdicts
                    .slice()
                    .sort((a, b) => b.at.localeCompare(a.at))
                    .slice(0, 20)
                    .map((v, i) => (
                    <li key={`${v.id}-${v.at}-${i}`} className="px-3.5 py-2.5 text-xs">
                      <div className="flex flex-wrap items-baseline justify-between gap-2">
                        <span className="font-medium">
                          {v.name} <span className="text-[12px] text-muted">{v.style}</span>
                        </span>
                        <div className="flex flex-wrap gap-1.5">
                          <Tag tone={VERDICT_ACTION_META[v.action].tone}>{VERDICT_ACTION_META[v.action].label}</Tag>
                          <span className="rounded bg-surface2 px-1.5 py-0.5 text-[12px]">{VERDICT_CAUSE_LABEL[v.cause]}</span>
                        </div>
                      </div>
                      <div className="mt-0.5 flex flex-wrap gap-x-3 tabular-nums text-muted">
                        <span>{v.params}</span>
                        <span>挑战者 {v.chalN} 笔均 {v.chalMeanPct ?? "—"}%</span>
                        <span>冠军 {v.champN} 笔 {v.champMeanPct ?? "—"}%</span>
                        <span className="text-[12px]">{v.day}</span>
                      </div>
                      <p className="mt-1 leading-relaxed text-muted">{v.causal}</p>
                    </li>
                    ))}
                </ul>
              </>
            )}
          </Panel>

          <p className="px-1 text-xs leading-relaxed text-muted">
            归因是「复盘失败」不是「自动改策略」。下一步动作走 AI 诊断的建议 + 优化闭环：
            tunable 规则（提前否决时间盒）自动生效并留审计，核心阈值（起判笔数 / Welch t）只进待确认、你拍板才改。
          </p>
      </div>
    </Frame>
  );
}
