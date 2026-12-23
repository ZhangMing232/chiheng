/**
 * 这个文件是干什么的：
 * 自动判决回测的包装器。record-journal 收盘封印后把它 detached 拉起，它：
 *   0. 先过数据审计闸（data-audit.ts）——行情快照/K 线缓存有 block 级问题就
 *      不跑、推微信叫人，带病出数比不出数害人
 *   1. 快照待验队列状态
 *   2. 跑一轮 BT_FACTOR=1 回测（判决产物照常落 data/backtest + 队列更新）
 *   3. 跑一轮策略/基因组判决（scripts/strategy-verdict.ts：全池 2646 只，
 *      BT_GENOME=1 把待判的策略 spec 一起注册进同一轮回测，判完写回
 *      data/strategy-genome.json + data/strategy-verdicts.json）
 *   4. 结束后对比状态变化：有过关 / 淘汰就 PushPlus 推给主人（挑战者判决
 *      本来就在推，因子判决以前没人通知——过了 6 关这种大事不能靠人刷页面发现）
 *
 * 为什么策略判决要单独跑一轮、而不是合并进因子那轮：**因子 6 关协议的样本口径是
 * 预登记的**（BT_SAMPLE 默认 300）。改成 2646 就把因子层的口径改了，历史 1390 行
 * 判决没法比。宁可多跑一遍——暖缓存实测 17 秒。
 *
 * 用法（一般由 record-journal 触发，也可以手动重跑）：
 *   node --experimental-strip-types --import ./scripts/alias.mjs scripts/auto-verdict.ts
 *   AUTO_VERDICT_SKIP_FACTOR=1 node ... scripts/auto-verdict.ts   # 只跑策略/基因组判决
 */

import { spawn } from "node:child_process";
import { readQueue } from "@/lib/market/factor-queue";
import { readGenome } from "@/lib/market/strategy-genome";
import { readPushToken, sendPushPlus } from "@/lib/market/push";
import { runDataAudit } from "@/lib/market/data-audit";
import {
  AUTO_VERDICT_MAX_ATTEMPTS,
  markAutoVerdictDone,
  markAutoVerdictFailed,
  markAutoVerdictStarted,
  resolveAutoVerdictDir,
} from "./lib/auto-verdict-job.mjs";

const scheduledDay = process.env.CHIHENG_AUTO_VERDICT_DAY || null;
const scheduledRunId = process.env.CHIHENG_AUTO_VERDICT_RUN_ID || null;
const stampDir = resolveAutoVerdictDir();

/**
 * 判决提醒的发送 + 账本记录。没有 token 记「跳过」，发送函数拒绝记「失败」；
 * 不改变原来「何时才通知」的判断，也不重试。
 */
async function notifyVerdict(title: string, content: string, category: string): Promise<boolean> {
  const { notePushSend, notePushDelivery } = await import("@/lib/market/push-delivery");
  const startedAt = new Date().toISOString();
  const hasToken = Boolean(await readPushToken());
  try {
    const sent = hasToken ? await sendPushPlus(title, content, "txt") : false;
    await notePushSend({ task: "system-alert", startedAt, sent, hasToken, category });
    return sent;
  } catch (error) {
    await notePushDelivery({
      task: "system-alert",
      startedAt,
      result: "failed",
      reason: `${category}推送异常：${error instanceof Error ? error.message : String(error)}`,
    });
    // 账本只记录，不能把发送/读配置异常吞成「没发出去」。
    throw error;
  }
}

// 跑一轮回测子进程，返回退出码（spawn 异常或 kill 兜底均算失败）。
function runChildScript(label: string, args: string[], env: Record<string, string | undefined>): Promise<number> {
  return new Promise((resolve) => {
    let settled = false;
    const finish = (code: number) => {
      if (settled) return;
      settled = true;
      resolve(code);
    };
    const child = spawn(process.execPath, args, { env, stdio: "inherit" });
    // 兜底：回测卡住不能挂一夜（虽然不阻塞记账，但会占着运行锁让当天不重跑）。
    const killer = setTimeout(() => {
      console.error(`[auto-verdict] ${label}超 30 分钟未结束，强杀`);
      child.kill("SIGKILL");
    }, 30 * 60_000);
    child.on("error", (err) => {
      clearTimeout(killer);
      console.error(`[auto-verdict] ${label}启动异常: ${err.message}`);
      finish(1);
    });
    child.on("exit", (code) => {
      clearTimeout(killer);
      finish(code ?? 1);
    });
  });
}

function runBacktestOnce(): Promise<number> {
  return runChildScript(
    "因子判决回测",
    ["--experimental-strip-types", "--import", "./scripts/alias.mjs", "scripts/backtest.ts"],
    { ...process.env, BT_FACTOR: "1" },
  );
}

/**
 * 策略/基因组判决：跑 scripts/strategy-verdict.ts。
 * 它自己会起一轮全池回测（BT_SAMPLE=2646 + BT_GENOME=1 + BT_DUMP），算出信噪比，
 * 写 data/strategy-verdicts.json（策略闸读它）和 data/strategy-genome.json
 * （基因组候选的 promoted/rejected 落盘，近亲封禁靠这个学「什么死过」）。
 */
function runStrategyVerdict(): Promise<number> {
  return runChildScript(
    "策略/基因组判决回测",
    ["--experimental-strip-types", "--import", "./scripts/alias.mjs", "scripts/strategy-verdict.ts"],
    { ...process.env },
  );
}

// 行情接口（腾讯 K 线）会间歇性 TLS 断连/超时——网络一抖当晚判决就静默缺席。
// 这里自愈：失败等 90s 重跑，最多 3 次；三次都败则标失败交由外层受控间隔重试。
const MAX_ATTEMPTS = 3;

/** 跑一轮带重试的回测。label 只用于日志。 */
async function runWithRetry(label: string, run: () => Promise<number>): Promise<number> {
  let exitCode = 1;
  for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
    exitCode = await run();
    console.log(`[auto-verdict] ${label} 退出码 ${exitCode}（第 ${attempt}/${MAX_ATTEMPTS} 次）`);
    if (exitCode === 0) break;
    if (attempt < MAX_ATTEMPTS) {
      console.log("[auto-verdict] 90s 后重试…");
      await new Promise((r) => setTimeout(r, 90_000));
    }
  }
  return exitCode;
}

let currentFactorDone = false;
let finalized = false;

function recordFailure(exitCode: number, reason: string) {
  if (!scheduledDay || finalized) return;
  finalized = true;
  markAutoVerdictFailed({
    stampDir,
    day: scheduledDay,
    runId: scheduledRunId,
    exitCode,
    error: reason,
    factorDone: currentFactorDone,
  });
}

function recordSuccess() {
  if (!scheduledDay || finalized) return;
  finalized = true;
  markAutoVerdictDone({
    stampDir,
    day: scheduledDay,
    runId: scheduledRunId,
    factorDone: currentFactorDone,
  });
}

for (const sig of ["SIGINT", "SIGTERM"] as const) {
  process.on(sig, () => {
    console.error(`[auto-verdict] 失败：收到信号 ${sig}，中止并标记待重试`);
    recordFailure(143, `收到终止信号 ${sig}`);
    process.exit(1);
  });
}

async function main(): Promise<number> {
  let attempt = 1;
  if (scheduledDay) {
    const started = markAutoVerdictStarted({
      stampDir,
      day: scheduledDay,
      runId: scheduledRunId,
    });
    if (started.alreadyDone) {
      console.log(`[auto-verdict] ${scheduledDay} 今日已完成判决，跳过重复执行`);
      finalized = true;
      return 0;
    }
    if (started.staleRun) {
      console.error(`[auto-verdict] 旧判决进程 ${scheduledRunId ?? "?"} 已失效，当前状态属于另一轮，立即退出`);
      return 1;
    }
    attempt = started.attempt;
    currentFactorDone = started.factorDone;
    console.log(
      `[auto-verdict] 启动：${scheduledDay}（第 ${attempt}/${AUTO_VERDICT_MAX_ATTEMPTS} 次，pid=${process.pid}，runId=${scheduledRunId ?? "manual"}）`,
    );
  } else {
    console.log(`[auto-verdict] 启动：手动模式（pid=${process.pid}）`);
  }

  const shouldNotifyFailure = !scheduledDay || attempt >= AUTO_VERDICT_MAX_ATTEMPTS;

  // 数据审计闸（学 risk/data_audit.py 的 FAIL 熔断）：数据不可信就不跑判决——
  // 带病出数比不出数害人。block 级不过 → 记录失败待受控重试（仅手动或耗尽重试时推微信）。
  const audit = await runDataAudit();
  if (!audit.pass) {
    const lines = audit.blocks.map((c) => `${c.id} ${c.label}：${c.detail}`);
    if (shouldNotifyFailure && (await readPushToken())) {
      await notifyVerdict("赤轨数据审计熔断", ["今晚因子判决回测已阻断：", ...lines, "修复后将自动重试或手动重跑 auto-verdict"].join("\n"), "数据审计熔断");
    }
    console.error(`[auto-verdict] 失败：数据审计未过，判决回测阻断：\n${lines.map((l) => `  ${l}`).join("\n")}`);
    recordFailure(2, "数据审计未过");
    return 2;
  }
  for (const w of audit.warns) console.log(`[auto-verdict] 审计警告 ${w.id} ${w.label}：${w.detail}（不挡跑）`);

  const before = new Map((await readQueue()).entries.map((e) => [e.id, e.status]));
  // 基因组候选的状态也要快照——策略判决会把 proposed 变成 promoted/rejected，
  // 那是大事，得跟因子的过关/淘汰一起推给主人。
  const genomeBefore = new Map((await readGenome()).list.map((c) => [c.id, c.status]));
  console.log(`[auto-verdict] 运行中：队列 ${before.size} 条，基因组候选 ${genomeBefore.size} 个`);

  // ① 因子 6 关判决。跳过开关是为了「只跑策略/基因组判决」时不去动因子队列
  //（因子判决会改队列状态，那是实盘候选池，不能随手重跑）。
  // 若本交易日前次尝试已完整跑过因子判决、仅策略判决失败，本轮跳过因子避免重复改队列。
  const envSkipFactor = process.env.AUTO_VERDICT_SKIP_FACTOR === "1";
  if (envSkipFactor) {
    console.log("[auto-verdict] 跳过因子判决（AUTO_VERDICT_SKIP_FACTOR=1）");
  } else if (currentFactorDone) {
    console.log("[auto-verdict] 今日前次尝试已通过因子判决，本轮跳过因子阶段直接补跑策略/基因组判决");
  } else {
    const exitCode = await runWithRetry("因子判决回测", runBacktestOnce);
    if (exitCode !== 0) {
      const msg = `今晚因子判决回测失败（退出码 ${exitCode}，已内置重试 ${MAX_ATTEMPTS} 次），多半是行情接口网络抖动。`;
      if (shouldNotifyFailure && (await readPushToken())) {
        await notifyVerdict("赤轨因子判决失败", `${msg} 已达到当日重试上限，请手动重跑 auto-verdict。`, "因子判决失败");
      }
      console.error(`[auto-verdict] 失败：${msg}`);
      recordFailure(exitCode, `因子判决回测失败（退出码 ${exitCode}）`);
      return 1;
    }
    currentFactorDone = true;
  }

  // ② 策略/基因组判决（另一个全池回测）。
  // 若失败：若因子刚跑过，仍把因子状态变化推送出去，但整体任务标记为失败以触发下轮仅补跑策略判决。
  const verdictExit = await runWithRetry("策略/基因组判决回测", runStrategyVerdict);

  const after = (await readQueue()).entries;
  const changedTo = (status: string) => after.filter((e) => e.status === status && before.get(e.id) !== status);
  const passed = changedTo("passed");
  const tombstoned = changedTo("tombstone");

  if (!envSkipFactor && (passed.length > 0 || tombstoned.length > 0)) {
    if (!(await readPushToken())) {
      // token 空着时 sendPushPlus 会静默跳过——这里大声说一次，不然主人以为推了其实没推。
      console.log("[auto-verdict] 有过关/淘汰，但 push-config.json 没填 token，推送跳过（去 /选股页 设置里填）");
    }
    const lines = [
      ...passed.map((e) => `✅ 过 6 关：${e.name}（${e.id}）——进入实盘候选`),
      ...tombstoned.map((e) => `❌ 淘汰：${e.name}（${e.id}）`),
    ];
    const sent = await notifyVerdict("赤轨因子判决", lines.join("\n"), "因子判决");
    console.log(sent ? `[auto-verdict] 已推送 ${lines.length} 条判决` : "[auto-verdict] 判决推送未发出，结果已落盘");
  } else {
    console.log(`[auto-verdict] 无过关/淘汰，不打扰`);
  }

  if (verdictExit !== 0) {
    const errMsg = `策略/基因组判决回测失败（退出码 ${verdictExit}）`;
    console.error(`[auto-verdict] 失败：${errMsg}，保留因子结果并等待下轮受控重试（或手动跑 scripts/strategy-verdict.ts）。`);
    if (shouldNotifyFailure && (await readPushToken())) {
      await notifyVerdict("赤轨策略判决失败", `${errMsg}（已达重试上限），请手动排查或重跑 strategy-verdict.ts。`, "策略判决失败");
    }
    recordFailure(verdictExit, errMsg);
    return 1;
  }

  // 基因组候选的状态变化（策略判决写的）。promoted = 站住了（聚类 |t|≥2 且前后同向）；
  // rejected = 判死（t 没到线，或前后半段翻脸，或回测判不了）。
  const genomeAfter = (await readGenome()).list;
  const genomeChanged = genomeAfter.filter((c) => genomeBefore.get(c.id) !== c.status);
  const genomePromoted = genomeChanged.filter((c) => c.status === "promoted");
  const genomeRejected = genomeChanged.filter((c) => c.status === "rejected");

  if (genomeChanged.length > 0) {
    if (!(await readPushToken())) {
      console.log(`[auto-verdict] 有策略判决，但 push-config.json 没填 token，推送跳过（去 /选股页 设置里填）`);
    }
    const lines = [
      ...genomePromoted.map((c) => `✅ 策略站住了：${c.name}（${c.id}）——${c.verdict?.reason ?? ""}`),
      ...genomeRejected.map((c) => `❌ 策略判死：${c.name}（${c.id}）——${c.verdict?.reason ?? ""}`),
    ];
    const sent = await notifyVerdict("赤轨策略判决", lines.join("\n"), "策略判决");
    console.log(sent ? `[auto-verdict] 已推送 ${lines.length} 条策略判决` : "[auto-verdict] 策略判决推送未发出，结果已落盘");
  } else {
    console.log(`[auto-verdict] 无策略判决变化，不打扰`);
  }

  recordSuccess();
  console.log(`[auto-verdict] 成功：完整判决完成${scheduledDay ? `（${scheduledDay} 第 ${attempt} 次）` : ""}`);
  return 0;
}

try {
  const code = await main();
  if (code !== 0) process.exit(code);
} catch (err) {
  const message = err instanceof Error ? err.message : String(err);
  console.error("[auto-verdict] 失败：未捕获异常:", err);
  recordFailure(1, `未捕获异常：${message}`);
  process.exit(1);
}
