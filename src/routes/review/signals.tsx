import { createFileRoute, redirect } from "@tanstack/react-router";

/** 旧收盘信号页并入盯盘；保留历史日期参数供旧书签使用。 */
export const Route = createFileRoute("/review/signals")({
  validateSearch: (search: Record<string, unknown>): { date?: string } => {
    const date = typeof search.date === "string" && /^\d{4}-\d{2}-\d{2}$/.test(search.date) ? search.date : "";
    return date ? { date } : {};
  },
  beforeLoad: ({ search }) => {
    throw redirect({ to: "/watch", search: search.date ? { date: search.date } : {}, replace: true });
  },
});
