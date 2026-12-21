/**
 * 这个文件是干什么的：
 * 「我的报告」页。列出这台机器上存过的研判报告，点开能看原文。
 *
 * 你需要知道的：
 * - 报告按人落在 `data/reports/<userId>/`，**data 不在 git 里**。换机器、
 *   或者从来没存过，这一页就是空的——空态要说清「去哪存」（/research 页
 *   研判完点「存成报告」）。别人的报告永远不会出现在这一页。
 * - 每一行都带 AI 状态：ok = 有 AI 综合；failed/skipped = 只有规则结论。
 *   不许让读者以为每份都有 AI 参与。
 */

import { useQuery } from "@tanstack/react-query";
import { createFileRoute } from "@tanstack/react-router";
import { useState } from "react";
import { Frame } from "@/components/screener/nav";
import { RESEARCH_TABS, SectionTabs } from "@/components/section-tabs";
import { Panel, Tag, thClass, tdClass } from "@/components/terminal";
import { StateBlock } from "@/components/state-block";
import { getReportContent, getReports } from "@/lib/market/reports.functions";
import { diffReports, type SectionDiff } from "@/lib/market/report-diff";
import { getDocLibrary, searchDocLibrary } from "@/lib/market/docs.functions";
import { snippetOf } from "@/lib/market/docs";
import { Link } from "@tanstack/react-router";

export const Route = createFileRoute("/research/reports")({
  loader: () => Promise.all([getReports(), getDocLibrary()]),
  component: ReportsPage,
});

const AI_LABEL: Record<string, { text: string; tone: "brand" | "warn" | "muted" }> = {
  ok: { text: "有 AI 综合", tone: "brand" },
  refused: { text: "AI 被红线拦下", tone: "warn" },
  failed: { text: "AI 没接通", tone: "warn" },
  skipped: { text: "未调用 AI", tone: "muted" },
  none: { text: "未调用 AI", tone: "muted" },
};

function ReportsPage() {
  const [rows, library] = Route.useLoaderData();
  const [openId, setOpenId] = useState<string | null>(null);
  const [picked, setPicked] = useState<string[]>([]);
  const [compareIds, setCompareIds] = useState<[string, string] | null>(null);
  const { data: opened, isFetching, isError: openFailed } = useQuery({
    queryKey: ["report-content", openId],
    queryFn: () => getReportContent({ data: { id: openId! } }),
    enabled: openId != null,
    staleTime: 60_000,
  });
  const { data: cmp, isError: compareFailed } = useQuery({
    queryKey: ["report-compare", compareIds],
    queryFn: async () => {
      const [a, b] = compareIds!;
      const [ra, rb] = await Promise.all([
        getReportContent({ data: { id: a } }),
        getReportContent({ data: { id: b } }),
      ]);
      return { a, b, base: ra.md, next: rb.md };
    },
    enabled: compareIds != null,
    staleTime: 60_000,
  });

  /** 点「对比」在已选里加/移一份；最多两份，自动挤掉最早选的那份。 */
  function togglePick(id: string) {
    setPicked((prev) => (prev.includes(id) ? prev.filter((x) => x !== id) : [...prev.slice(-1), id]));
  }

  const pickedRows = picked.map((id) => rows.find((r) => r.id === id)).filter((r): r is NonNullable<typeof r> => r != null);
  const sameSymbol = pickedRows.length === 2 && pickedRows[0]!.symbol === pickedRows[1]!.symbol;

  return (
    <Frame wide
      status={{
        label: "报告",
        // **真实数据**：本页已有的 rows 长度。
        value: rows.length > 0 ? `${rows.length} 份` : null,
        tone: "neutral",
      }}
      ornamentContent={
        // **真实数据**：rows[0] 是最新存的一份（列表按时间倒序）。
        // at 是「YYYY-MM-DD HH:mm」或「YYYY-MM-DD」——只取日期部分，图上/页头
        // 写一长串时间戳没意义（和海报层同一个教训）。
        rows.length > 0 ? (
          <span className="text-[12px] tabular-nums">
            最新 {rows[0]!.name || rows[0]!.symbol} · {rows[0]!.at.slice(0, 10)}
          </span>
        ) : (
          <span className="text-[12px]">还没有存过报告</span>
        )
      }
    >
      <h1 className="font-display text-xl font-medium tracking-wide">研究</h1>
      <SectionTabs ariaLabel="研究" tabs={RESEARCH_TABS} />
      <Panel
        title="我的报告"
        note={<span className="text-xs text-muted">每次研判可存一份 · 按账号存在本机 · 勾选两份同标的可对比</span>}
      >
        {rows.length === 0 ? (
          <StateBlock
            kind="empty"
            title="这台机器上还没有报告"
            hint="去「个股研判」页输入一只股票，七阶段跑完后点「存成报告」，这里就会出现。报告存在本机，data 目录不进 git，换机器不会跟过来。"
            action={{ label: "去个股研判", onClick: () => { window.location.assign("/research"); } }}
          />
        ) : (
          <div className="overflow-x-auto">
          <table className="data-table w-full min-w-[720px]">
            <caption className="sr-only">已保存的研判报告列表</caption>
            <thead>
              <tr>
                <th className={thClass("text-left")}>对比</th>
                <th className={thClass("text-left")}>标的</th>
                <th className={thClass("text-left")}>生成时间</th>
                <th className={thClass("text-left")}>AI</th>
                <th className={thClass("text-right")}>缺口</th>
                <th className={thClass("text-right")}>拦下</th>
              </tr>
            </thead>
            <tbody>
              {rows.map((row) => (
                <tr key={row.id} className="border-t border-line">
                  <td className={tdClass("text-left")}>
                    <input
                      type="checkbox"
                      aria-label={`把 ${row.name || row.symbol} 这份加入对比`}
                      checked={picked.includes(row.id)}
                      onChange={() => togglePick(row.id)}
                      className="accent-brand"
                    />
                  </td>
                  <td className={tdClass("text-left")}>
                    <button
                      type="button"
                      onClick={() => setOpenId(openId === row.id ? null : row.id)}
                      aria-expanded={openId === row.id}
                      aria-controls="report-content"
                      className="text-accent hover:underline"
                    >
                      {row.name || row.symbol}
                      <span className="ml-2 text-xs text-muted">{row.symbol}</span>
                    </button>
                  </td>
                  <td className={tdClass("text-left text-xs text-muted")}>{row.at.replace("T", " ").slice(0, 19)}</td>
                  <td className={tdClass("text-left")}>
                    <Tag tone={AI_LABEL[row.aiStatus]?.tone ?? "muted"}>{AI_LABEL[row.aiStatus]?.text ?? row.aiStatus}</Tag>
                  </td>
                  <td className={tdClass("text-muted")}>{row.gaps}</td>
                  <td className={tdClass(row.blocked > 0 ? "text-warn" : "text-muted")}>{row.blocked}</td>
                </tr>
              ))}
            </tbody>
          </table>
          </div>
        )}

        {picked.length > 0 ? (
          <div className="flex flex-wrap items-center gap-2 border-t border-line px-3 py-2 text-xs">
            <span className="text-muted">已选 {picked.length}/2 份</span>
            {pickedRows.length === 2 && !sameSymbol ? (
              <span className="text-warn">两份标的不同，比不了——同一个代码的两次研判才有意义</span>
            ) : null}
            <button
              type="button"
              disabled={!sameSymbol}
              onClick={() => setCompareIds([picked[0]!, picked[1]!])}
              className="rounded border border-brand px-2.5 py-1 text-xs text-brand-text transition hover:bg-brand-soft disabled:cursor-not-allowed disabled:opacity-40"
            >
              对比这两份
            </button>
            {compareIds ? (
              <button type="button" onClick={() => setCompareIds(null)} className="text-muted hover:text-fg">
                收起对比
              </button>
            ) : null}
          </div>
        ) : null}
      </Panel>

      {compareIds ? (
        <Panel
          title="报告对比"
          note={
            <span className="text-xs text-muted">
              {pickedRows[0] && pickedRows[1]
                ? `${pickedRows[0].at < pickedRows[1].at ? pickedRows[0].at.slice(0, 16) : pickedRows[1].at.slice(0, 16)} → 较新的一份 · 只列改动，不判好坏`
                : "读两份原文中…"}
            </span>
          }
        >
          {compareFailed ? (
            <StateBlock kind="error" title="报告对比读取失败" hint="两份报告原文暂时读不到，重新打开报告或稍后再试。" />
          ) : !cmp ? (
            <div className="px-3 py-6 text-center text-sm text-muted">正在读两份原文…</div>
          ) : !cmp.base || !cmp.next ? (
            <StateBlock kind="error" title="有一份报告读不到" hint="两份原文要都在才能对比，其中一份现在读不到。重新生成一份报告后就能比。" />
          ) : (
            (() => {
              // 旧 → 新：按生成时间排，不按勾选顺序
              const [ra, rb] = pickedRows;
              const swapped = ra && rb && ra.at > rb.at;
              const diffs = diffReports(swapped ? cmp.next : cmp.base, swapped ? cmp.base : cmp.next);
              return <DiffView diffs={diffs} />;
            })()
          )}
        </Panel>
      ) : null}

      {openId ? (
        <Panel id="report-content" title="报告原文" note={<span className="text-xs text-muted">markdown · 与落盘文件一致</span>}>
          {openFailed ? (
            <StateBlock kind="error" title="报告读取失败" hint="报告原文暂时读不到，稍后重新打开试试。" />
          ) : isFetching && !opened ? (
            <div className="px-3 py-6 text-center text-sm text-muted">正在读…</div>
          ) : opened?.md ? (
            <pre className="max-h-[32rem] overflow-auto scroll-slim px-3 py-2 text-xs leading-relaxed whitespace-pre-wrap">{opened.md}</pre>
          ) : (
            <StateBlock kind="error" title="这份报告读不到" hint="报告原文读不到了，可能已被删除，或是在另一台机器上生成的。重新生成一份即可。" />
          )}
        </Panel>
      ) : null}

      <p className="px-1 text-xs leading-relaxed text-muted">
        报告里带了宪法口径、四档可信度和证据 id——AI 说过什么、依据是哪几条，事后都查得到。
        想去研判新标的？<Link to="/research" search={{ q: "" }} className="text-accent hover:underline">去个股研判</Link>
      </p>
      <DocLibraryPanel library={library} />
    </Frame>
  );
}

const DIFF_STATUS: Record<SectionDiff["status"], { label: string; tone: "brand" | "warn" | "muted" }> = {
  same: { label: "未变", tone: "muted" },
  changed: { label: "有改动", tone: "brand" },
  added: { label: "新增章节", tone: "brand" },
  removed: { label: "已移除", tone: "warn" },
};

/**
 * 对比结果：按章节列出，未变的折叠成一行计数，有改动的展开增删行。
 * 红色 = 旧版有、新版没有；绿色 = 新版才有。只摆改动，不判好坏——
 * 那是读者的事（学 VR 的口径，页面上也说清）。
 */
function DiffView({ diffs }: { diffs: SectionDiff[] }) {
  const changed = diffs.filter((d) => d.status !== "same");
  if (changed.length === 0) {
    return <StateBlock kind="empty" title="两次报告内容一致" hint="所有章节的行都对上了。证据编号的变化不算改动。" />;
  }
  return (
    <div className="flex flex-col">
      <p className="border-b border-line px-3.5 py-2 text-[12px] text-muted">
        {diffs.length} 个章节：{changed.length} 个有变动。表格分隔行和空行不算改动；证据哈希编号每次运行都会变，比较前已去掉。
      </p>
      {diffs.map((d) => (
        <details key={d.title} open={d.status !== "same" && d.ops.length <= 20} className="border-b border-line px-3.5 py-2">
          <summary className="flex cursor-pointer items-baseline gap-2 text-sm">
            <Tag tone={DIFF_STATUS[d.status].tone}>{DIFF_STATUS[d.status].label}</Tag>
            <span className="font-medium">{d.title}</span>
            <span className="text-xs text-muted">
              {d.status === "same" ? "内容一致" : d.status === "removed" ? `移除 ${d.removed} 行` : `+${d.added} / −${d.removed}`}
            </span>
          </summary>
          {d.ops.length > 0 ? (
            <ul className="mt-1.5 flex flex-col gap-0.5 pl-1 font-mono text-[12px] leading-relaxed">
              {d.ops.map((op, i) => (
                <li key={i} className={op.op === "add" ? "text-up" : "text-down"}>
                  {op.op === "add" ? "+ " : "− "}
                  {op.text}
                </li>
              ))}
            </ul>
          ) : null}
        </details>
      ))}
    </div>
  );
}

/**
 * 文档库：摄入进来的研报（PDF/Word/Markdown/文本/自己的研判 JSON），可搜索、
 * 每条命中带出处。
 *
 * **三条口径写在页面上，不藏着**：
 * 1. **不做中文分词**——中文没有空格，真分词要引 jieba 词典（arm64 装包有前车之鉴）。
 *    所以搜索框要的是**关键词**，不是整句话。
 * 2. **出处必显示**（第几页/第几行）。没有出处的命中一律不给——读的人无法核对
 *    AI 引用的话出自哪里，这是「引用回查原文」的落点。
 * 3. **抽取质量如实显示**：PDF 抽出多少字写在每份文档上。扫描件（图片版）抽不出，
 *    摄入时就会报错不入库——需要 OCR，pypdf 做不到。
 */
function DocLibraryPanel({ library }: { library: Awaited<ReturnType<typeof getDocLibrary>> }) {
  const [q, setQ] = useState("");
  const [submitted, setSubmitted] = useState("");
  const { data } = useQuery({
    queryKey: ["doc-search", submitted],
    queryFn: () => searchDocLibrary({ data: { q: submitted, limit: 20 } }),
    enabled: submitted.trim().length > 0,
    staleTime: 60_000,
  });

  return (
    <Panel
      title="文档库"
      note={
        <span className="text-xs text-muted">
          摄入 PDF/Word/Markdown/文本 · {library.docs.length} 份 / {library.totalChunks} 块 ·
          存在本机 data/docs/
        </span>
      }
    >
      {library.docs.length === 0 ? (
        <StateBlock
          kind="empty"
          title="还没有摄入任何文档"
          hint="还没有导入过文档，所以这里搜不到原文。支持 PDF / Word / Markdown / 文本；文档导入后就能全文搜索、也拿来和研判报告做对比。导入方式见页面下方的「给开发者」。"
        />
      ) : (
        <>
          <form
            className="flex gap-2 border-b border-line px-3.5 py-2"
            onSubmit={(event) => {
              event.preventDefault();
              setSubmitted(q);
            }}
          >
            <input
              value={q}
              onChange={(event) => setQ(event.target.value)}
              placeholder="关键词（不是整句话）"
              className="min-w-0 flex-1 rounded border border-line bg-surface px-2 py-1 text-sm outline-none focus:border-brand"
            />
            <button type="submit" className="rounded border border-brand px-3 py-1 text-sm text-brand-text hover:bg-brand-soft">
              搜
            </button>
          </form>

          {submitted.trim() ? (
            <div className="border-b border-line px-3.5 py-2">
              {!data || data.hits.length === 0 ? (
                <p className="text-sm text-muted">
                  {data ? `「${submitted}」在 ${data.searched} 份文档里没找到` : "搜着…"}
                  <span className="ml-2 text-xs">换短关键词试试——这里不做中文分词，长句搜不到。</span>
                </p>
              ) : (
                <ul>
                  {data.hits.map((hit, index) => (
                    <li key={`${hit.docId}-${hit.chunk.locator}-${index}`} className="border-t border-line py-2 first:border-t-0">
                      <div className="flex flex-wrap items-baseline gap-2">
                        <span className="text-sm font-medium">{hit.docTitle}</span>
                        <Tag tone="muted">{hit.format}</Tag>
                        <Tag tone="brand">{hit.chunk.locator}</Tag>
                        <span className="text-[12px] text-muted">命中 {hit.terms.join("、")}</span>
                      </div>
                      <p className="mt-1 text-sm leading-relaxed text-fg">{snippetOf(hit.chunk, hit.terms)}</p>
                    </li>
                  ))}
                </ul>
              )}
            </div>
          ) : null}

          <ul>
            {library.docs.map((doc) => (
              <li key={doc.id} className="flex flex-wrap items-baseline justify-between gap-2 border-t border-line px-3.5 py-2 first:border-t-0">
                <div className="min-w-0">
                  <div className="truncate text-sm font-medium">{doc.title}</div>
                  <div className="mt-0.5 text-xs text-muted">
                    {doc.chunks.length} 块
                    {doc.stats.extractedChars != null ? ` / ${doc.stats.extractedChars} 字` : ""}
                    {doc.stats.pages != null ? ` / ${doc.stats.pages} 页` : ""} · 摄入于 {doc.ingestedAt.slice(0, 10)}
                  </div>
                </div>
                <Tag tone="muted">{doc.format}</Tag>
              </li>
            ))}
          </ul>

          {library.broken.length > 0 ? (
            <p className="border-t border-line px-3.5 py-2 text-[12px] text-warn">
              {library.broken.length} 份读不出来（没算进上面的列表）：
              {library.broken.map((b) => `${b.file}（${b.why}）`).join("、")}
            </p>
          ) : null}

          <p className="border-t border-line px-3.5 py-2 text-[12px] leading-relaxed text-muted">
            文档存在本机，换一台机器不会跟过来。PDF 和 Word 都能解析；
            <strong>扫描件（图片版 PDF）抽不出字，需要 OCR，不会入库</strong>。
          </p>
          <details className="border-t border-line/60 px-3.5 py-2 text-[12px] text-muted">
            <summary className="cursor-pointer select-none">给开发者：导入文档的命令</summary>
            <p className="mt-2 leading-relaxed">
              <code className="break-all">python3 scripts/ingest-doc.py &lt;路径&gt;</code>（支持 PDF / docx / md / txt / json）。
              PDF 用 pypdf；.docx 是 zip+XML 零依赖解析，老式 .doc 读不了。
            </p>
          </details>
        </>
      )}
    </Panel>
  );
}
