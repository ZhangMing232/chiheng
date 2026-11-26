/**
 * 这个文件是干什么的：
 * 旧路由兼容。2026-11-26 前瞻回验并入了「今天该干什么」页（/today#proof），
 * 本文件不再渲染页面，进来直接送过去——书签、外部链接不断链。
 *
 * 你需要知道的：
 * - 前瞻回验的核心（落档对照 + 命中率）现在是 /today 的 ③ 前瞻自证区块。
 * - 口径回算、账本对照等次要块已按用户要求砍掉。
 * - 正文已搬到 routes/today.tsx，改功能去那边。
 */

import { createFileRoute, redirect } from "@tanstack/react-router";

export const Route = createFileRoute("/huiyan")({
  beforeLoad: () => {
    throw redirect({ to: "/today", hash: "#proof" });
  },
});
