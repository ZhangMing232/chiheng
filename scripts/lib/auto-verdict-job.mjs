/**
 * 自动判决任务的状态机、并发锁、受控重试与完成标记工具。
 *
 * 为什么单独抽成纯 .mjs：
 *   1. record-journal.ts（每分钟短命父进程）与 auto-verdict.ts（detached 长耗时子进程）
 *      需要共享同一套状态文件读写、PID 存活性检查与重试冷却逻辑。
 *   2. 父进程在 spawn + unref 后很快退出，无法等待 detached 子进程的 exit 事件；
 *      因此完成标记（.auto-verdict-<day>.stamp）只能由 auto-verdict.ts 在完整成功后写入，
 *      而若子进程崩溃未写回状态，下一轮父进程靠 PID 存活探测将其收口为 failed 并按冷却重试。
 */

import { randomUUID } from "node:crypto";
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";

export const AUTO_VERDICT_MAX_ATTEMPTS = 4;
export const AUTO_VERDICT_RETRY_DELAYS_MS = [5 * 60_000, 15 * 60_000, 30 * 60_000];
// 两阶段判决各自最多 3 次、每次子任务 30 分钟，并带重试间隔；
// stale 必须高于整轮最坏运行时，否则父进程会把仍在运行的合法子进程误判为失败并并发启动第二轮。
export const AUTO_VERDICT_STALE_RUNNING_MS = 4 * 60 * 60_000;
export const AUTO_VERDICT_ORPHAN_NO_PID_MS = 10_000;

/**
 * @typedef {Object} AutoVerdictState
 * @property {string} day
 * @property {"running" | "failed" | "done"} status
 * @property {string | null} runId
 * @property {number | null} pid
 * @property {number} attempts
 * @property {number | null} startedAt
 * @property {number | null} updatedAt
 * @property {number | null} finishedAt
 * @property {number | null} nextRetryAt
 * @property {number | null} exitCode
 * @property {string | null} error
 * @property {boolean} factorDone
 * @property {boolean} [exhaustedLogged]
 * @property {boolean} [corrupt]
 */

/** @param {string} [dataDir] @returns {string} */
export function resolveAutoVerdictDir(dataDir) {
  const base = dataDir ?? process.env.CHIHENG_DATA_DIR ?? join(process.cwd(), "data");
  return join(base, "backtest");
}

/** @param {string} stampDir @param {string} day @returns {string} */
export function autoVerdictStampPath(stampDir, day) {
  return join(stampDir, `.auto-verdict-${day}.stamp`);
}

/** @param {string} stampDir @param {string} day @returns {string} */
export function autoVerdictStatePath(stampDir, day) {
  return join(stampDir, `.auto-verdict-${day}.json`);
}

/**
 * 原子写 JSON，防止短命父进程退出或并发读取时看到半截文件。
 * @param {string} filePath
 * @param {string} content
 */
function writeAtomicText(filePath, content) {
  mkdirSync(join(filePath, ".."), { recursive: true });
  const tmp = `${filePath}.tmp-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2)}`;
  writeFileSync(tmp, content, "utf8");
  renameSync(tmp, filePath);
}

/**
 * @param {string} stampDir
 * @param {string} day
 * @param {AutoVerdictState} state
 */
function writeAutoVerdictState(stampDir, day, state) {
  writeAtomicText(autoVerdictStatePath(stampDir, day), `${JSON.stringify(state, null, 2)}\n`);
}

/** @param {number} pid @returns {boolean} */
export function defaultIsPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    // EPERM 说明进程仍存在（仅权限受限）；ESRCH 说明进程已不存在。
    return Boolean(err && typeof err === "object" && "code" in err && err.code === "EPERM");
  }
}

/** @param {number} attempts @param {number[]} [retryDelaysMs] @returns {number} */
export function retryDelayForAttempt(attempts, retryDelaysMs = AUTO_VERDICT_RETRY_DELAYS_MS) {
  if (!Array.isArray(retryDelaysMs) || retryDelaysMs.length === 0) return 5 * 60_000;
  const idx = Math.max(0, Math.min(retryDelaysMs.length - 1, attempts - 1));
  return retryDelaysMs[idx] ?? 5 * 60_000;
}

/**
 * 读取指定交易日的自动判决任务状态。
 * 只有 .stamp 文件存在（或 state.status === "done"）才代表当晚完整成功。
 * @param {string} stampDir
 * @param {string} day
 * @returns {AutoVerdictState | null}
 */
export function readAutoVerdictState(stampDir, day) {
  const stamp = autoVerdictStampPath(stampDir, day);
  const stateFile = autoVerdictStatePath(stampDir, day);
  const hasStamp = existsSync(stamp);

  /** @type {AutoVerdictState | null} */
  let parsed = null;
  let corrupt = false;
  if (existsSync(stateFile)) {
    try {
      const raw = JSON.parse(readFileSync(stateFile, "utf8"));
      if (
        raw &&
        typeof raw === "object" &&
        (raw.status === "running" || raw.status === "failed" || raw.status === "done")
      ) {
        parsed = /** @type {AutoVerdictState} */ (raw);
      } else {
        corrupt = true;
      }
    } catch {
      corrupt = true;
    }
  }

  if (hasStamp) {
    if (parsed && parsed.status === "done") return parsed;
    return {
      day,
      status: "done",
      runId: parsed?.runId ?? null,
      pid: parsed?.pid ?? null,
      attempts: parsed?.attempts ?? 1,
      startedAt: parsed?.startedAt ?? null,
      updatedAt: parsed?.updatedAt ?? null,
      finishedAt: parsed?.finishedAt ?? null,
      nextRetryAt: null,
      exitCode: 0,
      error: null,
      factorDone: parsed?.factorDone ?? true,
    };
  }

  if (corrupt) {
    return {
      day,
      status: "failed",
      runId: null,
      pid: null,
      attempts: 1,
      startedAt: null,
      updatedAt: null,
      finishedAt: null,
      nextRetryAt: 0,
      exitCode: 1,
      error: "状态文件损坏，等待重试恢复",
      factorDone: false,
      corrupt: true,
    };
  }

  return parsed;
}

/**
 * record-journal 触发前调用：判断是否应当启动新一轮 auto-verdict。
 * - 已完成（done / .stamp 存在）→ skip(done)
 * - 仍在运行且 PID 存活未超时 → skip(running)
 * - 上次运行中但 PID 已死/超时 → 先收口为 failed 并记录冷却时间
 * - 处于冷却期 → skip(cooldown)
 * - 达到每日最大尝试次数 → skip(exhausted)
 * - 否则占位写入 status="running" + runId → launch
 *
 * @param {{
 *   stampDir: string,
 *   day: string,
 *   now?: number,
 *   isPidAlive?: (pid: number) => boolean,
 *   maxAttempts?: number,
 *   retryDelaysMs?: number[],
 *   staleRunningMs?: number,
 *   orphanNoPidMs?: number,
 * }} options
 * @returns {{
 *   action: "launch" | "skip",
 *   reason?: "done" | "running" | "cooldown" | "exhausted",
 *   attempt?: number,
 *   maxAttempts: number,
 *   runId?: string,
 *   factorDone?: boolean,
 *   waitMs?: number,
 *   logOnce?: boolean,
 *   state: AutoVerdictState | null,
 *   recoveredFromCrash: boolean,
 * }}
 */
function prepareAutoVerdictLaunchLocked(options) {
  const {
    stampDir,
    day,
    now = Date.now(),
    isPidAlive = defaultIsPidAlive,
    maxAttempts = AUTO_VERDICT_MAX_ATTEMPTS,
    retryDelaysMs = AUTO_VERDICT_RETRY_DELAYS_MS,
    staleRunningMs = AUTO_VERDICT_STALE_RUNNING_MS,
    orphanNoPidMs = AUTO_VERDICT_ORPHAN_NO_PID_MS,
  } = options;

  let state = readAutoVerdictState(stampDir, day);
  if (state?.status === "done") {
    return { action: "skip", reason: "done", state, maxAttempts, recoveredFromCrash: false };
  }

  let recoveredFromCrash = false;
  if (state?.status === "running") {
    const pid = state.pid;
    const hasPid = typeof pid === "number" && Number.isInteger(pid) && pid > 0;
    const elapsed = now - (state.startedAt ?? now);
    const alive = hasPid ? isPidAlive(pid) : elapsed < orphanNoPidMs;
    const expired = elapsed > staleRunningMs;

    if (alive && !expired) {
      return { action: "skip", reason: "running", state, maxAttempts, recoveredFromCrash: false };
    }

    const attempts = Math.max(1, state.attempts ?? 1);
    const delayMs = retryDelayForAttempt(attempts, retryDelaysMs);
    const reasonText = expired
      ? "上次判决超时未写回结果（视为失败）"
      : hasPid
        ? `子进程 pid=${pid} 已退出但未写回结果（视为失败）`
        : "上次启动未记录到子进程 PID（视为失败）";
    state = {
      ...state,
      day,
      status: "failed",
      attempts,
      updatedAt: now,
      finishedAt: now,
      nextRetryAt: now + delayMs,
      exitCode: state.exitCode ?? 1,
      error: reasonText,
      exhaustedLogged: false,
    };
    writeAutoVerdictState(stampDir, day, state);
    recoveredFromCrash = true;
  }

  if (state?.status === "failed") {
    const attempts = Math.max(1, state.attempts ?? 1);
    if (attempts >= maxAttempts) {
      const logOnce = !state.exhaustedLogged;
      if (logOnce) {
        state = { ...state, exhaustedLogged: true, updatedAt: now };
        writeAutoVerdictState(stampDir, day, state);
      }
      return {
        action: "skip",
        reason: "exhausted",
        state,
        maxAttempts,
        recoveredFromCrash,
        logOnce,
      };
    }

    const nextRetryAt = state.nextRetryAt ?? 0;
    if (now < nextRetryAt) {
      return {
        action: "skip",
        reason: "cooldown",
        state,
        maxAttempts,
        waitMs: nextRetryAt - now,
        recoveredFromCrash,
      };
    }
  }

  const attempt = (state?.attempts ?? 0) + 1;
  const runId = randomUUID();
  /** @type {AutoVerdictState} */
  const nextState = {
    day,
    status: "running",
    runId,
    pid: null,
    attempts: attempt,
    startedAt: now,
    updatedAt: now,
    finishedAt: null,
    nextRetryAt: null,
    exitCode: null,
    error: null,
    factorDone: Boolean(state?.factorDone),
    exhaustedLogged: false,
  };
  writeAutoVerdictState(stampDir, day, nextState);

  return {
    action: "launch",
    attempt,
    maxAttempts,
    runId,
    factorDone: nextState.factorDone,
    state: nextState,
    recoveredFromCrash,
  };
}

/**
 * 跨进程互斥：record-journal 可在相邻 tick 或多个 runner 间重入，原子 rename
 * 只能防半截文件，不能防两个进程同时读到旧状态并各自启动。锁只覆盖同步状态决策。
 * @param {string} stampDir
 * @param {string} day
 * @param {number} now
 * @returns {(() => void) | null}
 */
function acquireAutoVerdictLock(stampDir, day, now) {
  mkdirSync(stampDir, { recursive: true });
  const lockPath = `${autoVerdictStatePath(stampDir, day)}.lock`;
  for (let attempt = 0; attempt < 2; attempt += 1) {
    let fd;
    try {
      fd = openSync(lockPath, "wx", 0o600);
      writeFileSync(fd, JSON.stringify({ pid: process.pid, createdAt: now }), "utf8");
      return () => {
        try {
          closeSync(fd);
        } catch {
          // 锁清理失败不应遮蔽主流程。
        }
        try {
          unlinkSync(lockPath);
        } catch {
          // 锁清理失败不应遮蔽主流程。
        }
      };
    } catch (err) {
      if (fd != null) {
        try {
          closeSync(fd);
        } catch {
          // 已关闭或已失效的描述符可忽略。
        }
        try {
          unlinkSync(lockPath);
        } catch {
          // 竞争进程可能已经清理锁文件。
        }
      }
      if (!(err && typeof err === "object" && "code" in err && err.code === "EEXIST")) throw err;

      let ageMs = 0;
      let lockPid = null;
      try {
        const raw = JSON.parse(readFileSync(lockPath, "utf8"));
        lockPid = Number.isInteger(raw?.pid) ? raw.pid : null;
        ageMs = Math.max(0, now - statSync(lockPath).mtimeMs);
      } catch {
        try {
          ageMs = Math.max(0, now - statSync(lockPath).mtimeMs);
        } catch {
          continue;
        }
      }
      const lockAlive = lockPid ? defaultIsPidAlive(lockPid) : ageMs < AUTO_VERDICT_ORPHAN_NO_PID_MS;
      if (lockAlive || ageMs < AUTO_VERDICT_ORPHAN_NO_PID_MS) return null;
      try {
        unlinkSync(lockPath);
      } catch {
        return null;
      }
    }
  }
  return null;
}

/** @param {Parameters<typeof prepareAutoVerdictLaunchLocked>[0]} options */
export function prepareAutoVerdictLaunch(options) {
  const now = options.now ?? Date.now();
  const release = acquireAutoVerdictLock(options.stampDir, options.day, now);
  if (!release) {
    return {
      action: "skip",
      reason: "running",
      state: readAutoVerdictState(options.stampDir, options.day),
      maxAttempts: options.maxAttempts ?? AUTO_VERDICT_MAX_ATTEMPTS,
      recoveredFromCrash: false,
    };
  }
  try {
    return prepareAutoVerdictLaunchLocked(options);
  } finally {
    release();
  }
}

/**
 * 父进程 spawn 后回填子进程 PID。
 * 仅当磁盘状态仍是同一个 runId 且处于 running 时才写入，避免覆盖已完成/已失败的快退出子进程结果。
 * @param {{ stampDir: string, day: string, runId: string, pid: number, now?: number }} params
 * @returns {boolean}
 */
export function attachAutoVerdictPid({ stampDir, day, runId, pid, now = Date.now() }) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  const current = readAutoVerdictState(stampDir, day);
  if (!current || current.runId !== runId || current.status !== "running") return false;
  writeAutoVerdictState(stampDir, day, { ...current, pid, updatedAt: now });
  return true;
}

/**
 * 子进程启动后登记自身 PID 与运行态，并返回续跑上下文（是否已过因子阶段、当前第几次尝试）。
 * @param {{ stampDir: string, day: string, runId?: string | null, pid?: number, now?: number }} params
 * @returns {{ attempt: number, factorDone: boolean, alreadyDone: boolean, staleRun?: boolean }}
 */
export function markAutoVerdictStarted({ stampDir, day, runId, pid = process.pid, now = Date.now() }) {
  const current = readAutoVerdictState(stampDir, day);
  if (current && current.status === "done") {
    return { attempt: current.attempts ?? 1, factorDone: Boolean(current.factorDone), alreadyDone: true };
  }
  if (runId && (!current || current.runId !== runId)) {
    return { attempt: current?.attempts ?? 1, factorDone: Boolean(current?.factorDone), alreadyDone: false, staleRun: true };
  }
  const attempt = Math.max(1, current?.attempts ?? 1);
  const factorDone = Boolean(current?.factorDone);
  /** @type {AutoVerdictState} */
  const nextState = {
    day,
    status: "running",
    runId: runId ?? current?.runId ?? randomUUID(),
    pid,
    attempts: attempt,
    startedAt: current?.startedAt ?? now,
    updatedAt: now,
    finishedAt: null,
    nextRetryAt: null,
    exitCode: null,
    error: null,
    factorDone,
    exhaustedLogged: false,
  };
  writeAutoVerdictState(stampDir, day, nextState);
  return { attempt, factorDone, alreadyDone: false };
}

/**
 * 只有完整判决成功时才写 status="done" 与 .auto-verdict-<day>.stamp。
 * @param {{ stampDir: string, day: string, runId?: string | null, factorDone?: boolean, now?: number }} params
 * @returns {boolean}
 */
export function markAutoVerdictDone({ stampDir, day, runId, factorDone = true, now = Date.now() }) {
  const current = readAutoVerdictState(stampDir, day);
  // 旧的 detached 子进程可能在新一轮已进入 failed/running 后才退出；
  // 只要带 runId 就必须严格匹配，禁止旧轮覆盖新轮状态或写完成 stamp。
  if (runId && (!current || current.runId !== runId)) {
    return false;
  }
  /** @type {AutoVerdictState} */
  const nextState = {
    day,
    status: "done",
    runId: runId ?? current?.runId ?? null,
    pid: current?.pid ?? process.pid,
    attempts: Math.max(1, current?.attempts ?? 1),
    startedAt: current?.startedAt ?? now,
    updatedAt: now,
    finishedAt: now,
    nextRetryAt: null,
    exitCode: 0,
    error: null,
    factorDone: Boolean(factorDone || current?.factorDone),
    exhaustedLogged: false,
  };
  writeAutoVerdictState(stampDir, day, nextState);
  writeAtomicText(autoVerdictStampPath(stampDir, day), String(now));
  return true;
}

/**
 * 标记本轮失败并计算下次受控重试时间；绝不写 .stamp。
 * 若因子阶段本次已成功，保留 factorDone=true 供下轮仅补跑策略/基因组判决。
 * @param {{
 *   stampDir: string,
 *   day: string,
 *   runId?: string | null,
 *   exitCode?: number,
 *   error?: string,
 *   factorDone?: boolean,
 *   now?: number,
 *   retryDelaysMs?: number[],
 * }} params
 * @returns {boolean}
 */
export function markAutoVerdictFailed({
  stampDir,
  day,
  runId,
  exitCode = 1,
  error = "自动判决失败",
  factorDone,
  now = Date.now(),
  retryDelaysMs = AUTO_VERDICT_RETRY_DELAYS_MS,
}) {
  const current = readAutoVerdictState(stampDir, day);
  if (current?.status === "done") return false;
  if (runId && (!current || current.runId !== runId)) {
    return false;
  }
  const attempts = Math.max(1, current?.attempts ?? 1);
  const delayMs = retryDelayForAttempt(attempts, retryDelaysMs);
  /** @type {AutoVerdictState} */
  const nextState = {
    day,
    status: "failed",
    runId: runId ?? current?.runId ?? null,
    pid: current?.pid ?? null,
    attempts,
    startedAt: current?.startedAt ?? now,
    updatedAt: now,
    finishedAt: now,
    nextRetryAt: now + delayMs,
    exitCode: exitCode ?? 1,
    error: String(error || "自动判决失败"),
    factorDone: factorDone ?? Boolean(current?.factorDone),
    exhaustedLogged: false,
  };
  writeAutoVerdictState(stampDir, day, nextState);
  return true;
}
