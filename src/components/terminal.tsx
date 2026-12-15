/**
 * 这个文件是干什么的：
 * 盯盘界面的几块通用零件：横条行情、扁平卡片、区块标题、数字。
 * 选股页、消息页、持仓页都用它们，这样三个页面的层级和密度是一个调子。
 *
 * 你需要知道的：
 * 版式参考财联社和同花顺的盯盘页，取的是它们共同的三点：
 *
 * 1. **行情是一条横带，不是一堆卡片。** 指数横着排、一眼扫完，涨跌色直接上色。
 * 2. **层次靠分隔线，不靠阴影。** 卡片是扁的（4px 圆角）、边框 1px；
 *    同一页里只有「正在动的东西」才给阴影。
 * 3. **数字密而不乱。** 全部等宽（tabular-nums），小数点对齐；
 *    颜色只表达涨跌，不表达好坏——红涨绿跌是这个项目的既有约定，别改。
 *
 * 颜色一律走 tokens（--color-up / --color-down / --color-warn / --color-line …），
 * 不要在组件里写死色值，否则深浅色两套主题会对不上。
 */
import type { ReactNode } from "react";

/** 涨跌幅 → 文字颜色。A 股约定：红涨绿跌。 */
// eslint-disable-next-line react-refresh/only-export-components -- 既有共享常量/函数导出，单独拆文件超出本次机械清理
export function pctClass(value: number | null | undefined): string {
  if (value == null || !Number.isFinite(value) || value === 0) return "text-muted";
  return value > 0 ? "text-up" : "text-down";
}

/** 一块扁平面板。盯盘页的基本容器。 */
/**
 * 卡片外壳。
 *
 * 头部是「标题 + 右侧 note」。**窄屏（390px）两者会抢宽度**：原来不换行、父级又
 * overflow-hidden，结果 note 右边被裁掉半句（2026-11-11 手机截图发现，前瞻回验页
 * 最明显）。现在头部 flex-wrap、note 加 min-w-0，窄屏时 note 掉到下一行；
 * 宽屏放得下就不换行，版式不变。
 */
export function Panel({
  id,
  title,
  note,
  action,
  children,
  className = "",
  bodyClassName = "",
}: {
  /** 锚点跳转要用到（资金页每个区块都有 id，目录点一下滚过去） */
  id?: string;
  title?: ReactNode;
  note?: ReactNode;
  action?: ReactNode;
  children: ReactNode;
  className?: string;
  bodyClassName?: string;
}) {
  return (
    <section id={id} className={`overflow-hidden rounded-lg border border-line bg-surface ${className}`}>
      {title ? (
        <header className="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-1 border-b border-line px-3 py-2">
          {/* 效果图签名：标题前的朱砂竖条。品牌色四用法之一（顶栏线 / 名字旁竖条 /
              焦点环 / 选中垫底），这里统一给全站卡片标题加，整站立刻「像效果图」。 */}
          <h2 className="flex items-center gap-2 text-sm font-medium text-fg">
            <span className="h-3.5 w-[3px] shrink-0 rounded-full bg-brand" aria-hidden />
            {title}
          </h2>
          <div className="flex min-w-0 flex-wrap items-baseline gap-2 text-xs text-muted">
            {note}
            {action}
          </div>
        </header>
      ) : null}
      <div className={bodyClassName}>{children}</div>
    </section>
  );
}

/**
 * 进度条。挑战者进化 / 因子实验这类「跑到第几步」的地方用，
 * 比单纯一行「n/30」更一眼能看出进度。颜色走 token，不写死。
 * value 是 0–1 的比例（不是百分比），自动夹到 [0,1]。
 */
export function Prog({
  value,
  tone = "brand",
  className = "",
}: {
  value: number;
  tone?: "brand" | "accent";
  className?: string;
}) {
  const pct = Math.max(0, Math.min(100, value * 100));
  return (
    <div
      className={`h-1.5 w-full overflow-hidden rounded-full bg-surface-2 ${className}`}
      role="progressbar"
      aria-valuenow={Math.round(pct)}
      aria-valuemin={0}
      aria-valuemax={100}
    >
      <div
        className={"h-full " + (tone === "accent" ? "bg-accent" : "bg-brand")}
        style={{ width: `${pct}%` }}
      />
    </div>
  );
}

/**
 * 横条行情。指数、板块、持仓概览都用它。
 *
 * 财联社那种一眼扫完的排法：一格一个标的，名称在上、价格和涨跌幅在同一行，
 * 涨跌幅用色块底（红底/绿底）而不是只有字色——余光扫过去就能分出红绿。
 */
export function Tape({
  items,
  className = "",
}: {
  items: { id: string; name: string; price: number | null; pct: number | null; extra?: ReactNode }[];
  className?: string;
}) {
  return (
    <div className={`flex overflow-x-auto scroll-slim ${className}`}>
      {items.map((item) => (
        <div
          key={item.id}
          className="flex min-w-[7.5rem] shrink-0 flex-col gap-0.5 border-r border-line px-2.5 py-1.5 last:border-r-0"
        >
          <span className="truncate text-xs text-muted">{item.name}</span>
          <span className="flex items-baseline gap-1.5">
            <span className="text-sm font-medium tabular-nums text-fg">
              {item.price == null ? "—" : item.price.toFixed(2)}
            </span>
            {/* 涨跌幅上色块：余光扫过去就能分出红绿，不用逐个数字去读 */}
            <span
              className={`rounded px-1 py-px text-xs font-medium tabular-nums ${
                item.pct == null || item.pct === 0
                  ? "bg-surface-2 text-muted"
                  : item.pct > 0
                    ? "bg-up-soft text-up"
                    : "bg-down-soft text-down"
              }`}
            >
              {item.pct == null ? "—" : `${item.pct > 0 ? "+" : ""}${item.pct.toFixed(2)}%`}
            </span>
          </span>
          {item.extra}
        </div>
      ))}
    </div>
  );
}

/**
 * 一个数字格子。盯盘页的统计条由它拼出来。
 *
 * label 在上、值在下——和页面其他地方一致，扫的时候值在同一水平线上。
 */
export function Stat({
  label,
  value,
  tone,
  hint,
  className = "",
}: {
  label: string;
  value: ReactNode;
  /** 传 pctClass 的结果；不给就是中性色 */
  tone?: string;
  hint?: ReactNode;
  className?: string;
}) {
  return (
    <div className={`px-3 py-2 ${className}`}>
      <div className="text-xs text-muted">{label}</div>
      <div className={`mt-0.5 text-base font-medium tabular-nums ${tone ?? "text-fg"}`}>{value}</div>
      {hint ? <div className="mt-0.5 text-xs text-muted">{hint}</div> : null}
    </div>
  );
}

/** 状态小标签。「持有 / T+1 / 止损 / 卖出」这类。 */
export function Tag({
  children,
  tone = "muted",
}: {
  children: ReactNode;
  tone?: "muted" | "up" | "down" | "warn" | "brand";
}) {
  const map = {
    muted: "bg-surface-2 text-muted",
    up: "bg-up-soft text-up",
    down: "bg-down-soft text-down",
    warn: "bg-warn-soft text-warn",
    brand: "bg-brand-soft text-brand-text",
  } as const;
  return <span className={`rounded px-1 py-px text-xs ${map[tone]}`}>{children}</span>;
}

/**
 * 表格外壳。盯盘页的表格都要横向滚（列多），滚动容器统一在这里，
 * 免得每处都写一遍 overflow-x-auto scroll-slim。
 *
 * caption 是给读屏器的表格名字，视觉上藏起来（sr-only）。表格没有名字时，
 * 读屏器只能念「表格，3 列 12 行」，听的人不知道这是持仓还是资金流向。
 * 每张表都要给，这是 §7 可及性的要求，不是可选的润色。
 */
export function Table({
  children,
  caption,
  className = "",
}: {
  children: ReactNode;
  caption?: string;
  className?: string;
}) {
  return (
    <div className={`overflow-x-auto scroll-slim ${className}`}>
      <table className="w-full text-sm">
        {caption ? <caption className="sr-only">{caption}</caption> : null}
        {children}
      </table>
    </div>
  );
}

// eslint-disable-next-line react-refresh/only-export-components -- 既有共享常量/函数导出，单独拆文件超出本次机械清理
export function thClass(extra = ""): string {
  return `px-2.5 py-1.5 text-right text-xs font-normal text-muted ${extra}`;
}

// eslint-disable-next-line react-refresh/only-export-components -- 既有共享常量/函数导出，单独拆文件超出本次机械清理
export function tdClass(extra = ""): string {
  return `px-2.5 py-1.5 text-right tabular-nums ${extra}`;
}
