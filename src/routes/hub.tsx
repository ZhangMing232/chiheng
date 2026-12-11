/**
 * /hub → /strategies/positions 重定向。
 *
 * 2026-12-11：账本总览原本是独立页，用户「这些页面都要放到一起」——
 * 于是把「一本账本多种策略」面板并进持仓页做第一个 tab，账本相关的一切都在一页。
 * 本地址保留重定向，旧书签和内链不断。
 */

import { createFileRoute, redirect } from "@tanstack/react-router";

export const Route = createFileRoute("/hub")({
  beforeLoad: () => {
    throw redirect({ to: "/strategies/positions", replace: true });
  },
});
