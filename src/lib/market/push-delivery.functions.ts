/**
 * 这个文件是干什么的：
 * 设置页读「自动投递账本」的网页入口。只回服务端格式化好的最近若干行，
 * 不回 token、不回正文、不回股票建议——账本本身也只存这些安全字段。
 *
 * 为什么单独一个 serverFn：账本模块在函数里动态 import node:fs，
 * 直接从组件 import 会把 fs 带进客户端 graph；经 serverFn 动态 import 才安全
 * （照 digest-status / mail.functions 的现成模式）。
 */

import { createServerFn } from "@tanstack/react-start";
import type { PushDeliveryView } from "./push-delivery.ts";

export const getPushDeliveries = createServerFn({ method: "GET" }).handler(
  async (): Promise<{ rows: PushDeliveryView[]; ok: boolean }> => {
    try {
      const { readPushDeliveries } = await import("./push-delivery.ts");
      return { rows: await readPushDeliveries(30), ok: true };
    } catch {
      // 加载失败和「还没有记录」分开：ok=false 让页面给出明确提示。
      return { rows: [], ok: false };
    }
  },
);
