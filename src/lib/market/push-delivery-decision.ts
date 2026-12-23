/**
 * 投递账本的纯判定：把「发送结果 / 调度闸门 / 配置缺失」映射成账本状态。
 * 只做分类，不发消息、不写文件、不改任何 stamp 或重试行为。
 */

export type PushAttemptInput = {
  /** sendPushPlus 的布尔返回值；只有 true 才算送达。 */
  sent: boolean;
  /** 调用前用 readPushToken 读到的配置状态。 */
  hasToken: boolean;
  /** 任务类别，用于一句短原因；不收正文、标题或建议内容。 */
  category: string;
};

export type PushAttemptDecision = {
  result: "sent" | "skipped" | "failed";
  reason: string;
};

export function pushAttemptDecision(input: PushAttemptInput): PushAttemptDecision {
  if (input.sent) return { result: "sent", reason: input.category };
  // 没配 token 时 sendPushPlus 会静默返回 false；这不是接口失败，不能记成 failed。
  if (!input.hasToken) return { result: "skipped", reason: `${input.category}：未配置 token，跳过` };
  return { result: "failed", reason: `${input.category}推送失败` };
}

export type PushGateInput = {
  category: string;
  duplicate?: boolean;
  marketClosed?: boolean;
  noContent?: boolean;
  dataUnreadable?: boolean;
};

export type PushGateDecision = { result: "skipped" | "unknown"; reason: string };

/**
 * 调度闸门：只有能确定的原因才记 skipped；读不到数据且原因不明记 unknown。
 * 顺序固定：先去重，再休市，再无内容，最后数据不可读。
 */
export function pushGateDecision(input: PushGateInput): PushGateDecision | null {
  if (input.duplicate) return { result: "skipped", reason: `${input.category}：今日已推送或去重跳过` };
  if (input.marketClosed) return { result: "skipped", reason: `${input.category}：休市或不在推送窗口` };
  if (input.noContent) return { result: "skipped", reason: `${input.category}：没有符合条件的内容` };
  if (input.dataUnreadable) return { result: "unknown", reason: `${input.category}：数据读不到，未走到发送` };
  return null;
}
