/** 旧涨跌分布地址保留可达，落到每日复盘中合并后的分布区块。 */
import { createFileRoute, redirect } from "@tanstack/react-router";

export const Route = createFileRoute("/review/breadth")({
  beforeLoad: () => {
    throw redirect({ to: "/review", hash: "market-breadth", replace: true });
  },
});
