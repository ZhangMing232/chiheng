/**
 * /hub —— 一个账本，多种策略。
 *
 * 为什么有这个页（2026-12-11 用户）：
 * 「账本、选股线东一个西一个，想在一个地方看得清清楚楚」「一个账本，多种策略对吧」
 * 「变体也算新策略」。
 *
 * 口径：**一本账本，21 个策略平级**。
 * value-stop10（低估值·止损放宽）是独立策略，不挂在低估值名下——各占一行，各有战绩。
 *
 * 本页只做汇总与排名，不重新算收益：收益率走 positions 的 rowReturn，
 * 和持仓页、全量台账完全同一个函数。
 */

import { useMemo, useState } from "react";
import { createFileRoute, Link } from "@tanstack/react-router";
import { Frame } from "@/components/screener/nav";
import { PixelHeader } from "@/components/pixel-header";
import { Panel, Stat, Table, tdClass, thClass, pctClass } from "@/components/terminal";
import { signedPct } from "@/lib/market/format";
import { rowReturn } from "@/lib/market/positions";
import { getServerJournal, getChallengers, getUniverse } from "@/lib/market/quotes.functions";
import { journalTradeIds, slimUniverse } from "@/lib/market/slim-universe";
import { buildStrategyBoard, bookTotal, strategyIdOf, type BookDay, type VariantDef } from "@/lib/market/hub";
import { StockName } from "@/components/screener/stock-name";

export const Route = createFileRoute("/hub")({
  loader: async () => {
    const [journal, chal, universe] = await Promise.all([
      getServerJournal().catch(() => null),
      getChallengers().catch(() => ({ list: [] as VariantDef[], champions: {}, rule: null })),
      getUniverse({ data: { refresh: false } }).catch(() => null),
    ]);
    return {
      journal,
      // challengers.json 的 list 就是变体定义（id 与账本 variant 同名）。
      variants: (chal.list ?? []) as VariantDef[],
      universe: slimUniverse(universe, journal ? journalTradeIds(journal) : []),
    };
  },
  component: Hub,
});

function Hub() {
  const { journal, variants, universe } = Route.useLoaderData();
  const days = (journal?.days ?? []) as BookDay[];

  const board = useMemo(() => buildStrategyBoard(days, variants, rowReturn), [days, variants]);
  const total = useMemo(() => bookTotal(days, rowReturn), [days]);

  // 现价：只给未平仓的算浮动
  const priceById = useMemo(
    () => new Map((universe?.quotes ?? []).flatMap((q) => (q.price != null ? [[q.id, q.price] as const] : []))),
    [universe],
  );

  // 点开某个策略看它的明细交易
  const [open, setOpen] = useState<string | null>(null);
  const detail = useMemo(() => {
    if (!open) return [];
    const rows: { day: string; code: string; name: string; id: string; entry: number; exit: number | null; ret: number | null }[] = [];
    for (const d of days) {
      for (const t of d.trades) {
        if (strategyIdOf(t) !== open) continue;
        const holding = t.exit == null;
        const price = holding ? priceById.get(t.id ?? "") ?? null : null;
        rows.push({
          day: d.date,
          code: t.code ?? "",
          name: t.name ?? "",
          id: t.id ?? "",
          entry: t.entry ?? 0,
          exit: t.exit ?? null,
          ret: rowReturn(t.entry ?? 0, t.exit ?? null, price),
        });
      }
    }
    return rows.sort((a, b) => (a.day < b.day ? 1 : -1));
  }, [open, days, priceById]);

  if (!journal?.personal) {
    return (
      <Frame wide decorHeader={false}>
        <PixelHeader label="HUB // 一本账本多种策略" meta="读不到服务端账本" />
        <div className="border border-line bg-surface px-4 py-8 text-center text-sm text-muted">
          {journal?.why ?? "账本读不到"}。登录状态恢复后这里才有数据。
        </div>
      </Frame>
    );
  }

  return (
    <Frame wide decorHeader={false}>
      <PixelHeader
        label="HUB // 一本账本多种策略"
        meta={`${total.n} 笔交易 · ${board.length} 个策略 · 全部从同一本账本汇总`}
      />

      <div className="flex flex-col gap-3 px-1 pb-8">
        {/* 总账 */}
        <Panel title="一本账本的总账" note={<span>{board.length} 个策略平级，每笔都标明是哪个策略下的单</span>}>
          <div className="grid grid-cols-2 gap-px bg-line sm:grid-cols-5">
            <Stat label="累计笔数" value={String(total.n)} className="bg-surface" />
            <Stat label="已平仓" value={String(total.closed)} className="bg-surface" />
            <Stat label="持仓中" value={String(total.holding)} className="bg-surface" />
            <Stat
              label="胜率"
              value={total.winRate == null ? "—" : `${(total.winRate * 100).toFixed(0)}%`}
              className="bg-surface"
            />
            <Stat
              label="累计收益"
              value={total.cumRet == null ? "—" : signedPct(total.cumRet * 100)}
              tone={total.cumRet == null ? undefined : total.cumRet >= 0 ? "up" : "down"}
              className="bg-surface"
            />
          </div>
          <p className="border-t border-line px-3 py-2 text-xs leading-relaxed text-muted">
            收益口径与持仓页一致：已卖扣佣金印花税，未平仓按现价算毛浮动。
            累计收益是每笔相加，不是复利。
          </p>
        </Panel>

        {/* 策略榜 */}
        <Panel title="策略榜" note={<span>点一行看该策略的每一笔 · 按累计收益排</span>}>
          <div className="overflow-x-auto">
            <Table className="data-table" caption="策略榜">
              <thead>
                <tr className="border-b border-line">
                  <th className={thClass("px-2.5 py-1.5 text-left font-normal")}>策略</th>
                  <th className={thClass()}>笔数</th>
                  <th className={thClass()}>已平</th>
                  <th className={thClass()}>持仓</th>
                  <th className={thClass()}>胜率</th>
                  <th className={thClass()}>累计收益</th>
                  <th className={thClass("hidden md:table-cell")}>参数</th>
                  <th className={thClass("hidden md:table-cell")}>状态</th>
                </tr>
              </thead>
              <tbody>
                {board.map((s) => (
                  <tr
                    key={s.id}
                    onClick={() => setOpen(open === s.id ? null : s.id)}
                    className={"cursor-pointer border-b border-line last:border-0 hover:bg-surface-2 " + (open === s.id ? "bg-surface-2" : "")}
                  >
                    <td className="px-2.5 py-1.5 text-left">
                      <span className="font-medium">{s.name}</span>
                      <span className="ml-1.5 text-[11px] text-muted">{s.origin}</span>
                    </td>
                    <td data-l="笔数" className={tdClass("px-num")}>{s.n}</td>
                    <td data-l="已平" className={tdClass("px-num")}>{s.closed}</td>
                    <td data-l="持仓" className={tdClass("px-num")}>{s.holding > 0 ? <span className="text-brand">{s.holding}</span> : "—"}</td>
                    <td data-l="胜率" className={tdClass("px-num")}>
                      {s.winRate == null ? "—" : `${(s.winRate * 100).toFixed(0)}%`}
                    </td>
                    <td data-l="累计收益" className={tdClass(s.cumRet == null ? "text-muted" : pctClass(s.cumRet * 100))}>
                      {s.cumRet == null ? "—" : signedPct(s.cumRet * 100)}
                    </td>
                    <td data-l="参数" className={tdClass("px-num hidden text-[12px] text-muted md:table-cell")}>{s.params || "—"}</td>
                    <td data-l="状态" className={tdClass("hidden text-[12px] text-muted md:table-cell")}>{s.status || "—"}</td>
                  </tr>
                ))}
              </tbody>
            </Table>
          </div>
          <p className="border-t border-line px-3 py-2 text-xs leading-relaxed text-muted">
            样本少的策略别当结论：4~7 笔撑不起「谁更赚钱」，只能说明「这几个参数改动的方向」。
            <br />
            「变体」是从 challengers.json 取名字和参数的独立策略；「原版」是母策略的默认参数。
          </p>
        </Panel>

        {/* 选中的策略明细 */}
        {open ? (
          <Panel
            title={`明细 · ${board.find((s) => s.id === open)?.name ?? open}`}
            note={<span>{detail.length} 笔</span>}
          >
            <div className="overflow-x-auto">
              <Table className="data-table" caption="策略明细">
                <thead>
                  <tr className="border-b border-line">
                    <th className={thClass("px-2.5 py-1.5 text-left font-normal")}>名称</th>
                    <th className={thClass()}>买入日</th>
                    <th className={thClass()}>买入价</th>
                    <th className={thClass()}>卖出价</th>
                    <th className={thClass()}>收益率</th>
                    <th className={thClass()}>状态</th>
                  </tr>
                </thead>
                <tbody>
                  {detail.map((r, i) => (
                    <tr key={`${r.day}-${r.code}-${i}`} className="border-b border-line last:border-0 hover:bg-surface-2">
                      <td className="px-2.5 py-1.5 text-left">
                        {r.id ? <StockName id={r.id} name={r.name} source={null} className="font-medium" /> : <span className="font-medium">{r.name}</span>}
                        <span className="px-num ml-1 text-[12px] text-muted">{r.code}</span>
                      </td>
                      <td data-l="买入日" className={tdClass("px-num text-[12px] text-muted")}>{r.day}</td>
                      <td data-l="买入价" className={tdClass("px-num")}>{r.entry.toFixed(2)}</td>
                      <td data-l="卖出价" className={tdClass("px-num")}>{r.exit != null ? r.exit.toFixed(2) : "—"}</td>
                      <td data-l="收益率" className={tdClass(r.ret == null ? "text-muted" : pctClass(r.ret * 100))}>
                        {r.ret == null ? "—" : signedPct(r.ret * 100)}
                      </td>
                      <td data-l="状态" className={tdClass("px-num text-[12px]")}>
                        {r.exit != null ? <span className="text-muted">已卖</span> : <span className="text-brand">持仓</span>}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </Table>
            </div>
          </Panel>
        ) : null}

        <div className="px-num text-[12px] leading-relaxed text-muted">
          // 一本账本（data/books/*.json）· {board.length} 个策略平级 · 每笔标明策略。
          <br />
          // 想按检查方法 / 日期 / 已卖持仓多维筛选，去{" "}
          <Link to="/strategies/positions" className="text-brand underline decoration-dotted underline-offset-2">
            持仓 · 全量台账
          </Link>
          。
        </div>
      </div>
    </Frame>
  );
}
