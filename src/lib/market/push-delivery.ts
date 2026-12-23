/**
 * 这个文件是干什么的：
 * 本机「自动投递账本」——每次自动任务真正走到发送决策时，记一行事实：
 * 什么任务、哪天、几点开始/完成、发没发出去、走的哪个通道、失败/跳过原因。
 *
 * 为什么单开这个模块（2026-12-22）：
 * 之前设置页只有「通道配置状态」和日报的 `.daily-digest-last.json` 单点状态，
 * 盘中提醒（前瞻/买单/热榜/周对账/开仓卖出）只在 data/serve.log 留痕。
 * 配置好了 ≠ 真送达；没有一份按次可查的账，用户分不清「没到点」「没内容」
 * 还是「推送失败」。这里补的就是这份账。**只记录真实自动运行，不主动发任何消息。**
 *
 * 纪律（写之前先读这段）：
 * 1. **发送函数返回成功才记成功**：result 由调用方传入的 sent:boolean 决定，
 *    本模块不猜、不把「没报错」当成功；失败/跳过原样记，便于下轮重试。
 * 2. **账本错误绝不影响发送/交易/记账**：所有写入都包在 try/catch 里，
 *    写不进去只 console.warn，不抛、不改 stamp、不碰任何业务文件。
 * 3. **不记 token / 正文 / 股票建议**：只收任务名、日期、时间、结果、通道、
 *    一句短原因；reason 过 sanitizeReason() 剥掉 token 样式和换行并截断。
 * 4. 追加写 JSONL（一行一条）：多个短命进程（记账每分钟、launchd 日任务）
 *    并发写互不覆盖；读侧合并同一天同一结果的重复记录，避免刷屏。
 * 5. 服务端专用：fs 一律在函数里动态 import，不顶层 import node 内置，
 *    免得被 serverFn 引用后进客户端 graph 守门（照 digest-status.ts 的规矩）。
 */

import { pushAttemptDecision } from "./push-delivery-decision.ts";

export type PushDeliveryTask =
  | "forecast-morning" // 前瞻观察（09:20）
  | "auction-buys" // 竞价买入单（review-auction / push-buys）
  | "theme-heat" // 题材热度榜（15:10，launchd）
  | "weekly-reconcile" // 周对账（周一，launchd）
  | "open-event" // 开仓事件（record-journal）
  | "exit-event" // 卖出事件（record-journal）
  | "daily-digest" // 收盘日报（sendDailyDigest）
  | "preflight" // 早盘自检（preflight.ts）
  | "market-scan" // 盘中扫描：无新仓说明 / 打板扫描 / 形态温度计 / 策略选股提醒
  | "system-alert"; // 判决、预算闸、进度、闸门/回滚等系统提醒

export type PushDeliveryResult = "sent" | "failed" | "skipped" | "unknown";

export type PushDeliveryChannel = "wechat" | "mail" | "wechat+mail" | "none";

export type PushDeliveryRecord = {
  id: string;
  task: PushDeliveryTask;
  /** 计划日 / 交易日期 YYYY-MM-DD；拿不到就是 null，不编 */
  planDate: string | null;
  startedAt: string;
  finishedAt: string;
  result: PushDeliveryResult;
  channel: PushDeliveryChannel;
  /** 短原因摘要（已脱敏）；成功通常没有 */
  reason: string | null;
};

const TASKS: readonly PushDeliveryTask[] = [
  "forecast-morning",
  "auction-buys",
  "theme-heat",
  "weekly-reconcile",
  "open-event",
  "exit-event",
  "daily-digest",
  "preflight",
  "market-scan",
  "system-alert",
];
const RESULTS: readonly PushDeliveryResult[] = ["sent", "failed", "skipped", "unknown"];
const CHANNELS: readonly PushDeliveryChannel[] = ["wechat", "mail", "wechat+mail", "none"];
const LOG_NAME = "push-delivery-ledger.jsonl";

export function pushDeliveryLogPath(): string {
  const dir = process.env.CHIHENG_DATA_DIR ?? `${process.cwd()}/data`;
  return `${dir}/${LOG_NAME}`;
}

/** 给网页看的一行：所有时间在服务端格式化成字符串，组件不解析 ISO（#418）。 */
export type PushDeliveryView = {
  id: string;
  when: string;
  task: string;
  group: "digest" | "intraday" | "system";
  result: PushDeliveryResult;
  resultLabel: string;
  channel: string;
  reason: string;
  planDate: string;
  count: number;
};

const TASK_LABEL: Record<PushDeliveryTask, string> = {
  "forecast-morning": "前瞻观察",
  "auction-buys": "竞价买入单",
  "theme-heat": "题材热度榜",
  "weekly-reconcile": "周对账",
  "open-event": "开仓事件",
  "exit-event": "卖出事件",
  "daily-digest": "收盘日报",
  preflight: "开市自检",
  "market-scan": "盘中扫描",
  "system-alert": "系统提醒",
};
const RESULT_LABEL: Record<PushDeliveryResult, string> = {
  sent: "已送达",
  failed: "发送失败",
  skipped: "已跳过",
  unknown: "原因未知",
};
const CHANNEL_LABEL: Record<PushDeliveryChannel, string> = {
  wechat: "微信",
  mail: "邮件",
  "wechat+mail": "微信+邮件",
  none: "无通道",
};

/**
 * 把任意原因文本压成一句安全短摘要：去换行、剥 email / token 样式、
 * 截断到 120 字。我们不把标题/正文/股票建议传进来，这里只是第二道防线。
 */
export function sanitizeReason(input: string | null | undefined): string | null {
  if (input == null) return null;
  let s = String(input)
    .replace(/[\r\n\t]+/g, " ")
    .replace(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g, "[邮箱已隐藏]")
    .replace(/\b(token|password|pass|授权码|api[_-]?key)\s*[:=]\s*\S+/gi, "$1=[已隐藏]")
    .replace(/\b[A-Fa-f0-9]{24,}\b/g, "[长串已隐藏]")
    .replace(/\s+/g, " ")
    .trim();
  if (!s) return null;
  if (s.length > 120) s = `${s.slice(0, 117)}…`;
  return s;
}

/** 发送函数返回 true 才算送达；false 一律记失败，原因由调用方给（给不出就写未知）。 */
export function resultFromSent(sent: boolean): "sent" | "failed" {
  return sent ? "sent" : "failed";
}

/** 跳过原因可判定 → skipped；判不出 → unknown（「明确记未知」）。 */
export function resultFromSkip(reason: string | null | undefined): "skipped" | "unknown" {
  return sanitizeReason(reason) ? "skipped" : "unknown";
}

/** 日报通道数组 → 账本通道值。空数组 = 没配通道，不是送达。 */
export function channelFromDigest(channels: readonly ("mail" | "wechat")[]): PushDeliveryChannel {
  const hasMail = channels.includes("mail");
  const hasWechat = channels.includes("wechat");
  if (hasMail && hasWechat) return "wechat+mail";
  if (hasMail) return "mail";
  if (hasWechat) return "wechat";
  return "none";
}

function newId(): string {
  return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
}

export type NoteInput = {
  task: PushDeliveryTask;
  planDate?: string | null;
  startedAt?: string;
  result: PushDeliveryResult;
  channel?: PushDeliveryChannel;
  reason?: string | null;
};

/**
 * 记一行。**永不抛**：写盘失败只 warn，绝不改变发送/交易/记账结果。
 * skipped 同日同任务同原因只记第一条——盘中每分钟的「无内容」不刷屏。
 */
export async function notePushDelivery(input: NoteInput): Promise<void> {
  // 整个函数体都在 try 里：连动态 import 失败都不许冒出去影响发送/交易/记账。
  try {
    const fs = await import("node:fs/promises");
    const dir = process.env.CHIHENG_DATA_DIR ?? `${process.cwd()}/data`;
    const target = pushDeliveryLogPath();
    const now = new Date().toISOString();
    const rec: PushDeliveryRecord = {
      id: newId(),
      task: TASKS.includes(input.task) ? input.task : "daily-digest",
      planDate: typeof input.planDate === "string" ? input.planDate.slice(0, 10) : null,
      startedAt: input.startedAt ?? now,
      finishedAt: now,
      result: RESULTS.includes(input.result) ? input.result : "unknown",
      channel: CHANNELS.includes(input.channel ?? "wechat") ? (input.channel ?? "wechat") : "wechat",
      reason: sanitizeReason(input.reason),
    };
    await fs.mkdir(dir, { recursive: true });
    // skipped 的去重只在「真要追加」时读一次尾部；读不到无所谓，最坏多一条重复行。
    if (rec.result === "skipped" || rec.result === "unknown") {
      const key = `${rec.task}|${rec.planDate}|${rec.result}|${rec.reason ?? ""}`;
      let seen = false;
      try {
        const raw = await fs.readFile(target, "utf8");
        for (const line of raw.split("\n").slice(-400)) {
          if (!line) continue;
          try {
            const old = JSON.parse(line) as Partial<PushDeliveryRecord>;
            const oldKey = `${old.task}|${old.planDate ?? null}|${old.result ?? ""}|${old.reason ?? ""}`;
            if (oldKey === key) {
              seen = true;
              break;
            }
          } catch {
            /* 坏行跳过 */
          }
        }
      } catch {
        seen = false;
      }
      if (seen) return;
    }
    await fs.appendFile(target, `${JSON.stringify(rec)}\n`, { mode: 0o600 });
  } catch (error) {
    // 绝不抛：账本是可观测性，不是发送/交易/记账的一环。
    console.warn(`[push-delivery] 账本写入失败（不影响发送）: ${error instanceof Error ? error.message : String(error)}`);
  }
}

/** 便捷封装：拿到 sendPushPlus 的布尔返回值就记一条。 */
export async function notePushAttempt(input: {
  task: PushDeliveryTask;
  planDate?: string | null;
  startedAt?: string;
  sent: boolean;
  channel?: PushDeliveryChannel;
  errorSummary?: string;
  /** 成功时也可留一句任务类别；只做区分，不收正文。 */
  successReason?: string;
}): Promise<void> {
  await notePushDelivery({
    task: input.task,
    planDate: input.planDate,
    startedAt: input.startedAt,
    result: resultFromSent(input.sent),
    channel: input.channel ?? "wechat",
    reason: input.sent
      ? sanitizeReason(input.successReason)
      : sanitizeReason(input.errorSummary) ?? "发送函数返回失败（原因未知）",
  });
}

/**
 * 用纯判定封装发送结果：true=已送达，无 token=跳过，false=失败。
 * 调用方需先读 token；这里不读文件、不改 stamp、不重试。
 */
export async function notePushSend(input: {
  task: PushDeliveryTask;
  planDate?: string | null;
  startedAt?: string;
  sent: boolean;
  hasToken: boolean;
  category: string;
  /** 失败时可给更具体的短原因；未配置 token 仍统一记跳过。 */
  failureReason?: string;
}): Promise<void> {
  const decision = pushAttemptDecision({
    sent: input.sent,
    hasToken: input.hasToken,
    category: input.category,
  });
  await notePushDelivery({
    task: input.task,
    planDate: input.planDate,
    startedAt: input.startedAt,
    result: decision.result,
    reason: decision.result === "failed" && input.failureReason ? input.failureReason : decision.reason,
  });
}

/** 便捷封装：因无内容/休市/去重跳过；原因给不出就记 unknown。 */
export async function notePushSkip(input: {
  task: PushDeliveryTask;
  planDate?: string | null;
  reason?: string | null;
}): Promise<void> {
  await notePushDelivery({
    task: input.task,
    planDate: input.planDate,
    result: resultFromSkip(input.reason),
    channel: "none",
    reason: input.reason ?? null,
  });
}

/** 读取最近的投递记录：坏行跳过、字段校验、同一天同结果合并计数，最新在前。 */
export async function readPushDeliveries(limit = 30): Promise<PushDeliveryView[]> {
  const fs = await import("node:fs/promises");
  let raw: string;
  try {
    raw = await fs.readFile(pushDeliveryLogPath(), "utf8");
  } catch (error) {
    // 没有账本是正常空状态；权限/IO 失败要交给 serverFn 呈现明确的加载错误。
    if ((error as NodeJS.ErrnoException)?.code === "ENOENT") return [];
    throw error;
  }
  const rows: PushDeliveryRecord[] = [];
  for (const line of raw.split("\n")) {
    if (!line) continue;
    try {
      const d = JSON.parse(line) as Record<string, unknown>;
      if (!TASKS.includes(d.task as PushDeliveryTask)) continue;
      if (!RESULTS.includes(d.result as PushDeliveryResult)) continue;
      if (!CHANNELS.includes(d.channel as PushDeliveryChannel)) continue;
      if (typeof d.startedAt !== "string" || typeof d.finishedAt !== "string") continue;
      if (d.planDate != null && typeof d.planDate !== "string") continue;
      rows.push({
        id: typeof d.id === "string" ? d.id : "",
        task: d.task as PushDeliveryTask,
        planDate: (d.planDate as string | null) ?? null,
        startedAt: d.startedAt,
        finishedAt: d.finishedAt,
        result: d.result as PushDeliveryResult,
        channel: d.channel as PushDeliveryChannel,
        reason: typeof d.reason === "string" ? d.reason : null,
      });
    } catch {
      /* 坏行不影响其它记录 */
    }
  }

  // 合并同一天、同任务、同结果、同原因的重复行（盘中每分钟的跳过只显示一条 + 次数）。
  const merged = new Map<string, PushDeliveryView & { finishedAt: string }>();
  for (const r of rows) {
    const key = `${r.task}|${r.planDate}|${r.result}|${r.reason ?? ""}|${r.channel}`;
    const prev = merged.get(key);
    if (prev) {
      prev.count += 1;
      if (r.finishedAt > prev.finishedAt) {
        prev.finishedAt = r.finishedAt;
        // 显示时间跟着最新的那条走，否则合并后列表时间会停在旧记录上。
        prev.when = formatWhen(r.finishedAt);
      }
      continue;
    }
    const when = formatWhen(r.finishedAt);
    merged.set(key, {
      id: r.id,
      when,
      task: TASK_LABEL[r.task],
      group: r.task === "daily-digest"
        ? "digest"
        : r.task === "system-alert" || r.task === "preflight"
          ? "system"
          : "intraday",
      result: r.result,
      resultLabel: RESULT_LABEL[r.result],
      channel: CHANNEL_LABEL[r.channel],
      reason: r.reason ?? "",
      planDate: r.planDate ?? "",
      count: 1,
      finishedAt: r.finishedAt,
    });
  }
  return [...merged.values()]
    .sort((a, b) => b.finishedAt.localeCompare(a.finishedAt))
    .slice(0, Math.max(1, limit))
    .map(({ finishedAt: _finishedAt, ...view }) => view);
}

/** 服务端格式化时间；坏时间戳不崩，给个占位。 */
export function formatWhen(iso: string): string {
  const t = Date.parse(iso);
  if (!Number.isFinite(t)) return "时间未知";
  return new Date(t).toLocaleString("zh-CN", {
    timeZone: "Asia/Shanghai",
    hour12: false,
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
  });
}
