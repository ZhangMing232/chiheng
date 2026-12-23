/**
 * 个股弹层（共享组件）——点任意页面里的股票名，弹 K线/涨停史/题材/监管异动。
 *
 * 数据：getStockDetail（K线缓存 + 涨停原因 + 监管异动雷达，全本地）。
 * 用在：/ladder、/rotation 成分股、/hotmoney、/intel。
 */

import { useEffect, useRef, useState } from "react";
import { Link } from "@tanstack/react-router";
import { Tag } from "@/components/terminal";
import { getStockDetail, type StockDetailPayload } from "@/lib/market/quotes.functions";

const fmt = (n: number) => `${(n / 10000).toFixed(0)}万`;

function Spark({ data }: { data: { date: string; c: number }[] }) {
  if (data.length < 2) return <div className="text-xs text-muted">K线不足</div>;
  const min = Math.min(...data.map((d) => d.c));
  const max = Math.max(...data.map((d) => d.c));
  const span = max - min || 1;
  const pts = data.map((d, i) => `${(i / (data.length - 1)) * 200},${60 - ((d.c - min) / span) * 56}`).join(" ");
  const up = data[data.length - 1].c >= data[0].c;
  return (
    <div>
      <svg viewBox="0 0 200 60" className="h-14 w-full" preserveAspectRatio="none">
        <polyline points={pts} fill="none" stroke={up ? "var(--color-up)" : "var(--color-down)"} strokeWidth="1.5" />
      </svg>
      <div className="flex justify-between text-[12px] text-muted">
        <span>{data[0].date.slice(5)}</span>
        <span className="num">{data[0].c.toFixed(2)} → {data[data.length - 1].c.toFixed(2)}</span>
        <span>{data[data.length - 1].date.slice(5)}</span>
      </div>
    </div>
  );
}

/** 弹层内容（拿到 detail 后渲染）。 */
export function StockDetailBody({ detail, onClose }: { detail: StockDetailPayload; onClose: () => void }) {
  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/40 p-4" onClick={onClose}>
      <div role="dialog" aria-modal="true" aria-label={`${detail.name || detail.id}个股详情`} className="max-h-[85vh] w-full max-w-md overflow-y-auto rounded-lg border border-line bg-surface p-4 shadow-xl" onClick={(e) => e.stopPropagation()}>
        <div className="mb-2 flex items-baseline justify-between">
          <div className="flex items-baseline gap-2">
            <span className="text-base font-medium">{detail.name || detail.id}</span>
            <span className="num text-xs text-muted">{detail.id}</span>
          </div>
          <button type="button" aria-label="关闭个股详情" onClick={onClose} className="text-sm text-muted hover:text-fg">✕</button>
        </div>
        {detail.concept ? <div className="mb-2"><Tag tone="brand">{detail.concept}</Tag></div> : null}
        <div className="mb-3">
          <div className="mb-1 text-[12px] text-muted">近 60 日收盘</div>
          <Spark data={detail.kline} />
        </div>
        {detail.limitUps.length > 0 ? (
          <div className="mb-3">
            <div className="mb-1 text-[12px] text-muted">近 10 次涨停</div>
            <div className="flex flex-wrap gap-1">
              {detail.limitUps.map((d) => <span key={d} className="num rounded bg-up-soft px-1 text-[12px] text-up">{d.slice(5)}</span>)}
            </div>
          </div>
        ) : null}
        {detail.regulatory ? (
          <div className="mb-2 rounded border border-line px-2 py-1.5 text-xs">
            <Tag tone={detail.regulatory.level === "已达" ? "warn" : "muted"}>
              {detail.regulatory.level === "已达" ? "已达异动线" : "临近异动线"}
            </Tag>
            <span className="num ml-2">3日偏离 {(detail.regulatory.dev * 100).toFixed(1)}% / {detail.regulatory.threshold.toFixed(0)}%</span>
          </div>
        ) : null}
        {detail.reason ? (
          <div className="border-t border-line pt-2 text-[12px] leading-relaxed text-muted">{detail.reason.slice(0, 200)}</div>
        ) : null}
        <div className="mt-3 flex flex-wrap gap-3 border-t border-line pt-2 text-[12px]">
          <Link
            to="/symbol"
            search={{ q: detail.id.replace(/^(sh|sz|bj)/, "") }}
            onClick={onClose}
            className="text-brand hover:underline"
          >
            打开完整个股页 →
          </Link>
          <Link to="/today" hash="signal-list" onClick={onClose} className="text-brand hover:underline">回今日行动 →</Link>
        </div>
        <div className="mt-2 text-[12px] text-muted">封板/开板明细见盯盘「今日梯队」；数据仅供研究，不构成投资建议。</div>
      </div>
    </div>
  );
}

function StockDetailError({ name, message, onClose }: { name: string; message: string; onClose: () => void }) {
  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/40 p-4" onClick={onClose}>
      <div role="dialog" aria-modal="true" aria-label={`${name}详情读取失败`} className="w-full max-w-sm rounded-lg border border-line bg-surface p-4 shadow-xl" onClick={(event) => event.stopPropagation()}>
        <div className="flex items-center justify-between gap-3">
          <h2 className="text-sm font-medium">读取{name}详情失败</h2>
          <button type="button" aria-label="关闭错误提示" onClick={onClose} className="text-sm text-muted hover:text-fg">✕</button>
        </div>
        <p role="alert" className="mt-2 text-[12px] leading-relaxed text-warn">{message}</p>
      </div>
    </div>
  );
}

/** 点股名用的钩子：返回 openDetail + 当前弹层（null 不渲染）。 */
// eslint-disable-next-line react-refresh/only-export-components -- 既有共享常量/函数导出，单独拆文件超出本次机械清理
export function useStockDetail() {
  const [detail, setDetail] = useState<StockDetailPayload | null>(null);
  const [loading, setLoading] = useState<string | null>(null);
  const [error, setError] = useState<{ name: string; message: string } | null>(null);

  const requestId = useRef(0);
  const opener = useRef<HTMLElement | null>(null);
  const dialogHost = useRef<HTMLDivElement>(null);
  const close = () => {
    requestId.current += 1; // 关闭后到达的旧请求不得重新打开弹层。
    setDetail(null);
    setError(null);
    setLoading(null);
    opener.current?.focus();
  };
  useEffect(() => () => { requestId.current += 1; }, []);
  const showing = Boolean(detail || error || loading);
  useEffect(() => {
    if (!showing) return;
    const dialog = dialogHost.current?.querySelector<HTMLElement>('[role="dialog"]');
    const items = () => Array.from(dialog?.querySelectorAll<HTMLElement>('button:not([disabled]), a[href], [tabindex="0"]') ?? []);
    items()[0]?.focus();
    const onTab = (event: KeyboardEvent) => {
      if (event.key !== "Tab") return;
      const targets = items();
      const first = targets[0], last = targets.at(-1);
      if (!first || !last) return;
      if (event.shiftKey && (document.activeElement === first || !dialog?.contains(document.activeElement))) {
        event.preventDefault(); last.focus();
      } else if (!event.shiftKey && (document.activeElement === last || !dialog?.contains(document.activeElement))) {
        event.preventDefault(); first.focus();
      }
    };
    const previousOverflow = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    document.addEventListener("keydown", onTab);
    return () => {
      document.body.style.overflow = previousOverflow;
      document.removeEventListener("keydown", onTab);
    };
  }, [showing, detail, error, loading]);

  // Esc 同时取消请求，避免晚到的响应重新打开弹窗。
  useEffect(() => {
    function onKey(e: KeyboardEvent) {
      if (e.key === "Escape") {
        close();
      }
    }
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  });

  const openDetail = async (id: string, name?: string) => {
    const current = ++requestId.current;
    if (!dialogHost.current?.contains(document.activeElement)) opener.current = document.activeElement as HTMLElement;
    const label = name || id || "个股";
    setLoading(id || name || "");
    setDetail(null);
    setError(null);
    try {
      const result = await getStockDetail({ data: { id, name: name ?? "" } });
      if (current === requestId.current) setDetail(result);
    } catch (err) {
      if (current === requestId.current) setError({ name: label, message: err instanceof Error ? err.message : "个股详情暂时读不到" });
    } finally {
      if (current === requestId.current) setLoading(null);
    }
  };

  const modal = detail
    ? <StockDetailBody detail={detail} onClose={close} />
    : error
      ? <StockDetailError name={error.name} message={error.message} onClose={close} />
      : loading
        ? <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/40 p-4" onClick={close}>
            <div role="dialog" aria-modal="true" aria-label="正在读取个股详情" className="w-full max-w-sm rounded border border-line bg-surface p-4" onClick={(event) => event.stopPropagation()}>
              <p role="status" className="text-sm text-muted">正在读取个股详情…</p>
              <button type="button" onClick={close} className="mt-3 text-sm text-brand">取消</button>
            </div>
          </div>
        : null;
  return { openDetail, loading, modal: modal ? <div ref={dialogHost}>{modal}</div> : null };
}

// eslint-disable-next-line react-refresh/only-export-components -- 既有共享常量/函数导出，单独拆文件超出本次机械清理
export { fmt };
