/**
 * 这个文件是干什么的：
 * 「游资追踪」页——把当日龙虎榜席位按游资名号聚合，看游资在买什么、卖什么。
 * （对标连板网 /youzi.html，但砍掉 SVIP 检索，只保留核心聚合视图）
 *
 * 数据源：东财龙虎榜（RPT_BILLBOARD_DAILYDETAILSBUY/SELL），getHotMoney 服务函数
 * 现拉并缓存，labelOf 把营业部席位映射到公认游资名号（章盟主/赵老哥/方新侠/炒股养家…）。
 *
 * 纪律：
 * 1. 席位≠游资本人（营业部是席位，名号是市场惯称）；历史行为不预示未来。
 * 2. 净买入/卖出是事实，不是买卖建议。
 *
 * 2026-11-12 合并：原 /flow/hot「游资」子页读的是同一个 getHotMoney()、同一批席位，
 * 只是画成一行一个席位的列表——用户指出「和游资与席位又重复了」，已删。
 * 那一页独有的两样并到这里，功能不丢：
 *   - 每只成分股的**净买/净卖金额**（原来这边只有股票名）；
 *   - 生成汇总图的 PosterButton（drawHotPoster 原来只在那一页挂着）。
 * 机构和拉萨排最后、席位别名映射都在 hotmoney.ts 里，两页本来就共用，不用搬。
 */

import { createFileRoute } from "@tanstack/react-router";
import { Frame } from "@/components/screener/nav";
import { SectionTabs, YOUZI_TABS } from "@/components/section-tabs";
import { Panel, Tag } from "@/components/terminal";
import { StateBlock } from "@/components/state-block";
import { getHotMoney } from "@/lib/market/quotes.functions";
import { PosterButton } from "@/components/screener/poster-button";
import { drawHotPoster } from "@/lib/market/extra-posters";
import { fmtWan, toneClass } from "@/lib/market/format";
import { useStockDetail } from "@/components/stock-detail-modal";
import { PixelHeader } from "@/components/pixel-header";

export const Route = createFileRoute("/youzi/track")({
  loader: async () => {
    try {
      return { data: await getHotMoney(), why: null as string | null };
    } catch (error) {
      return {
        data: { date: "", seats: [] },
        why: error instanceof Error ? error.message : "龙虎榜读取失败",
      };
    }
  },
  component: HotMoneyPage,
});

const TOP_TIER = new Set(["章盟主", "赵老哥", "方新侠", "炒股养家", "孙哥"]);
const FIRST_TIER = new Set(["宁波桑田路", "华泰荣超", "温州帮", "华泰总部", "拉萨天团", "机构"]);

function tierOf(name: string): { label: string; tone: "warn" | "up" | "muted" } {
  if (TOP_TIER.has(name)) return { label: "顶级", tone: "warn" };
  if (FIRST_TIER.has(name)) return { label: "一线", tone: "up" };
  return { label: "知名", tone: "muted" };
}

function HotMoneyPage() {
  const { data, why } = Route.useLoaderData();
  const { date, seats } = data;
  const { openDetail, modal } = useStockDetail();
  const allBuyers = seats.filter((s) => s.netWan > 0).sort((a, b) => b.netWan - a.netWan);
  const buyers = allBuyers.slice(0, 12);
  const sellers = seats.filter((s) => s.netWan < 0).sort((a, b) => a.netWan - b.netWan).slice(0, 6);

  return (
    <>
    <Frame wide decorHeader={false}>
      <SectionTabs ariaLabel="游资与席位" tabs={YOUZI_TABS} />
      <PixelHeader label="HOTMONEY // TRACK" meta="龙虎榜席位 · 跟买 5 日口径" />
      <PosterButton draw={() => drawHotPoster({ date, seats })} />
      <div className="flex flex-col gap-3">
        <div className="px-mod4 mb-3 border border-line bg-surface px-4 py-3">
          <div className="px-num text-[12px] tracking-widest text-brand">龙虎榜席位概览</div>
          <div className="mt-1 flex flex-wrap items-baseline gap-x-6 gap-y-1">
            <span className="px-num text-[13px] text-muted">买方席位 <b className="text-2xl text-up">{allBuyers.length}</b></span>
            <span className="px-num text-[13px] text-muted">卖方席位 <b className="text-2xl text-down">{seats.filter((x) => x.netWan < 0).length}</b></span>
            <span className="px-num text-[13px] text-muted">买方合计 <b className="text-2xl text-brand">{(allBuyers.reduce((n, x) => n + x.netWan, 0) / 10000).toFixed(2)}亿</b></span>
          </div>
        </div>

        <Panel id="seat-flows" className="scroll-mt-24 md:scroll-mt-16" title="席位净买卖" note={date ? `${date} 龙虎榜 · 席位按游资名号聚合` : "龙虎榜还没出"}>
          {seats.length === 0 ? (
            <StateBlock kind={why ? "error" : "empty"} title={why ? "龙虎榜读取失败" : "今天还没龙虎榜"} hint={why ?? "东财龙虎榜收盘后 ~17:00 才更新，盘中/早盘是空的。"} />
          ) : (
            <div className="grid gap-3 lg:grid-cols-2">
              <div>
                <div className="px-3 pt-2 text-xs text-muted">净买入（游资在买什么）</div>
                <div className="flex flex-col gap-1 p-2">
                  {buyers.map((s) => {
                    const t = tierOf(s.name);
                    return (
                      <div key={s.name} className="border border-line bg-surface px-2.5 py-1.5">
                        <div className="flex items-baseline justify-between gap-2">
                          <span className="flex items-baseline gap-1.5 text-sm">
                            <span className="truncate font-medium">{s.name}</span>
                            <Tag tone={t.tone}>{t.label}</Tag>
                          </span>
                          <span className="px-num shrink-0 text-[15px] font-bold text-up">+{(s.netWan / 10000).toFixed(2)}亿</span>
                        </div>
                        <div className="mt-1 flex flex-wrap gap-1">
                          {s.stocks.slice(0, 6).map((st) => (
                            <button key={st.name} type="button" onClick={() => void openDetail("", st.name)} className={`num rounded bg-surface2 px-1 py-px text-[12px] hover:underline ${toneClass(st.netWan)}`}>
                              {st.name} {st.netWan > 0 ? "净买" : "净卖"}{fmtWan(Math.abs(st.netWan))}
                            </button>
                          ))}
                        </div>
                      </div>
                    );
                  })}
                </div>
              </div>
              <div>
                <div className="px-3 pt-2 text-xs text-muted">净卖出（游资在抛什么）</div>
                <div className="flex flex-col gap-1 p-2">
                  {sellers.map((s) => {
                    const t = tierOf(s.name);
                    return (
                      <div key={s.name} className="border border-line bg-surface px-2.5 py-1.5">
                        <div className="flex items-baseline justify-between gap-2">
                          <span className="flex items-baseline gap-1.5 text-sm">
                            <span className="truncate font-medium">{s.name}</span>
                            <Tag tone={t.tone}>{t.label}</Tag>
                          </span>
                          <span className="num shrink-0 text-xs text-down">{(s.netWan / 10000).toFixed(2)}亿</span>
                        </div>
                        <div className="mt-1 flex flex-wrap gap-1">
                          {s.stocks.slice(0, 6).map((st) => (
                            <button key={st.name} type="button" onClick={() => void openDetail("", st.name)} className={`num rounded bg-surface2 px-1 py-px text-[12px] hover:underline ${toneClass(st.netWan)}`}>
                              {st.name} {st.netWan > 0 ? "净买" : "净卖"}{fmtWan(Math.abs(st.netWan))}
                            </button>
                          ))}
                        </div>
                      </div>
                    );
                  })}
                </div>
              </div>
            </div>
          )}
          <div className="border-t border-line px-3 py-2 text-[12px] leading-relaxed text-muted">
            席位≠游资本人：营业部是席位、名号是市场惯称，同一席位可能有多个资金方。净买入/卖出是事实，不构成买卖建议。分级：顶级（章盟主/赵老哥/方新侠/炒股养家/孙哥）＞一线（桑田路/荣超/拉萨天团/机构）＞知名（其余）。
          </div>
        </Panel>
      </div>
      <div className="px-mobile-bar">
        <div className="px-num text-[12px] text-muted">买方 {allBuyers.length} · 卖方 {seats.filter((s) => s.netWan < 0).length}</div>
        <a href="#seat-flows" className="px-num text-[12px] text-brand">看席位 ↓</a>
      </div>

    </Frame>
    {modal}
    </>
  );
}
