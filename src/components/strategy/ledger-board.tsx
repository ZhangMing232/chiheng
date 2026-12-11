/**
 * 全量台账：把账本里**每一笔**交易摊在一张表里，多维度筛选。
 *
 * 为什么要它（2026-12-11 用户原话「股票很多很凌乱，很多藏的这一个那一个的」）：
 * 账本有四条互相独立的建仓管道（现役 / 挑战者 / 深扫 / 前瞻），都写进同一本
 * `data/books/*.json`，但页面和推送只反映现役那一路。用户看到的名单和账本对不上，
 * 根本原因是「同一本账里有四种来源，没人把来源摊开给你看」。
 *
 * 这个组件只做一件事：**让每一笔都能被看见、被筛到、被归类**。
 * 口径逻辑全在 lib/market/ledger.ts（那里有测试钉着），这里只管渲染。
 */

import { useMemo, useState } from "react";
import { StockName } from "@/components/screener/stock-name";
import { Table, tdClass, thClass, pctClass } from "@/components/terminal";
import { signedPct, fmtPrice } from "@/lib/market/format";
import {
  CHANNEL_ORDER,
  EXIT_REASON_LABEL,
  buildCombos,
  buildLedgerRows,
  filterLedgerRows,
  groupLedgerRows,
  styleLabel,
  type Channel,
  type ChallengerLite,
  type LedgerExtra,
  type LedgerGroupBy,
} from "@/lib/market/ledger";
import type { PaperDay } from "@/lib/paper";

function FilterChip({
  label,
  count,
  active,
  onClick,
}: {
  label: string;
  count: number;
  active: boolean;
  onClick: () => void;
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      className={
        "px-num whitespace-nowrap border px-2 py-0.5 text-[12px] transition-colors " +
        (active ? "border-brand bg-brand text-bg" : "border-line bg-surface text-muted hover:text-fg")
      }
    >
      {label}
      <span className={active ? "ml-1 opacity-80" : "ml-1 opacity-60"}>{count}</span>
    </button>
  );
}

export function LedgerBoard({
  days,
  priceById,
  extra,
  challengers,
}: {
  days: PaperDay[];
  priceById: Map<string, number>;
  extra?: LedgerExtra;
  /** challengers.json 的清单——用来给组合标注中文名和参数。 */
  challengers?: ChallengerLite[];
}) {
  const all = useMemo(() => buildLedgerRows(days, priceById, extra), [days, priceById, extra]);
  const combos = useMemo(() => buildCombos(all, challengers), [all, challengers]);
  const comboLabel = useMemo(() => new Map(combos.map((c) => [c.id, c])), [combos]);

  // 筛选状态：null = 不限。
  const [channel, setChannel] = useState<Channel | null>(null);
  const [style, setStyle] = useState<string | null>(null);
  const [combo, setCombo] = useState<string | null>(null);
  const [month, setMonth] = useState<string | null>(null);
  // 默认只看持仓——「哪些还有持仓」是最高频的问题。
  const [position, setPosition] = useState<"all" | "holding" | "sold">("holding");
  const [reason, setReason] = useState<string | null>(null);
  const [groupBy, setGroupBy] = useState<LedgerGroupBy>("date");

  const count = (pred: (r: (typeof all)[number]) => boolean) => all.filter(pred).length;

  const styles = useMemo(() => {
    const m = new Map<string, number>();
    for (const r of all) m.set(r.style, (m.get(r.style) ?? 0) + 1);
    return [...m.entries()].sort((a, b) => b[1] - a[1]);
  }, [all]);

  const months = useMemo(() => {
    const m = new Map<string, number>();
    for (const r of all) {
      const ym = r.day.slice(0, 7);
      m.set(ym, (m.get(ym) ?? 0) + 1);
    }
    return [...m.entries()].sort((a, b) => (a[0] < b[0] ? 1 : -1));
  }, [all]);

  const reasons = useMemo(() => {
    const m = new Map<string, number>();
    for (const r of all) if (r.exitReason) m.set(r.exitReason, (m.get(r.exitReason) ?? 0) + 1);
    return [...m.entries()].sort((a, b) => b[1] - a[1]);
  }, [all]);

  const filtered = useMemo(
    () => filterLedgerRows(all, { channel, style, combo, month, position, reason }),
    [all, channel, style, combo, month, position, reason],
  );
  const groups = useMemo(() => groupLedgerRows(filtered, groupBy, combos), [filtered, groupBy, combos]);

  const holdingCount = count((r) => r.holding);
  const soldCount = count((r) => !r.holding);
  const anyFilter = Boolean(channel || style || combo || month || reason) || position !== "holding";

  return (
    <div className="flex flex-col gap-3">
      {/* 状态切换：持仓 / 已卖 / 全部 */}
      <div className="flex flex-wrap items-center gap-2">
        <span className="px-num text-[12px] tracking-widest text-brand">状态</span>
        <FilterChip label="持仓" count={holdingCount} active={position === "holding"} onClick={() => setPosition("holding")} />
        <FilterChip label="已卖" count={soldCount} active={position === "sold"} onClick={() => setPosition("sold")} />
        <FilterChip label="全部" count={all.length} active={position === "all"} onClick={() => setPosition("all")} />
      </div>

      {/* 检查方法：账本有四条独立建仓管道，这是「藏起来的东西」 */}
      <div className="flex flex-wrap items-center gap-2">
        <span className="px-num text-[12px] tracking-widest text-brand">检查方法</span>
        <FilterChip label="全部" count={all.length} active={channel === null} onClick={() => setChannel(null)} />
        {CHANNEL_ORDER.map((c) => (
          <FilterChip key={c} label={c} count={count((r) => r.channel === c)} active={channel === c} onClick={() => setChannel(channel === c ? null : c)} />
        ))}
      </div>

      {/* 策略族：按母策略筛；具体是哪个变体看下面「组合」那一行 */}
      <div className="flex flex-wrap items-center gap-2">
        <span className="px-num text-[12px] tracking-widest text-brand">策略族</span>
        <FilterChip label="全部" count={all.length} active={style === null} onClick={() => setStyle(null)} />
        {styles.map(([s, n]) => (
          <FilterChip key={s} label={styleLabel(s)} count={n} active={style === s} onClick={() => setStyle(style === s ? null : s)} />
        ))}
      </div>

      {/* 组合：谁在选股买股——冠军是策略原版，其余是实验变体，带参数 */}
      {combos.length > 0 ? (
        <div className="flex flex-wrap items-center gap-2">
          <span className="px-num text-[12px] tracking-widest text-brand">组合</span>
          <FilterChip label="全部" count={all.length} active={combo === null} onClick={() => setCombo(null)} />
          {combos.map((c) => (
            <FilterChip
              key={c.id}
              label={c.params ? `${c.label}（${c.params}）` : c.label}
              count={count((r) => r.combo === c.id)}
              active={combo === c.id}
              onClick={() => setCombo(combo === c.id ? null : c.id)}
            />
          ))}
        </div>
      ) : null}

      {/* 日期（按月） */}
      <div className="flex flex-wrap items-center gap-2">
        <span className="px-num text-[12px] tracking-widest text-brand">月份</span>
        <FilterChip label="全部" count={all.length} active={month === null} onClick={() => setMonth(null)} />
        {months.map(([m, n]) => (
          <FilterChip key={m} label={m} count={n} active={month === m} onClick={() => setMonth(month === m ? null : m)} />
        ))}
      </div>

      {/* 卖出原因 */}
      {reasons.length > 0 ? (
        <div className="flex flex-wrap items-center gap-2">
          <span className="px-num text-[12px] tracking-widest text-brand">卖出原因</span>
          <FilterChip label="全部" count={all.length} active={reason === null} onClick={() => setReason(null)} />
          {reasons.map(([r, n]) => (
            <FilterChip key={r} label={EXIT_REASON_LABEL[r] ?? r} count={n} active={reason === r} onClick={() => setReason(reason === r ? null : r)} />
          ))}
        </div>
      ) : null}

      {/* 分组方式 + 结果汇总 */}
      <div className="flex flex-wrap items-center justify-between gap-2 border-t border-line pt-2">
        <div className="flex flex-wrap items-center gap-2">
          <span className="px-num text-[12px] tracking-widest text-brand">分组</span>
          <FilterChip label="按日期" count={0} active={groupBy === "date"} onClick={() => setGroupBy("date")} />
          <FilterChip label="按检查方法" count={0} active={groupBy === "channel"} onClick={() => setGroupBy("channel")} />
          <FilterChip label="按策略" count={0} active={groupBy === "style"} onClick={() => setGroupBy("style")} />
          <FilterChip label="按组合" count={0} active={groupBy === "combo"} onClick={() => setGroupBy("combo")} />
        </div>
        <div className="px-num flex items-center gap-3 text-[12px] text-muted">
          <span>
            命中 <b className="text-fg">{filtered.length}</b> / {all.length} 笔
          </span>
          {anyFilter ? (
            <button
              type="button"
              onClick={() => {
                setChannel(null);
                setStyle(null);
                setCombo(null);
                setMonth(null);
                setReason(null);
                setPosition("holding");
              }}
              className="text-brand underline decoration-dotted underline-offset-2 hover:opacity-80"
            >
              重置筛选
            </button>
          ) : null}
        </div>
      </div>

      {/* 结果表 */}
      {groups.length === 0 ? (
        <div className="border border-line bg-surface px-4 py-6 text-center text-[13px] text-muted">
          当前筛选条件下没有记录。{position === "holding" ? "（默认只看持仓——点「全部」看历史已卖）" : null}
        </div>
      ) : (
        groups.map(([groupKey, rows]) => {
          const holding = rows.filter((r) => r.holding).length;
          return (
            <section key={groupKey} className="border border-line bg-surface">
              <header className="flex flex-wrap items-baseline justify-between gap-2 border-b border-line px-3 py-2">
                <span className="px-num text-[13px] font-semibold tracking-wide text-fg">{groupKey}</span>
                <span className="px-num text-[12px] text-muted">
                  {rows.length} 笔
                  {holding > 0 ? ` · 持仓 ${holding}` : ""}
                  {rows.length - holding > 0 ? ` · 已卖 ${rows.length - holding}` : ""}
                </span>
              </header>
              <div className="overflow-x-auto">
                <Table className="data-table" caption={`台账 ${groupKey}`}>
                  <thead>
                    <tr className="border-b border-line">
                      <th className={thClass("sticky left-0 bg-surface px-2.5 py-1.5 text-left font-normal")}>名称</th>
                      <th className={thClass()}>检查方法</th>
                      <th className={thClass()}>组合</th>
                      <th className={thClass("hidden md:table-cell")}>策略</th>
                      <th className={thClass()}>买入价</th>
                      <th className={thClass()}>卖出价</th>
                      <th className={thClass()}>收益率</th>
                      <th className={thClass()}>状态</th>
                      <th className={thClass("hidden md:table-cell")}>卖出原因</th>
                      <th className={thClass("hidden md:table-cell")}>买入日</th>
                    </tr>
                  </thead>
                  <tbody>
                    {rows.map((r) => (
                      <tr key={r.key} className="border-b border-line last:border-0 hover:bg-surface-2">
                        <td className="sticky left-0 bg-surface px-2.5 py-1.5 text-left">
                          <StockName id={r.id} name={r.name} source="positions" className="font-medium" />
                          <span className="px-num ml-1 text-[12px] text-muted">{r.code}</span>
                        </td>
                        <td data-l="检查方法" className={tdClass("px-num text-[12px]")}>{r.channel}</td>
                        <td data-l="组合" className={tdClass("text-[12px]")}>
                          <span className="font-medium">{comboLabel.get(r.combo)?.label ?? r.combo}</span>
                          {comboLabel.get(r.combo)?.params ? (
                            <span className="px-num ml-1 text-[11px] text-muted">{comboLabel.get(r.combo)!.params}</span>
                          ) : null}
                        </td>
                        <td data-l="策略族" className={tdClass("hidden text-[12px] text-muted md:table-cell")} title="母策略族；这一笔具体用的哪个变体看「组合」列">{styleLabel(r.style)}</td>
                        <td data-l="买入价" className={tdClass("px-num")}>{fmtPrice(r.entry)}</td>
                        <td data-l="卖出价" className={tdClass("px-num")}>
                          {r.exit != null ? fmtPrice(r.exit) : r.price != null ? <span className="text-muted">{fmtPrice(r.price)} 现价</span> : "—"}
                        </td>
                        <td data-l="收益率" className={tdClass(r.ret == null ? "text-muted" : pctClass(r.ret * 100))}>
                          {r.ret == null ? "—" : signedPct(r.ret * 100)}
                        </td>
                        <td data-l="状态" className={tdClass("px-num text-[12px]")}>
                          {r.holding ? <span className="text-brand">持仓</span> : <span className="text-muted">已卖</span>}
                        </td>
                        <td data-l="卖出原因" className={tdClass("hidden text-[12px] text-muted md:table-cell")}>
                          {r.exitReason ? EXIT_REASON_LABEL[r.exitReason] ?? r.exitReason : r.holding ? "—" : "未记"}
                        </td>
                        <td data-l="买入日" className={tdClass("px-num hidden text-[12px] text-muted md:table-cell")}>{r.day}</td>
                      </tr>
                    ))}
                  </tbody>
                </Table>
              </div>
            </section>
          );
        })
      )}

      <div className="px-num text-[12px] leading-relaxed text-muted">
        // 组合 = 谁在选股买股。「低估值（冠军）」是现役策略的原版参数；带「·止损放宽」这类后缀的
        是冠军-挑战者赛马里的实验变体，括号里是它改了什么参数（持几天 / 止损几个点）。
        <br />
        // 检查方法 = 这一笔走的哪条建仓管道：现役（当前在用的策略）/ 挑战者（冠军-挑战者赛马的实验单）/
        深扫（挑战者额外扫出来的票）/ 前瞻（昨收落档的验证腿）。四条管道都写进同一本账，
        但推送和买入矩阵只反映「现役」——所以账本会比名单多出几笔。
        <br />
        // 收益率口径与持仓页一致：已卖扣佣金印花税（netReturn），持仓按现价算毛浮动、
        // 不扣费（还没真卖）；没现价就显示「—」，不编数。
      </div>
    </div>
  );
}
