import { createFileRoute, Navigate } from "@tanstack/react-router";

/** 旧小组群聊页已收口到今日页四人作战室（2026-12-29）。 */
export const Route = createFileRoute("/group")({ component: () => <Navigate to="/today" replace /> });
