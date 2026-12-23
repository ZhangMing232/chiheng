/**
 * 这个文件是干什么的：
 * 旧路由兼容。市场三池已并入「盯盘」工作区，本文件不渲染独立信号页。
 *
 * 你需要知道的：
 * - 书签、手机桌面快捷方式里的旧链接靠这层不断链。
 * - 旧的收盘信号 URL 进入盯盘市场事实视图，日期参数带到归档选择器。
 */

import { createFileRoute, redirect } from "@tanstack/react-router";

export const Route = createFileRoute("/signals")({
  // 本路由没有 validateSearch，search 的静态类型是 {}；旧链接带不带 date 都要能接，
  // 按宽松字典读，传给目标子页（它自己有日期格式校验）。
  beforeLoad: ({ search }) => {
    const date = (search as Record<string, unknown>).date;
    throw redirect({ to: "/watch", search: typeof date === "string" && date ? { date } : {} });
  },
});
