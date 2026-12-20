/**
 * 这个文件是干什么的：
 * Mac 上把赤轨跑起来的进程：打开本机网页，并按时启动纸面记账。
 *
 * 你需要知道的：
 * 登录这台 Mac 之后，由安装好的自启项拉起来；双击赤轨.app 时如果服务没开，也会再拉一次。
 * 启动时立刻记一次账，之后大约每分钟再记一次，直到你把服务停掉。
 * 网页默认在本机 8787 端口。同一局域网可以用这台电脑的 IP 加端口打开。
 * 还没构建过会直接退出，并提示先执行 npm install && npm run build:mac。
 * 记账只把纸面买卖写进 data/books，不会向券商下真实委托。日常选股不用改这里。
 */

import { spawn, execFileSync } from "node:child_process";
import { existsSync, readdirSync, statSync, readFileSync, writeFileSync, unlinkSync, mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { MARKET_HOLIDAYS } from "../src/lib/market/market-holidays.mjs";
import { watchRetryableChild } from "./lib/retryable-child.mjs";

// 日志前缀带完整日期（2026-11-15 补）：serve.log 跨天追加写，旧格式只有 HH:MM 或
// 无前缀，几万行叠一起分不清哪天。统一给本进程自己的 console 输出加上海日期。

// ── 定点清理基础设施（2026-12-15 任务书 007）──────────────────────
// 原来 shutdown 只 clear 了 11 个定时器，漏了 21 个；退出窗口内定时回调还会继续
// spawn 子进程。现在所有 setInterval 走 every() 进注册表，所有 spawn 走 spawnT()
// 进子进程表——shutdown 一次清全部、等在飞子进程退出、闸住后续 spawn。

/** 上海时间当天 YYYY-MM-DD（不依赖主机时区）。 */
function shDay(now = new Date()) {
  return new Intl.DateTimeFormat("sv-SE", { timeZone: "Asia/Shanghai", year: "numeric", month: "2-digit", day: "2-digit" }).format(now);
}
/** 上海时间的分钟数 0~1439（不依赖主机时区）。 */
function shMinutes(now = new Date()) {
  const parts = new Intl.DateTimeFormat("en-GB", { timeZone: "Asia/Shanghai", hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).formatToParts(now);
  const h = Number(parts.find((p) => p.type === "hour")?.value ?? 0);
  const m = Number(parts.find((p) => p.type === "minute")?.value ?? 0);
  return h * 60 + m;
}

let shuttingDown = false;
const _timers = new Set();
function every(fn, ms) {
  const t = setInterval(fn, ms);
  _timers.add(t);
  return t;
}
const _children = new Set();
function spawnT(...args) {
  if (shuttingDown) {
    // 已经进入退出流程：不许再起新子进程（返回一个哑对象，调用方的 .on() 安全空转）。
    return { on() {}, once() {}, kill() {}, stdout: null, stderr: null, pid: undefined };
  }
  const child = spawn(...args);
  _children.add(child);
  child.once("exit", () => _children.delete(child));
  child.once("error", () => _children.delete(child));
  return child;
}

const logPrefix = () => `[${new Date(Date.now() + 8 * 3_600_000).toISOString().slice(0, 10)} ${new Date().toLocaleTimeString("zh-CN", { hour12: false, timeZone: "Asia/Shanghai", hour: "2-digit", minute: "2-digit" })}]`;
const rawLog = console.log.bind(console);
const rawError = console.error.bind(console);
console.log = (...args) => rawLog(logPrefix(), ...args);
console.error = (...args) => rawError(logPrefix(), ...args);

const entry = ".output/server/index.mjs";
if (!existsSync(entry)) {
  console.error("还没有本机构建。在项目目录运行：npm install && npm run build:mac");
  process.exit(1);
}

const port = process.env.PORT ?? "8787";
const host = process.env.HOST ?? "0.0.0.0";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const PID_FILE = join(ROOT, "data", "serve.pid");

/**
 * 周末和法定假日都休市。信号三件套（生成/审核/跟踪）和 K 线刷新、回测判决
 * 都不该在非交易日跑——2026-11-01（周日）实测 generate/review 照跑、照给主人
 * 推「今日信号」，就是缺了这个闸。
 *
 * 调度器与 session.ts 共用 market-holidays.mjs，新增休市日只改这一份表。
 * 必须放在文件靠前的位置：runAlerts() 在启动时就调用，会用到 isMarketOpen。
 */

function isMarketOpen(day) {
  if (MARKET_HOLIDAYS.has(day)) return false;
  // 12:00+08:00 = 04:00 UTC，getUTCDay 得到的就是上海星期几
  const wd = new Date(`${day}T12:00:00+08:00`).getUTCDay();
  return wd !== 0 && wd !== 6; // 0=周日 6=周六
}

/**
 * 只保证「同一台机器上只有一个赤轨 serve」在 8787 上。
 *
 * 以前的问题：旧 serve 没退干净（launchd 重拉、赤轨.app 又拉一次、手动起第二个），
 * 新 serve 一探端口被占就直接退出、留一句「端口被占用」——结果就是 8787 还活着、
 * 但偶尔会多出一个被 vite 自动加一的 8790，看着像「两个端口」。
 * 这里改成：启动先按 pidfile + 端口把**自己的**旧实例（含它没带走的 vite/nitro 子进程）
 * 找出来杀掉，再绑定 8787。只有 8787 被**不认识的进程**占着时才退让并报警，
 * 绝不擅自动别人的端口。
 */
function isAlive(pid) {
  try { process.kill(pid, 0); return true; } catch { return false; }
}
function isOurServe(pid) {
  if (!isAlive(pid)) return false;
  try {
    const cmd = execFileSync("ps", ["-p", String(pid), "-o", "args="], { encoding: "utf8" });
    return /home-server\.mjs|with-app-env\.mjs|vite|\.output\/server|server\/index\.mjs/.test(cmd);
  } catch { return false; }
}
async function killTree(pid) {
  try { process.kill(pid, "SIGTERM"); } catch { /* 进程已退出，没东西可杀 */ }
  for (let i = 0; i < 50; i++) {
    if (!isAlive(pid)) return;
    await new Promise((r) => setTimeout(r, 100));
  }
  try { process.kill(pid, "SIGKILL"); } catch { /* 同上，已退出 */ }
}
function parentOf(pid) {
  try { return Number(execFileSync("ps", ["-p", String(pid), "-o", "ppid="], { encoding: "utf8" }).trim()); } catch { return NaN; }
}
async function ensureSoleInstance() {
  mkdirSync(dirname(PID_FILE), { recursive: true });
  // 1) pidfile 指向的旧外层 serve（它本身不监听 8787，lsof 找不到，只能靠 pidfile）
  const pid = (() => { try { return Number(readFileSync(PID_FILE, "utf8").trim()); } catch { return NaN; } })();
  if (Number.isFinite(pid) && pid !== process.pid && isOurServe(pid)) await killTree(pid);
  // 2) 真正占着 8787 的是 vite/nitro 子进程：连它的外层一起清掉，
  //    否则外层（supervisor）会立刻又拉一个起来，端口还是抢不到。
  try {
    const holders = execFileSync("lsof", ["-iTCP:" + port, "-sTCP:LISTEN", "-t"], { encoding: "utf8" })
      .split("\n").map((s) => Number(s.trim())).filter((n) => Number.isFinite(n) && n !== process.pid);
    for (const h of holders) {
      if (!isOurServe(h)) continue;
      const ppid = parentOf(h);
      if (Number.isFinite(ppid) && ppid !== process.pid && isOurServe(ppid)) {
        try { process.kill(ppid, "SIGTERM"); } catch { /* 外层已不在 */ } // 让外层自己干净地退出（它会顺带带走子进程）
      }
      try { process.kill(h, "SIGKILL"); } catch { /* 已退出 */ } // 立刻释放 8787，不等外层慢吞吞收尾
    }
    if (holders.length) await new Promise((r) => setTimeout(r, 500));
  } catch { /* lsof 探不到监听者 = 没有要清的 */ }
}

let recording = false;
function record() {
  // 上一次记账还没跑完就跳过这一分钟，避免两个进程读到同一份旧账、
  // 各自把同一只股票再记一遍（读-改-写竞争）。
  if (recording) return;
  recording = true;
  const child = spawnT(process.execPath, ["--experimental-strip-types", "--import", "./scripts/alias.mjs", "scripts/record-journal.ts"], {
    stdio: "inherit",
  });
  child.on("exit", (code) => {
    recording = false;
    if (code) console.error(`record-journal exited ${code}`);
  });
}

record();
every(record, 60_000);

/**
 * 收盘后自选告警（A4 编排层）。
 *
 * 对标 Vibe-Research 的 notify.ts：到点跑任务 → 结果进收件箱。它的三条纪律照搬：
 *   1. 只在本程序运行时生效（服务没起就不会跑，界面上要原样说明）
 *   2. 门判定取不到时不跑（行情拉不到，run-alerts.ts 里留说明不产告警）
 *   3. 一天一次 + 24 小时去重（按本地日期记 ranDay，告警 id 带日期）
 *
 * 为什么挂在记账循环旁边：两个都是「服务活着才跑」的本机定时任务，
 * 复用同一个 60 秒心跳最省事，不必再装一个定时器。
 */
let alertRanDay = "";
function runAlerts() {
  const day = shDay(); // YYYY-MM-DD 本地日期
  if (alertRanDay === day) return; // 一天一次
  if (!isMarketOpen(day)) return; // 周末/假日休市，告警不跑
  const hour = Math.floor(shMinutes() / 60);
  if (hour < 15) return; // 没到收盘后不跑（告警是收盘核对）
  alertRanDay = day;
  const child = spawnT(
    process.execPath,
    ["--experimental-strip-types", "--import", "./scripts/alias.mjs", "scripts/run-alerts.ts"],
    { stdio: "inherit" },
  );
  child.on("exit", (code) => {
    if (code) console.error(`run-alerts exited ${code}（今天的自选告警没跑成，收件箱里会有说明）`);
  });
}
runAlerts();
every(runAlerts, 60_000);

/**
 * 每日信号：收盘后生成候选 → 竞价后审核 → 页面可见。
 * 同 runAlerts 的模式：60 秒心跳 + 日期去重。
 * 三步独立：K 线刷新 15:10 → 信号生成 15:30 → 竞价审核 9:26（次日竞价）。
 *
 * **去重必须跨重启**：内存里的 ranDay 在服务重启（包括每次 build:mac）就清零，
 * 于是 15:05 之后每重启一次就重扫一遍、重复推一条；审核更糟——重启后重跑会把
 * 收盘价当竞价价写回 reviewed.json。所以除了内存标记，还要拿**已产出的文件**当证据：
 * candidates.json 的 date 是我今天写的、reviewed.json 的 date 是今天，就不再跑。
 */
let signalGenRanDay = "";
let signalGenRunning = false;
let signalGenRetryDay = "";
let signalGenFailures = 0;
let signalGenRetryAfter = 0;
let signalReviewRanDay = "";
let klineRefreshRanDay = "";
let strategyVerdictRanDay = "";
let strategyVerdictRunning = false;
let strategyVerdictRetryDay = "";
let strategyVerdictFailures = 0;
let strategyVerdictRetryAfter = 0;

const RETRY_DELAYS_MS = [60_000, 5 * 60_000, 15 * 60_000, 30 * 60_000];
function retryDelayMs(failures) {
  return RETRY_DELAYS_MS[Math.min(Math.max(0, failures - 1), RETRY_DELAYS_MS.length - 1)];
}

/** 读 data/signals 下某个 json 的某个字段；文件不在 / 格式坏一律当「没有」。 */
function readSignalField(file, field) {
  try {
    const raw = readFileSync(join(process.cwd(), "data", "signals", file), "utf8");
    const parsed = JSON.parse(raw);
    const v = parsed?.[field];
    return typeof v === "string" ? v : null;
  } catch {
    return null;
  }
}
function readSignalFlag(file, field) {
  try {
    const raw = readFileSync(join(process.cwd(), "data", "signals", file), "utf8");
    return JSON.parse(raw)?.[field] === true;
  } catch {
    return false;
  }
}

/**
 * 收盘后全量刷新 K 线缓存。15:10 跑（收盘 10 分钟，腾讯日线已落定），
 * 让 15:30 的信号生成读到的是当天收盘，而不是上一次手动跑全池回测那天。
 *
 * 去重只用内存标记 + 幂等：脚本自身会按「最后 K 线早于最新交易日才重抓」，
 * 重启后即使重跑一次，也只是一轮轻量的「读文件比日期」no-op，不会重复拉数据。
 */
function runKlineRefresh() {
  const day = shDay();
  if (klineRefreshRanDay === day) return;
  if (!isMarketOpen(day)) return; // 休市不刷（没有新 K 线）
  const _m = shMinutes();
  const hour = Math.floor(_m / 60);
  const min = _m % 60;
  if (hour < 15 || (hour === 15 && min < 10)) return; // 15:10 后
  klineRefreshRanDay = day;
  const child = spawnT(
    process.execPath,
    ["--experimental-strip-types", "--import", "./scripts/alias.mjs", "scripts/refresh-kline.ts"],
    { stdio: "inherit" },
  );
  child.on("exit", (code) => {
    if (code) console.error("K 线刷新失败，信号生成会退回到旧缓存");
  });
}

/**
 * 收盘后刷新全池回测判决（data/strategy-verdicts.json）。15:15 跑（K 线刷新之后），
 * 供策略闸门读：线上 13 天样本测不出慢亏，回测 250 天信噪比才有统计功效。
 * 幂等：跑失败保留上一份判决文件。
 */
function runStrategyVerdict() {
  const day = shDay();
  if (strategyVerdictRanDay === day || strategyVerdictRunning || shuttingDown) return;
  if (!isMarketOpen(day)) return; // 休市不跑回测（数据没变）
  const _m = shMinutes();
  const hour = Math.floor(_m / 60);
  const min = _m % 60;
  if (hour < 15 || (hour === 15 && min < 15)) return; // 15:15 后
  if (strategyVerdictRetryDay !== day) {
    strategyVerdictRetryDay = day;
    strategyVerdictFailures = 0;
    strategyVerdictRetryAfter = 0;
  }
  if (Date.now() < strategyVerdictRetryAfter) return;
  strategyVerdictRunning = true;
  const child = spawnT(
    process.execPath,
    ["--experimental-strip-types", "--import", "./scripts/alias.mjs", "scripts/strategy-verdict.ts"],
    { stdio: "inherit" },
  );
  let settled = false;
  child.once("error", (err) => {
    if (settled) return;
    settled = true;
    strategyVerdictRunning = false;
    strategyVerdictFailures += 1;
    const delay = retryDelayMs(strategyVerdictFailures);
    strategyVerdictRetryAfter = Date.now() + delay;
    console.error(`回测判决启动失败，策略闸门沿用上一份 verdict；${Math.ceil(delay / 60_000)} 分钟后重试：${err.message}`);
  });
  child.once("exit", (code) => {
    if (settled) return;
    settled = true;
    strategyVerdictRunning = false;
    if (code === 0) {
      strategyVerdictRanDay = day;
      strategyVerdictFailures = 0;
      strategyVerdictRetryAfter = 0;
      return;
    }
    strategyVerdictFailures += 1;
    const delay = retryDelayMs(strategyVerdictFailures);
    strategyVerdictRetryAfter = Date.now() + delay;
    console.error(`回测判决刷新失败（exit ${code}），策略闸门沿用上一份 verdict；${Math.ceil(delay / 60_000)} 分钟后重试`);
  });
}

function runSignalGen() {
  const day = shDay();
  if (signalGenRanDay === day || signalGenRunning || shuttingDown) return;
  if (!isMarketOpen(day)) return; // 休市不生成信号
  const _m = shMinutes();
  const hour = Math.floor(_m / 60);
  const min = _m % 60;
  if (hour < 15 || (hour === 15 && min < 30)) return; // 15:30 后跑，等 15:10 的 K 线刷新完成
  if (signalGenRetryDay !== day) {
    signalGenRetryDay = day;
    signalGenFailures = 0;
    signalGenRetryAfter = 0;
  }
  if (Date.now() < signalGenRetryAfter) return;
  // 跨重启去重：今天已经写过候选文件就别再扫一遍（否则每重启一次多推一条）
  if (readSignalField("candidates.json", "date") === day) {
    signalGenRanDay = day;
    return;
  }
  signalGenRunning = true;
  const child = spawnT(
    process.execPath,
    ["--experimental-strip-types", "--import", "./scripts/alias.mjs", "scripts/generate-signals.ts"],
    { stdio: "inherit" },
  );
  let settled = false;
  child.once("error", (err) => {
    if (settled) return;
    settled = true;
    signalGenRunning = false;
    signalGenFailures += 1;
    const delay = retryDelayMs(signalGenFailures);
    signalGenRetryAfter = Date.now() + delay;
    console.error(`信号生成启动失败，${Math.ceil(delay / 60_000)} 分钟后重试：${err.message}`);
  });
  child.once("exit", (code) => {
    if (settled) return;
    settled = true;
    signalGenRunning = false;
    if (code === 0) {
      signalGenRanDay = day;
      signalGenFailures = 0;
      signalGenRetryAfter = 0;
      return;
    }
    signalGenFailures += 1;
    const delay = retryDelayMs(signalGenFailures);
    signalGenRetryAfter = Date.now() + delay;
    console.error(`信号生成失败（exit ${code}），${Math.ceil(delay / 60_000)} 分钟后重试`);
  });
}

/**
 * 上一次跑到哪天了 / 是不是正在跑。
 *
 * 去重标记**只在子进程成功退出后**才落，而且另开一个 running 标记挡住重入——
 * 以前是「spawn 之前就落标记」，跑挂了当天也不会再试，静默丢一天的审核。
 */
let signalReviewRunning = false;
let signalReviewRetryDay = "";
let signalReviewFailures = 0;
let signalReviewRetryAfter = 0;

function runSignalReview() {
  const day = shDay();
  if (signalReviewRanDay === day || signalReviewRunning || shuttingDown) return;
  if (!isMarketOpen(day)) return; // 休市无竞价，不审核
  const now = new Date();
  const _m = shMinutes(now);
  const hour = Math.floor(_m / 60);
  const min = _m % 60;
  // 只在 9:26~11:59 之间跑。
  // 早于 9:26：集合竞价还没出清，腾讯快照的「开盘价」要么是 0 要么是昨开，
  //   写进 reviewed.json 就是脏判决（而且旧标记会挡住当天补跑）。
  // 12 点以后：开盘价虽然不变，但再跑只会重复推送、白耗请求，没有新信息。
  // 旧写法 `if (!(hour === 9 && min >= 26) && hour < 9) return;` 漏了后半段，
  // 实测 9:00 / 9:20 / 10:00 / 15:05 / 19:00 全都会跑，只有 9 点前才跳过。
  if (hour < 9 || (hour === 9 && min < 26) || hour >= 12) return;
  if (signalReviewRetryDay !== day) {
    signalReviewRetryDay = day;
    signalReviewFailures = 0;
    signalReviewRetryAfter = 0;
  }
  if (Date.now() < signalReviewRetryAfter) return;
  // 跨重启去重：reviewed.json 已经是今天的，说明今天审核过了，重启不再重跑
  if (readSignalField("reviewed.json", "date") === day && readSignalFlag("reviewed.json", "pushesSent")) {
    signalReviewRanDay = day;
    return;
  }
  signalReviewRunning = true;
  const child = spawnT(
    process.execPath,
    ["--experimental-strip-types", "--import", "./scripts/alias.mjs", "scripts/review-auction.ts"],
    { stdio: "inherit" },
  );
  watchRetryableChild(child, {
    onSuccess: () => {
      signalReviewRunning = false;
      signalReviewRanDay = day;
      signalReviewFailures = 0;
      signalReviewRetryAfter = 0;
    },
    onFailure: (failure) => {
      signalReviewRunning = false;
      signalReviewFailures += 1;
      const delay = retryDelayMs(signalReviewFailures);
      signalReviewRetryAfter = Date.now() + delay;
      // 包括启动 error 和被信号终止（exit=null）；不落完成标记，退避后可重试。
      const why = failure.type === "error" ? failure.error.message : `exit ${failure.code}`;
      console.error(`竞价审核失败（${why}），${Math.ceil(delay / 60_000)} 分钟后重试`);
    },
  });
}

// ── 竞价买单推送（2026-11-27）：9:26 后把「今天能真实挂单成交的票」推微信。
// 与竞价审核解耦——只读 reviewed.json + 独立 stamp，审核因去重跳过也能补推，
// 避免「信号落盘了、用户微信一条没收到」（11-27 事故）。
let pushBuysRunning = false;
function runPushBuys() {
  if (pushBuysRunning) return;
  const day = shDay();
  if (!isMarketOpen(day)) return;
  const now = new Date();
  const _m = shMinutes(now);
  const hour = Math.floor(_m / 60);
  const min = _m % 60;
  if (hour < 9 || (hour === 9 && min < 26) || hour >= 12) return; // 9:26~12:00
  pushBuysRunning = true;
  const child = spawnT(
    process.execPath,
    ["--experimental-strip-types", "--import", "./scripts/alias.mjs", "scripts/push-buys.ts"],
    { stdio: "inherit" },
  );
  child.on("error", (err) => { console.error(`买单推送拉起失败:`, err.message); pushBuysRunning = false; });
  child.on("close", (code) => {
    pushBuysRunning = false;
    if (code) console.error(`买单推送失败（exit ${code}），下个 tick 重试`);
  });
}
every(runPushBuys, 60_000);

// ── 策略选股实时提醒（2026-12-20）：策略选出/更新候选时推完整信息（策略/股/买价/目标/止损/理由）。
// 脚本内部按名单快照去重，名单不变自动跳过，不打扰。
let strategySignalPushRunning = false;
function runStrategySignalPush() {
  if (strategySignalPushRunning) return;
  const day = shDay();
  if (!isMarketOpen(day)) return;
  const _m = shMinutes();
  const hour = Math.floor(_m / 60);
  const min = _m % 60;
  if (hour < 9 || (hour === 9 && min < 26) || hour >= 15) return; // 9:26~14:55
  strategySignalPushRunning = true;
  const child = spawnT(
    process.execPath,
    ["--experimental-strip-types", "--import", "./scripts/alias.mjs", "scripts/strategy-signal-push.ts"],
    { stdio: "inherit" },
  );
  child.on("error", (err) => { console.error(`策略选股推送拉起失败:`, err.message); strategySignalPushRunning = false; });
  child.on("close", (code) => {
    strategySignalPushRunning = false;
    if (code) console.error(`策略选股推送失败（exit ${code}），下个 tick 重试`);
  });
}
every(runStrategySignalPush, 60_000);

// ── 盘中无新仓说明推送（2026-12-15 任务书 003）：10:30 仍无新仓时说清挂单状态。
// 脚本内部卡 10:30~11:30 窗口 + stamp 每日一条，这里只管每分钟拉起（失败下轮重试）。
let pushNoOpenRunning = false;
function runPushNoOpen() {
  if (pushNoOpenRunning) return;
  const day = shDay();
  if (!isMarketOpen(day)) return;
  const hour = Math.floor(shMinutes() / 60);
  if (hour < 10 || hour > 11) return; // 脚本再精确卡 10:30~11:30
  pushNoOpenRunning = true;
  const child = spawnT(
    process.execPath,
    ["--experimental-strip-types", "--import", "./scripts/alias.mjs", "scripts/push-no-open.ts"],
    { stdio: "inherit" },
  );
  child.on("error", (err) => { console.error(`无新仓说明推送拉起失败:`, err.message); pushNoOpenRunning = false; });
  child.on("close", (code) => {
    pushNoOpenRunning = false;
    if (code) console.error(`无新仓说明推送失败（exit ${code}），下个 tick 重试`);
  });
}
every(runPushNoOpen, 60_000);

// ── 信号跟踪：每天收盘后（15:10）跑，拉昨日信号的次日涨跌
let signalTrackRanDay = "";
function runSignalTrack() {
  const day = shDay();
  if (signalTrackRanDay === day) return;
  if (!isMarketOpen(day)) return; // 休市无次日涨跌，不跟踪
  const hour = Math.floor(shMinutes() / 60);
  if (hour < 15) return;
  // 跨重启去重：trackedDate 是今天、且信号日不是今天 = 今天已经跟踪过了。
  // 两个条件都要（只看 trackedDate 会把「同日比较」那种脏数据也当成已完成）。
  const tSignal = readSignalField("tracking.json", "signalDate");
  const tTracked = readSignalField("tracking.json", "trackedDate");
  if (tTracked === day && tSignal !== day) {
    signalTrackRanDay = day;
    return;
  }
  signalTrackRanDay = day;
  const child = spawnT(
    process.execPath,
    ["--experimental-strip-types", "--import", "./scripts/alias.mjs", "scripts/track-signals.ts"],
    { stdio: "inherit" },
  );
  child.on("exit", (code) => {
    if (code) console.error("信号跟踪失败，明天再补跑");
  });
}

// ── 通达信盘后包：15:12 补最近 3 个自然日的全市场 OHLC 截面。
// 一个请求拿全市场，比逐只刷腾讯 K 线轻得多。当天包 404 是正常（收盘后数小时才发布），
// --back 2 保证至少能补到 T-1；脚本对已落盘日期自带幂等，重跑不会重复写。
// 形态台账读这些截面补最近日期，避免 kline 缓存「攒够 800 根就再也不更新」的滞后。
let tdxDailyRanDay = "";
function runTdxDaily() {
  const day = shDay();
  if (tdxDailyRanDay === day) return;
  if (!isMarketOpen(day)) return;
  const _m = shMinutes();
  const hour = Math.floor(_m / 60);
  const min = _m % 60;
  if (hour < 15 || (hour === 15 && min < 12)) return;
  tdxDailyRanDay = day;
  const child = spawnT("python3", ["scripts/fetch-tdx-package.py", "--back", "2"], { stdio: "inherit" });
  child.on("exit", (code) => {
    if (code) console.error("通达信盘后包没补成，形态台账会退回旧缓存（覆盖度会如实写进产出）");
  });
}

// ── 盘中三池：交易时段每 3 分钟采一次，只刷新「今天」的快取文件。
// 2026-11-12 用户要求盯盘实时，不要「今天打开看昨天的收盘定格」。
// 收盘定盘那次（runMarketSnapshot，15:12）照旧写归档并串下游，两条链路互不覆盖：
//   - 盘中：9:30~11:30 / 13:00~15:00，sealed=false，只写 limit-pools-today.json
//   - 收盘：>=15:12，sealed=true，写归档 + 算广度 + 下游
// 限速：一次采集是 3 个东财池串行 ×1300ms ≈ 4 秒；3 分钟一轮是实测 1.3s 间隔
// 能稳住的节奏，别改并发（开并发立刻 403）。页面轮询读本地文件，不额外打东财。
let lastIntradayAt = 0;
let intradayRunning = false;
function runIntradayPools() {
  const day = shDay();
  if (!isMarketOpen(day)) return;
  const now = new Date();
  const hm = shMinutes(now);
  const inSession = (hm >= 9 * 60 + 30 && hm <= 11 * 60 + 30) || (hm >= 13 * 60 && hm < 15 * 60);
  if (!inSession) return;
  if (Date.now() - lastIntradayAt < 3 * 60_000) return;
  // 上一轮还没跑完就别再起一个子进程（两个进程同时打东财 = 并发 = 403）
  if (intradayRunning) return;
  lastIntradayAt = Date.now();
  intradayRunning = true;
  const child = spawnT(
    process.execPath,
    ["--experimental-strip-types", "--import", "./scripts/alias.mjs", "scripts/capture-intraday-pools.ts"],
    { stdio: "inherit" },
  );
  child.on("error", () => { intradayRunning = false; });
  child.on("exit", (code) => {
    intradayRunning = false;
    if (code) console.error("盘中三池没采成，盯盘页会继续显示上一次的采集时刻，不拿旧值冒充新值");
  });
}

// ── 盘中打板扫描（2026-11-18）：读盘中涨停池，筛「封死无炸板+封单≥0.3亿」实时推送。
// 回测958笔 +1.52%/笔 胜率57.9% t=11.5（scripts/daban.ts）。盘中每3分钟一次，stamp防重。
let dabanScanRunning = false;
// 已停用（2026-12-14 判决下线）。函数保留备查。
// eslint-disable-next-line @typescript-eslint/no-unused-vars
function runDabanScan() {
  if (dabanScanRunning) return;
  const day = shDay();
  if (!isMarketOpen(day)) return;
  const now = new Date();
  const hm = shMinutes(now);
  const inSession = (hm >= 9 * 60 + 30 && hm <= 11 * 60 + 30) || (hm >= 13 * 60 && hm < 15 * 60);
  if (!inSession) return;
  dabanScanRunning = true;
  const child = spawnT(
    process.execPath,
    ["--experimental-strip-types", "--import", "./scripts/alias.mjs", "scripts/daban-scan.ts"],
    { stdio: "inherit" },
  );
  child.on("error", (err) => { console.error(`打板扫描拉起失败:`, err.message); dabanScanRunning = false; });
  child.on("close", (code) => {
    dabanScanRunning = false;
    if (code) console.error(`打板扫描失败（exit ${code}），下个 tick 重试`);
  });
}

// ── 市场快照：收盘后 15:12 采三池 + 广度，按日落盘，首页只读这份（零外部请求）。
// 2026-11-11 体检：原来首页 loader 直接调 getSignals，3 个东财池串行 ×1300ms
// 把 GET / 拖到 4.386620s。采集挪到心跳后，页面读 data/signals/limit-pools-today.json。
// 同时按日归档 data/history/{limit-pools,theme-components}/，为「预测市场」攒历史样本。
// 跨重启去重：当日归档若已是 sealed=true 就跳过；盘中采的 sealed=false 收盘后重采覆盖。
let marketSnapshotRanDay = "";
function runMarketSnapshot() {
  const day = shDay();
  if (marketSnapshotRanDay === day) return;
  if (!isMarketOpen(day)) return;
  const _m = shMinutes();
  const hour = Math.floor(_m / 60);
  const min = _m % 60;
  if (hour < 15 || (hour === 15 && min < 12)) return;
  try {
    const archive = join(ROOT, "data", "history", "limit-pools", `${day}.json`);
    if (existsSync(archive)) {
      const prev = JSON.parse(readFileSync(archive, "utf8"));
      if (prev?.sealed === true) {
        marketSnapshotRanDay = day;
        return;
      }
    }
  } catch {
    // 归档读不懂就正常重采，不静默跳过
  }
  marketSnapshotRanDay = day;
  const child = spawnT(
    process.execPath,
    ["--experimental-strip-types", "--import", "./scripts/alias.mjs", "scripts/capture-market-snapshot.ts"],
    { stdio: "inherit" },
  );
  child.on("exit", (code) => {
    if (code) {
      console.error("市场快照没采成，首页会标「今天还没采集」，不拿旧值冒充");
      return;
    }
    // 快照落盘之后顺着算下游两份数据（都只读本地文件，不联网）：
    //   cycle-history → 情绪周期序列（/cycle）
    //   brief-build   → 题材前瞻简报（/brief）
    // 串行跑，因为后两个都依赖刚写的 limit-pools-today.json。
    runAfterSnapshot();
  });
}

/** 快照之后的下游计算。失败只在日志里说，不阻塞别的定时任务。 */
function runAfterSnapshot() {
  // 顺序有讲究：
  //   cycle-history / brief-build 是老链路（情绪周期、题材简报）
  //   closes-index 把日线压成按日收盘价快照（/interval 区间统计读它）
  //   rs-build 出趋势中军榜（/rs）
  //   forecast 落档今天要盯的 3 只（/huiyan，自带「没封印就不落」的闸）
  // 前一步失败只记日志、接着跑下一步——一块数据坏了不该拖死后面四块。
  const steps = [
    "scripts/cycle-history.ts",
    "scripts/brief-build.ts",
    "scripts/closes-index.ts",
    "scripts/rs-build.ts",
    "scripts/forecast.ts",
  ];
  const next = (i) => {
    if (i >= steps.length) return;
    const c = spawnT(process.execPath, ["--experimental-strip-types", "--import", "./scripts/alias.mjs", steps[i]], {
      stdio: "inherit",
    });
    c.on("exit", (code) => {
      if (code) console.error(`${steps[i]} 没跑成（退出码 ${code}），对应页面会保持上一份数据`);
      next(i + 1);
    });
  };
  next(0);
}

// ── 早盘决策推送：已并入 review-auction 的中长线腿（2026-11-12）──
// 原来 9:26 会连推三条：中长线腿 + 短线腿 + 「今日决策」，同一件事说三遍。
// 现在「市场在玩什么」概览并进当天第一条（中长线腿）顶部，这里不再单独发。
// scripts/push-decision.ts 留着，手动补发/排障时用：
//   node --experimental-strip-types --import ./scripts/alias.mjs scripts/push-decision.ts --push

// ── 早盘前瞻观察：9:20–9:30 发（昨晚落档的清单，明确执行日，不作为买入单）──
// 用户 2026-11-12 定：只要早上这条，收盘后不推。晚上收到容易被刷掉，
// 早上看的时候正好要下单。过了 9:30 就不发了——发出来也来不及下单。
let forecastMorningDay = "";
let forecastMorningRunning = false;
function runForecastMorning() {
  const day = shDay();
  if (forecastMorningDay === day || forecastMorningRunning) return;
  if (existsSync(join(ROOT, "data", "signals", `.forecast-morning-${day}.stamp`))) {
    forecastMorningDay = day;
    return;
  }
  if (!isMarketOpen(day)) return;
  const now = new Date();
  const hm = shMinutes(now);
  if (hm < 9 * 60 + 20 || hm > 9 * 60 + 30) return;
  forecastMorningRunning = true;
  const child = spawnT(
    process.execPath,
    ["--experimental-strip-types", "--import", "./scripts/alias.mjs", "scripts/forecast.ts", "--push-morning"],
    { stdio: "inherit" },
  );
  let finished = false;
  const finish = (code) => {
    if (finished) return;
    finished = true;
    forecastMorningRunning = false;
    if (code === 0) {
      forecastMorningDay = day;
      return;
    }
    console.error("早上前瞻观察推送失败，下个 tick 重试（/huiyan 可查看）");
  };
  child.on("error", (err) => {
    console.error(`早上前瞻观察任务拉起失败: ${err.message}`);
    finish(1);
  });
  child.on("close", finish);
}

// ── 前瞻回验「买入日实况」：9:35–15:05 每 10 分钟抓一次 ──
// 落档文件不动（落档之后不许改）。这里只写 data/history/forecast/live/<落档日>.json：
// 今天的开盘买入价（开盘开出就不再变）+ 盘中现价，/huiyan 据此显示「今日已开盘买入」。
// 补的洞：原来从开盘到收盘这段时间，页面显示的是「买入 — / 待定 / 待结算」，
// 明明 9:30 就该买了、价也已经有了，页面却说不知道。
let forecastLiveStamp = "";
function runForecastLive() {
  const day = shDay();
  if (!isMarketOpen(day)) return;
  const now = new Date();
  const hm = shMinutes(now);
  if (hm < 9 * 60 + 35) return; // 开盘前拿不到今日开盘价
  if (hm > 15 * 60 + 5) return; // 收盘后交给 forecast.ts 真结算
  if (shMinutes(now) % 10 !== 0) return; // 每 10 分钟一次
  const stamp = `${day} ${Math.floor(shMinutes(now) / 60)}:${String(shMinutes(now) % 60).padStart(2, "0")}`;
  if (forecastLiveStamp === stamp) return;
  forecastLiveStamp = stamp;
  const child = spawnT(
    process.execPath,
    ["--experimental-strip-types", "--import", "./scripts/alias.mjs", "scripts/forecast-live.ts"],
    { stdio: "inherit" },
  );
  child.on("exit", (code) => {
    if (code) console.error("前瞻回验实况没抓到，/huiyan 停在上一份（不影响收盘结算）");
  });
}

// ── 题材轮动：收盘后 15:15 算（快照 15:12 之后）——从 K 线算题材动量+轮动方向，自算零外部源──
let rotationRanDay = "";
function runThemeRotation() {
  const day = shDay();
  if (rotationRanDay === day) return;
  if (!isMarketOpen(day)) return;
  const _m = shMinutes();
  const hour = Math.floor(_m / 60);
  const min = _m % 60;
  if (hour < 15 || (hour === 15 && min < 15)) return;
  rotationRanDay = day;
  const child = spawnT(
    process.execPath,
    ["--experimental-strip-types", "--import", "./scripts/alias.mjs", "scripts/theme-rotation.ts"],
    { stdio: "inherit" },
  );
  child.on("exit", (code) => {
    if (code) console.error("题材轮动没算成，手动跑 theme-rotation.ts 补");
  });
}

// ── 市场情报：收盘后 15:30 采（新闻解读→题材→个股传导，转发弈盘 hotspot 公开接口）──
let marketIntelRanDay = "";
function runMarketIntel() {
  const day = shDay();
  if (marketIntelRanDay === day) return;
  if (!isMarketOpen(day)) return;
  const _m = shMinutes();
  const hour = Math.floor(_m / 60);
  const min = _m % 60;
  if (hour < 15 || (hour === 15 && min < 30)) return;
  marketIntelRanDay = day;
  const child = spawnT(
    process.execPath,
    ["--experimental-strip-types", "--import", "./scripts/alias.mjs", "scripts/fetch-market-intel.ts"],
    { stdio: "inherit" },
  );
  child.on("exit", (code) => {
    if (code) console.error("市场情报没采成，手动跑 fetch-market-intel.ts 补");
  });
}

// ── 龙虎榜/游资：收盘后 17:00 抓（东财龙虎榜 ~17:00 更新）——按天落盘 data/risk/hotmoney/。
// 页面 getHotMoney 是现拉缓存的，这里是补历史归档（回测用）。去重看当日文件是否已落。
let hotmoneyRanDay = "";
function runHotmoneyFetch() {
  const day = shDay();
  if (hotmoneyRanDay === day) return;
  if (!isMarketOpen(day)) return;
  const hour = Math.floor(shMinutes() / 60);
  if (hour < 17) return;
  const f = join(ROOT, "data", "risk", "hotmoney", `${day}.json`);
  if (existsSync(f)) { hotmoneyRanDay = day; return; }
  hotmoneyRanDay = day;
  const child = spawnT(
    process.execPath,
    ["--experimental-strip-types", "--import", "./scripts/alias.mjs", "scripts/fetch-hotmoney-history.ts"],
    { stdio: "inherit" },
  );
  child.on("exit", (code) => {
    if (code) console.error("龙虎榜归档没抓成，手动跑 fetch-hotmoney-history.ts 补");
  });
}

// ── 席位档案：收盘后 18:10 建（东财龙虎榜 17:00 才更新，比它再晚一小时）──
// 2026-11-11 新页 /youzi/seats 的数据靠这一步。之前 seats-build.ts 写好了却没人调度，
// 页面一直空着——脚本"存在"不等于"在跑"，这次把它挂进每日链路。
// record-hotmoney 是幂等的（当天文件已存在就不覆盖），先跑它兜住 17:00 那次没抓成的日子，
// 再跑 seats-build 聚合。去重看 data/history/seats/latest.json 的 sourceLast。
let seatsRanDay = "";
function runSeatsArchive() {
  const day = shDay();
  if (seatsRanDay === day) return;
  if (!isMarketOpen(day)) return;
  const hour = Math.floor(shMinutes() / 60);
  if (hour < 18) return;
  // 注意不能用 readSignalField：它固定读 data/signals/，席位档案在 data/history/seats/。
  let lastBuilt = null;
  try {
    lastBuilt = JSON.parse(readFileSync(join(ROOT, "data", "history", "seats", "latest.json"), "utf8")).sourceLast ?? null;
  } catch {
    lastBuilt = null; // 还没建过，正常
  }
  if (lastBuilt === day) { seatsRanDay = day; return; }
  seatsRanDay = day;
  const steps = ["scripts/record-hotmoney.ts", "scripts/seats-build.ts"];
  const next = (i) => {
    if (i >= steps.length) return;
    const c = spawnT(process.execPath, ["--experimental-strip-types", "--import", "./scripts/alias.mjs", steps[i]], {
      stdio: "inherit",
    });
    c.on("exit", (code) => {
      if (code) console.error(`${steps[i]} 没跑成（退出码 ${code}），席位档案保持上一份`);
      next(i + 1);
    });
  };
  next(0);
}

// ── 监管异动雷达：收盘后 15:15 算（快照 15:12 落盘之后）——从 K 线算 3 日偏离值，
// 纯计算零外部源。去重看 data/history/regulatory/<date>.json 是否已落。
let regulatoryRanDay = "";
function runRegulatoryRadar() {
  const day = shDay();
  if (regulatoryRanDay === day) return;
  if (!isMarketOpen(day)) return;
  const _m = shMinutes();
  const hour = Math.floor(_m / 60);
  const min = _m % 60;
  if (hour < 15 || (hour === 15 && min < 15)) return;
  const archive = join(ROOT, "data", "history", "regulatory", `${day}.json`);
  if (existsSync(archive)) { regulatoryRanDay = day; return; }
  regulatoryRanDay = day;
  const child = spawnT(
    process.execPath,
    ["--experimental-strip-types", "--import", "./scripts/alias.mjs", "scripts/regulatory-radar.ts"],
    { stdio: "inherit" },
  );
  child.on("exit", (code) => {
    if (code) console.error("监管异动雷达没算成，手动跑 regulatory-radar.ts 补");
  });
}

// ── 涨停原因：收盘后 15:20 采（快照 15:12 落盘之后、形态台账 15:35 之前）──
// 数据源：yipanai.com 的公开接口（转发韭研公社/开盘啦），免登录。
// 采 85 只 ×250ms ≈ 25s，串行不急。
let limitUpReasonRanDay = "";
function runLimitUpReason() {
  const day = shDay();
  if (limitUpReasonRanDay === day) return;
  if (!isMarketOpen(day)) return;
  const _m = shMinutes();
  const hour = Math.floor(_m / 60);
  const min = _m % 60;
  if (hour < 15 || (hour === 15 && min < 20)) return;
  limitUpReasonRanDay = day;
  const child = spawnT(
    process.execPath,
    ["--experimental-strip-types", "--import", "./scripts/alias.mjs", "scripts/fetch-limit-up-reason.ts"],
    { stdio: "inherit" },
  );
  child.on("exit", (code) => {
    if (code) console.error("涨停原因没采成，梯队不显示概念标签（不编原因）");
  });
}

// ── 短线形态台账：每天收盘后（15:35）跑，攒形态证据，不给买卖建议
// 放在信号生成（15:30）之后：它读的是 K 线缓存，不与候选生成抢文件。
// 跨重启去重看 summary.json 的 generatedFor，跟其它每日任务同一套规矩。
let shortFormsRanDay = "";
function runShortFormsScan() {
  const day = shDay();
  if (shortFormsRanDay === day) return;
  if (!isMarketOpen(day)) return; // 休市没有新 K 线
  const _m = shMinutes();
  const hour = Math.floor(_m / 60);
  const min = _m % 60;
  if (hour < 15 || (hour === 15 && min < 35)) return;
  if (readSignalField("forms/summary.json", "generatedFor") === day) {
    shortFormsRanDay = day;
    return;
  }
  shortFormsRanDay = day;
  const child = spawnT(
    process.execPath,
    ["--experimental-strip-types", "--import", "./scripts/alias.mjs", "scripts/scan-short-forms.ts"],
    { stdio: "inherit" },
  );
  child.on("exit", (code) => {
    if (code) console.error("形态台账扫描失败，明天收盘后补跑");
  });
}

// ── 全市场公告事件流（15:40 起，按自然日补采）：巨潮按事件类目各查一次、翻完所有页，
// 原子落盘 data/announcements/<date>.json。巨潮是证监会指定披露平台（第一档合规源）。
// 2026-11-15 复检修正：公告周末也有（实测周六 800 条），不再用 isMarketOpen 跳过；
// 补采最近 3 个自然日（含周末/节假日），失败清标记下个 tick 重试；
// 去重看账本 JSON 结构有效（loadEventStream 会拒半截 JSON），而不是 existsSync。
let announcementsRunning = false;
function runAnnouncementsFetch() {
  if (announcementsRunning) return;
  const _m = shMinutes();
  const hour = Math.floor(_m / 60);
  const min = _m % 60;
  if (hour < 15 || (hour === 15 && min < 40)) return;
  announcementsRunning = true;
  // 补采最近 3 天（含今天）：倒序，一天一个子进程；脚本内部自己校验已有账本跳过。
  const days = [];
  for (let back = 0; back < 3; back++) {
    const d = new Date(Date.now() - back * 86_400_000);
    days.push(shDay(d));
  }
  let idx = 0;
  const next = () => {
    if (idx >= days.length) {
      announcementsRunning = false;
      return;
    }
    const day = days[idx++];
    const child = spawnT(
      process.execPath,
      ["--experimental-strip-types", "--import", "./scripts/alias.mjs", "scripts/fetch-announcements.ts", day],
      { stdio: "inherit" },
    );
    child.on("error", (err) => {
      console.error(`公告事件流 ${day} 拉起失败:`, err.message);
      next(); // 失败也继续补采下一天，并让本轮标记在最后清掉，下个 tick 会重试
    });
    child.on("close", (code) => {
      if (code) console.error(`公告事件流 ${day} 采集失败（exit ${code}），下个 tick 重试`);
      next();
    });
  };
  next();
}

// ── 早盘自检（9:20，borrow-list B1）：9:26 买入单推送前把管道体检一遍推微信。
// 「为什么不推」类问题的根治是透明不是猜——缺件点名，每天必响，静默只留给服务没开。
// 跨重启去重看 data/signals/preflight.json 的 date，跟其它每日任务同一套规矩。
let preflightRanDay = "";
function runPreflight() {
  const day = shDay();
  if (preflightRanDay === day) return;
  if (!isMarketOpen(day)) return;
  const _m = shMinutes();
  const hour = Math.floor(_m / 60);
  const min = _m % 60;
  if (hour < 9 || (hour === 9 && min < 20) || hour >= 12) return;
  if (readSignalField("preflight.json", "date") === day) {
    preflightRanDay = day;
    return;
  }
  preflightRanDay = day;
  const child = spawnT(
    process.execPath,
    ["--experimental-strip-types", "--import", "./scripts/alias.mjs", "scripts/preflight.ts", "--push"],
    { stdio: "inherit" },
  );
  child.on("exit", (code) => {
    if (code) console.error(`早盘自检失败（exit ${code}），手动跑 preflight.ts --push 补`);
  });
}

// 打板扫描下线（2026-12-14 判决，DECISIONS 当日条目）：其回测依据是不可执行口径
// （封死板收盘随便买），现实可买的炸板盘 −5.04%/笔 t=−151、混合期望≈−1.1——推送
// 会把人送进追板绞肉机。要恢复：取消下行注释。
// runDabanScan();
runKlineRefresh();
// ── 绝望底仓因子（2026-12-14 策略化上线）：15:12 K 线刷新后构建，供 15:30 信号生成用。
let despairFacRanDay = "";
function runDespairFactors() {
  const day = shDay();
  if (despairFacRanDay === day) return;
  if (!isMarketOpen(day)) return;
  const _m = shMinutes();
  const hour = Math.floor(_m / 60);
  const min = _m % 60;
  if (hour < 15 || (hour === 15 && min < 12)) return;
  despairFacRanDay = day;
  const child = spawnT(
    process.execPath,
    ["--experimental-strip-types", "--import", "./scripts/alias.mjs", "scripts/build-despair-factors.ts"],
    { stdio: "inherit" },
  );
  child.on("exit", (code) => {
    if (code) console.error("绝望因子构建失败，明天 15:12 补");
  });
}
runDespairFactors();
every(runDespairFactors, 60_000);
runTdxDaily();
runMarketSnapshot();
runLimitUpReason();
runRegulatoryRadar();
runHotmoneyFetch();
runSeatsArchive();
runMarketIntel();
runThemeRotation();
runForecastLive();
runForecastMorning();
runStrategyVerdict();
runSignalGen();
runSignalReview();
runSignalTrack();
runShortFormsScan();
runAnnouncementsFetch();
runPreflight();

// ── 小机定时任务（2026-11-14）：每 60 秒扫一遍 agent-schedules.json，到点的派活 ──
// 任务清单是主人逐条审过的（默认全关）；agent 自己没有派活入口（口子③只有工单）。
// 挂 detached 子进程跑 tick——它可能 spawn headless agent 跑几分钟，不能阻塞主循环。
let agentTickRunning = false;
function runAgentScheduleTick() {
  if (agentTickRunning) return; // 上一次还没跑完（agent 在干活），跳过本 tick
  agentTickRunning = true;
  const child = spawnT(
    process.execPath,
    ["--experimental-strip-types", "--import", "./scripts/alias.mjs", "-e",
      "import('/Volumes/colorful/chiheng/src/lib/market/agent-scheduler.ts').then(m => m.tickAgentSchedules()).then(r => { if (r.dispatched) console.log('[agent] 定时任务已派:', r.dispatched); }).catch(e => { console.error('[agent] tick 失败:', e?.message ?? e); process.exitCode = 1; })"],
    { stdio: "inherit", cwd: process.cwd() },
  );
  child.on("exit", () => { agentTickRunning = false; });
}
every(runAgentScheduleTick, 60_000);

// every(runDabanScan, 60_000); // 2026-12-14 判决下线
every(runKlineRefresh, 60_000);
every(runTdxDaily, 60_000);
// 两个都挂在同一个 60 秒 tick 上，别另起一个 timer：
// runMarketSnapshot 只在 15:12 后跑、runIntradayPools 只在 15:00 前跑，同一个 tick
// 里最多只有一个会真的起子进程，不会出现两路同时打东财。
every(() => {
  runMarketSnapshot();
  runIntradayPools();
  // 2026-11-27 停用打板推送：其回测假设「涨停日收盘价买入」在A股不存在（盘后无法下单），
  // 且9:30抓的涨停池是隔夜残留，推的是买不进的一字板假信号。推荐区已切到真实可成交的
  // 竞价买单（reviewed.json 9:26审核+竞价价挂单）。函数保留备查，不再调用。
  // runDabanScan();
}, 60_000);
every(runLimitUpReason, 60_000);
every(runRegulatoryRadar, 60_000);
every(runHotmoneyFetch, 60_000);
every(runMarketIntel, 60_000);
every(runThemeRotation, 60_000);
every(runForecastLive, 60_000);
every(runForecastMorning, 60_000);
every(runSeatsArchive, 60_000);
every(runStrategyVerdict, 60_000);
every(runSignalGen, 60_000);
every(runSignalReview, 60_000);
every(runSignalTrack, 60_000);
every(runShortFormsScan, 60_000);
// ── D-RESUME 恢复实验进度推送（2026-11-17）：15:45 后每天一次，stamp 防重。
// ── 主线抄底扫描（2026-11-18）：回测160笔+0.47%/笔胜率55.6%，
// 但 2026-12-09 判决台账 t=1.36 未过闸（strategy-verdicts.json），
// 同打板一样归入「停了却还在跑」的僵尸任务：函数保留备查，不再调用。
let mainlineDipRunning = false;
// eslint-disable-next-line @typescript-eslint/no-unused-vars
function runMainlineDipScan() {
  if (mainlineDipRunning) return;
  const hour = Math.floor(shMinutes() / 60);
  if (hour < 15) return;
  const stampPath = `data/.mainline-dip-${shDay()}.stamp`;
  if (existsSync(stampPath)) return;
  mainlineDipRunning = true;
  const child = spawnT(
    process.execPath,
    ["--experimental-strip-types", "--import", "./scripts/alias.mjs", "scripts/mainline-dip-scan.ts"],
    { stdio: "inherit" },
  );
  child.on("error", (err) => { console.error(`主线抄底拉起失败:`, err.message); mainlineDipRunning = false; });
  child.on("close", (code) => {
    mainlineDipRunning = false;
    if (code === 0) writeFileSync(stampPath, String(Date.now()));
    else console.error(`主线抄底失败（exit ${code}），下个 tick 重试`);
  });
}
// 2026-12-11 停用：判决未过闸，不再每天扫描。
// runMainlineDipScan();
// every(runMainlineDipScan, 60_000);

// ── 日频信号判决闸门（2026-11-27）：每天收盘后扫所有候选信号，只认 t≥2 的。
// 打板模拟盘（daban-paper）已随打板废弃停掉——「盘后买入」在A股不存在。
let dailySignalGateRunning = false;
function runDailySignalGate() {
  // 休市不跑：周末/假日没有新行情，跑出来的 stamp 是伪新鲜数据。
  const _day = shDay();
  if (!isMarketOpen(_day)) return;
  if (dailySignalGateRunning) return;
  const _m = shMinutes();
  const hour = Math.floor(_m / 60);
  const min = _m % 60;
  if (hour < 15 || (hour === 15 && min < 20)) return; // 等 15:12 收盘归档涨停池先落盘
  const stampPath = `data/.daily-signal-${shDay()}.stamp`;
  if (existsSync(stampPath)) return;
  dailySignalGateRunning = true;
  const child = spawnT(
    process.execPath,
    ["--experimental-strip-types", "--import", "./scripts/alias.mjs", "scripts/daily-signal-gate.ts"],
    { stdio: "inherit" },
  );
  child.on("error", (err) => { console.error(`日频判决闸门拉起失败:`, err.message); dailySignalGateRunning = false; });
  child.on("close", (code) => {
    dailySignalGateRunning = false;
    if (code === 0) writeFileSync(stampPath, String(Date.now()));
    else console.error(`日频判决闸门失败（exit ${code}），下个 tick 重试`);
  });
}
runDailySignalGate();
every(runDailySignalGate, 60_000);

// ── 可转债快照抓取（2026-11-28）：每天收盘后抓全市场可转债，攒 T+0 研究数据。
// 只落盘真实数据，东财抓失败记 why 不拿旧值冒充。stamp 防重。
let captureCBRunning = false;
// eslint-disable-next-line @typescript-eslint/no-unused-vars
function runCaptureConvertible() {
  // 休市不跑：周末/假日没有新行情，跑出来的 stamp 是伪新鲜数据。
  const _day = shDay();
  if (!isMarketOpen(_day)) return;
  if (captureCBRunning) return;
  const _m = shMinutes();
  const hour = Math.floor(_m / 60);
  const min = _m % 60;
  if (hour < 15 || (hour === 15 && min < 20)) return;
  const day = shDay();
  const stampPath = `data/.cb-capture-${day}.stamp`;
  if (existsSync(stampPath)) return;
  captureCBRunning = true;
  const child = spawnT(
    process.execPath,
    ["--experimental-strip-types", "--import", "./scripts/alias.mjs", "scripts/capture-convertible.ts"],
    { stdio: "inherit" },
  );
  child.on("error", (err) => { console.error(`可转债抓取拉起失败:`, err.message); captureCBRunning = false; });
  child.on("close", (code) => {
    captureCBRunning = false;
    if (code === 0) writeFileSync(stampPath, String(Date.now()));
    else console.error(`可转债抓取失败（exit ${code}），下个 tick 重试`);
  });
}
// 2026-12-14 停：可转债 T+0 已随「快钱证伪」下线（与打板/主线抄底一致）。
// 函数保留备查，但不再调度——周末/假日也跑只是徒增伪新鲜数据。
// runCaptureConvertible();
// every(runCaptureConvertible, 60_000);

// ── 指数收盘刷新（2026-11-28）：修 index-closes 停更10天的假新鲜——
// 它是温度计→决策引擎→判决闸门的输入源头，停更=全链路决策建立在过期行情上。
// 15:05 跑（收盘后），在 dca-plan(15:25)/daily-signal-gate(15:20)/resume(15:45) 之前。
let idxClosesRunning = false;
function runIdxCloses() {
  // 休市不跑：周末/假日没有新行情，跑出来的 stamp 是伪新鲜数据。
  const _day = shDay();
  if (!isMarketOpen(_day)) return;
  if (idxClosesRunning) return;
  const _m = shMinutes();
  const hour = Math.floor(_m / 60);
  const min = _m % 60;
  if (hour < 15 || (hour === 15 && min < 5)) return;
  const day = shDay();
  const stampPath = `data/.idx-closes-${day}.stamp`;
  if (existsSync(stampPath)) return;
  idxClosesRunning = true;
  const child = spawnT(
    process.execPath,
    ["--experimental-strip-types", "--import", "./scripts/alias.mjs", "scripts/refresh-index-closes.ts"],
    { stdio: "inherit" },
  );
  child.on("error", (err) => { console.error(`指数收盘刷新拉起失败:`, err.message); idxClosesRunning = false; });
  child.on("close", (code) => {
    idxClosesRunning = false;
    if (code === 0) writeFileSync(stampPath, String(Date.now()));
    else console.error(`指数收盘刷新失败（exit ${code}），下个 tick 重试`);
  });
}
runIdxCloses();
every(runIdxCloses, 60_000);

// ── 定投计划刷新（2026-11-28）：两步链式——先抓不复权ETF全历史更新数据，
// 再重算 dca-plan（IRR/回撤）。只重算不抓数据 = 拿旧数据重算 = 假新鲜。
let dcaPlanRunning = false;
function runDcaPlan() {
  // 休市不跑：周末/假日没有新行情，跑出来的 stamp 是伪新鲜数据。
  const _day = shDay();
  if (!isMarketOpen(_day)) return;
  if (dcaPlanRunning) return;
  const _m = shMinutes();
  const hour = Math.floor(_m / 60);
  const min = _m % 60;
  if (hour < 15 || (hour === 15 && min < 25)) return; // 等 ETF 日K 先刷新
  const day = shDay();
  const stampPath = `data/.dca-plan-${day}.stamp`;
  if (existsSync(stampPath)) return;
  dcaPlanRunning = true;
  const spawnStep = (script, args = []) =>
    new Promise((resolve) => {
      const child = spawnT(
        process.execPath,
        ["--experimental-strip-types", "--import", "./scripts/alias.mjs", script, ...args],
        { stdio: "inherit" },
      );
      child.on("error", (err) => { console.error(`${script} 拉起失败:`, err.message); resolve(1); });
      child.on("close", (code) => resolve(code));
    });
  (async () => {
    // 第一步：刷新不复权数据（--force 全量重抓，数据源才真更新）
    const code1 = await spawnStep("scripts/capture-etf-raw.ts", ["--force"]);
    if (code1 !== 0) { console.error(`etf-raw 抓取失败（exit ${code1}），dca-plan 本日不重算，下个 tick 重试`); dcaPlanRunning = false; return; }
    // 第二步：用新数据重算定投计划
    const code2 = await spawnStep("scripts/dca-plan.ts");
    dcaPlanRunning = false;
    if (code2 === 0) writeFileSync(stampPath, String(Date.now()));
    else console.error(`dca-plan 失败（exit ${code2}），下个 tick 重试`);
  })();
}
runDcaPlan();
every(runDcaPlan, 60_000);

// ── 明日执行单（2026-11-19）：把候选 + 止血卖出合成可执行下单指令，推微信。
// 依赖主线抄底候选（15:10 后落盘），故 15:15 后跑；stamp 防重。

// 每日执行单/真实券商链路已删除（2026-12-14 用户拍板，见 DECISIONS）。git 历史可恢复。

// ── 游资追踪扫描（2026-11-18）：龙虎榜公布后（17:30 后）每天跑一次，stamp 防重。
// 回测次日超额 +0.975pp、胜率 63.3%（scripts/seat-signal-backtest.ts，237 天）。
let seatSignalRunning = false;
// eslint-disable-next-line @typescript-eslint/no-unused-vars
function runSeatSignalScan() {
  if (seatSignalRunning) return;
  const hour = Math.floor(shMinutes() / 60);
  if (hour < 17) return; // 龙虎榜一般 17:00 后才出全
  const stampPath = `data/.seat-signal-${shDay()}.stamp`;
  if (existsSync(stampPath)) return;
  seatSignalRunning = true;
  const child = spawnT(
    process.execPath,
    ["--experimental-strip-types", "--import", "./scripts/alias.mjs", "scripts/seat-signal-scan.ts"],
    { stdio: "inherit" },
  );
  child.on("error", (err) => {
    console.error(`游资追踪拉起失败:`, err.message);
    seatSignalRunning = false;
  });
  child.on("close", (code) => {
    seatSignalRunning = false;
    if (code === 0) writeFileSync(stampPath, String(Date.now()));
    else console.error(`游资追踪失败（exit ${code}），下个 tick 重试`);
  });
}
// 2026-11-18 停用：回测发现该信号在合法 T+1 口径下为负（-0.546%），
// 原 +0.975pp 超额来自未来函数（收盘价买入）+ 违反 T+1（当日买当日卖）。
// 不再自动扫描，避免推送会亏钱的名单。脚本保留供重新验证。
// runSeatSignalScan();
// every(runSeatSignalScan, 60_000);

// ── 启动前兆扫描（2026-11-18）：15:30 后每天一次，stamp 防重。
// 找「还没大涨但有启动迹象」的票，输出观察名单（未验证，不建仓）。
let earlySignalRunning = false;
// eslint-disable-next-line @typescript-eslint/no-unused-vars
function runEarlySignalScan() {
  if (earlySignalRunning) return;
  const hour = Math.floor(shMinutes() / 60);
  if (hour < 15) return;
  const stampPath = `data/.early-signal-${shDay()}.stamp`;
  if (existsSync(stampPath)) return;
  earlySignalRunning = true;
  const child = spawnT(
    process.execPath,
    ["--experimental-strip-types", "--import", "./scripts/alias.mjs", "scripts/early-signal-scan.ts"],
    { stdio: "inherit" },
  );
  child.on("error", (err) => {
    console.error(`启动前兆扫描拉起失败:`, err.message);
    earlySignalRunning = false;
  });
  child.on("close", (code) => {
    earlySignalRunning = false;
    if (code === 0) {
      writeFileSync(stampPath, String(Date.now()));
    } else {
      console.error(`启动前兆扫描失败（exit ${code}），下个 tick 重试`);
    }
  });
}
// 2026-11-18 停用：回测（价格形态口径）超额 +0.007pp ≈ 0，且原回测用信号日
// 收盘价买入属未来函数。修正口径后无超额，不再自动扫描。
// runEarlySignalScan();
// every(runEarlySignalScan, 60_000);

// ── 每日赚钱研究名单（2026-11-17）：15:35 后每天一次，stamp 防重。
let dailyCandidatesRunning = false;
function runDailyCandidates() {
  // 休市不跑：周末/假日没有新行情，跑出来的 stamp 是伪新鲜数据。
  const _day = shDay();
  if (!isMarketOpen(_day)) return;
  if (dailyCandidatesRunning) return;
  const hour = Math.floor(shMinutes() / 60);
  if (hour < 15) return;
  const stampPath = `data/.daily-candidates-${shDay()}.stamp`;
  if (existsSync(stampPath)) return;
  dailyCandidatesRunning = true;
  const child = spawnT(
    process.execPath,
    ["--experimental-strip-types", "--import", "./scripts/alias.mjs", "scripts/daily-candidates.ts"],
    { stdio: "inherit" },
  );
  child.on("error", (err) => {
    console.error(`每日研究名单拉起失败:`, err.message);
    dailyCandidatesRunning = false;
  });
  child.on("close", (code) => {
    dailyCandidatesRunning = false;
    if (code === 0) {
      writeFileSync(stampPath, String(Date.now()));
      // 深谷观察名单（2026-12-19）：跟每日研究名单同批生成，供 resume-progress 推送。
      // 有买点才推，没买点不打扰。
      const dv = spawnT(
        process.execPath,
        ["--experimental-strip-types", "--import", "./scripts/alias.mjs", "scripts/deep-valley-signal.ts"],
        { stdio: "inherit" },
      );
      dv.on("error", (err) => {
        console.error(`深谷观察名单拉起失败:`, err.message);
      });
      dv.on("close", (dvCode) => {
        if (dvCode !== 0) console.error(`深谷观察名单失败（exit ${dvCode}）`);
      });
    } else {
      console.error(`每日研究名单失败（exit ${code}），下个 tick 重试`);
    }
  });
}
runDailyCandidates();
every(runDailyCandidates, 60_000);

let resumeProgressRunning = false;
function runResumeProgress() {
  // 休市不跑：周末/假日没有新行情，跑出来的 stamp 是伪新鲜数据。
  const _day = shDay();
  if (!isMarketOpen(_day)) return;
  if (resumeProgressRunning) return;
  const _m = shMinutes();
  const hour = Math.floor(_m / 60);
  const min = _m % 60;
  if (hour < 15 || (hour === 15 && min < 45)) return;
  const stampPath = `data/.resume-progress-${shDay()}.stamp`;
  if (existsSync(stampPath)) return;
  resumeProgressRunning = true;
  const child = spawnT(
    process.execPath,
    ["--experimental-strip-types", "--import", "./scripts/alias.mjs", "scripts/resume-progress.ts"],
    { stdio: "inherit" },
  );
  child.on("error", (err) => {
    console.error(`D-RESUME 进度推送拉起失败:`, err.message);
    resumeProgressRunning = false;
  });
  child.on("close", (code) => {
    resumeProgressRunning = false;
    if (code === 0) {
      writeFileSync(stampPath, String(Date.now()));
    } else {
      console.error(`D-RESUME 进度推送失败（exit ${code}），下个 tick 重试`);
    }
  });
}
runResumeProgress();
every(runResumeProgress, 60_000);

every(runAnnouncementsFetch, 60_000);
every(runPreflight, 60_000);

/**
 * 拉起真正的网页服务，并在它意外退出时再拉一次。
 *
 * 为什么要这层：服务进程会因为各种意料之外的原因没掉——有人（或某个清理动作）
 * 给它发了停止信号、node 自己崩了、固件更新后进程被收走。没有这层，一次意外
 * 之后 8787 就一直空着，盘中的记账也跟着停，而没人会知道。
 * 外层只要还活着，就把它重新拉起来；跑稳超过一分钟就把失败计数清零，
 * 免得一次偶发退出让退避时间越滚越长。
 */
let stopping = false;
let failures = 0;

/**
 * DeepSeek HARNESS 运行时（AI 大脑层，可选）。
 * 只在 harness/node_modules/@deepseek-ai/dsh 已安装时启动；没装就跳过并提示，不影响主服务。
 * DSH 起在 3080（CHIHENG_DSH_PORT 可覆盖），赤轨的 AI 闭环通过 CHIHENG_DSH_URL 走它（DSH 优先、直连兜底）。
 */
const DSH_BIN = join("harness", "node_modules", "@deepseek-ai", "dsh", "lib", "bin.js");
const DSH_HOME = join(process.cwd(), "harness", "home");
const dshPort = process.env.CHIHENG_DSH_PORT ?? "3080";
const DSH_URL = `http://127.0.0.1:${dshPort}`;

let dsh = null;
let dshFailures = 0;

function spawnDSH() {
  if (!existsSync(DSH_BIN)) {
    console.log(`[DSH] 未安装（在 harness/ 跑 npm install 后会自动拉起 AI 大脑）。现在跳过，赤轨回退直连。`);
    return;
  }
  const startedAt = Date.now();
  const child = spawnT(process.execPath, [DSH_BIN, "web", "--port", dshPort, "--no-open"], {
    stdio: "inherit",
    env: { ...process.env, DSH_HOME },
  });
  dsh = child;
  child.on("exit", (code, signal) => {
    if (stopping) return;
    if (Date.now() - startedAt < 60_000) {
      dshFailures += 1;
      if (dshFailures >= 3) {
        console.error(`[DSH] 连续 ${dshFailures} 次起不来（${code != null ? `退出码 ${code}` : `信号 ${signal ?? "未知"}`}）。上面几行是原因。AI 大脑没起，赤轨回退直连。`);
        return;
      }
    } else {
      dshFailures = 0;
    }
    const wait = Math.min(60, 5 * Math.max(1, dshFailures));
    console.log(`[DSH] 进程没了，${wait} 秒后重拉`);
    setTimeout(spawnDSH, wait * 1000);
  });
}

function clock() {
  return new Date().toLocaleTimeString("zh-CN", { timeZone: "Asia/Shanghai", hour12: false, hour: "2-digit", minute: "2-digit" });
}

/**
 * 该起 dev 还是构建产物。
 *
 * 自动判断的规则只有一条：**src 比 .output 新就走 dev**。
 * 这样用户永远只打 `npm run serve`：改完代码刷新就能看到，不用记着 build；
 * build 过了就自动回到正式产物，也不用记着切。`--dev` / `--prod` 可以强制。
 *
 * 为什么不再"只提示不切换"：原来只打印一句「页面跑的是旧逻辑」，但人照样会忘，
 * 然后看着旧页面排查半天——2026-10-14 就这么白排查了三次。
 */
function pickDev() {
  if (process.argv.includes("--prod")) return false;
  if (process.argv.includes("--dev")) return true;
  try {
    const builtAt = statSync(".output").mtimeMs;
    return newestMtime("src") > builtAt;
  } catch {
    return true; // .output 不在（从没 build 过）→ dev
  }
}

function spawnServer() {
  const startedAt = Date.now();
  // dev 模式起 vite dev（改 src 秒级热更新，不用 build）；否则起构建产物 .output。
  // **默认自动判断**：src 比 .output 新（或 .output 根本不在）就走 dev——不然用户
  // 改完代码忘了 build，跑的是旧逻辑，而这种"旧"看不出来（2026-10-14 连踩几次）。
  // 要强制用哪一个：--dev 或 --prod。
  const dev = pickDev();
  const child = dev
    ? spawnT(process.execPath, [join("scripts", "with-app-env.mjs"), "vite", "dev", "--host", host, "--port", port], {
        stdio: "inherit",
        // **PATH 要自己补两段**，否则 launchd 拉不起来（2026-10-15 实测踩了两次）：
        // 1. node_modules/.bin —— 裸名 `vite` 找不到，with-app-env.mjs 报
        //    "spawn vite ENOENT"；npm run 会临时加这段，但 launchd 不会。
        // 2. **node 自己所在的目录** —— launchd 的 PATH 只有 /usr/bin:/bin:/usr/sbin:/sbin，
        //    用户的 node 在 ~/nodejs/bin，with-app-env.mjs 里的 `env node` 找不到它，
        //    报 "env: node: No such file or directory"（退出码 127）。
        //    这里用 dirname(process.execPath) 推，不硬编码路径（换 node 版本也不会失效）。
        env: {
          ...process.env,
          CHIHENG_DSH_URL: DSH_URL,
          PATH: [
            join(process.cwd(), "node_modules", ".bin"),
            dirname(process.execPath),
            process.env.PATH ?? "",
          ].join(":"),
        },
      })
    : spawnT(process.execPath, [entry], {
        stdio: "inherit",
        env: { ...process.env, PORT: port, HOST: host, NITRO_PORT: port, NITRO_HOST: host, CHIHENG_DSH_URL: DSH_URL },
      });
  child.on("exit", (code, signal) => {
    if (stopping) return;
    // 「起来不到一分钟就死」和「跑了一阵才掉」要分开看：
    // 前者是它根本起不来（端口被占、构建坏了、node 读不到文件），再拉一万次也一样，
    // 而且日志会被刷满、旁边还留着一个进程假装在守着——实测就是 8787 一直空着、
    // 页面打不开，却有个进程每隔一分钟说「重新拉起」。
    // 所以连续三次起不来就放弃，把原因说清楚，让人去处理，而不是装死。
    if (Date.now() - startedAt < 60_000) {
      failures += 1;
      // 任务书 007：启动自愈优先于退出。原来连续 3 次起不来就 clearInterval + exit(1)，
      // 而 launchd KeepAlive 每 60 秒又重拉 → 「起不来→退出→重拉」无限崩溃循环
      //（launchctl 显示上次退出码 127）。现在不退出：清掉占端口的自己人、指数退避后继续重试，
      // 保证盘中崩溃后 2 分钟内自愈。
      if (failures >= 3) {
        console.error(
          `${clock()} 服务连续 ${failures} 次没起来（最后一次：${code != null ? `退出码 ${code}` : `信号 ${signal ?? "未知"}`}）。` +
            `已进入自愈重试：先清理残留再按退避重拉，不退出（盘中恢复优先）。`,
        );
        // 自愈第一步：清理可能残留的旧子进程/端口占用
        void ensureSoleInstance().catch(() => { /* 清理失败继续重试 */ });
      }
    } else {
      failures = 0;
    }
    // 退避：5s → 10s → 20s → 40s → 60s 封顶
    const wait = Math.min(60, 5 * Math.pow(2, Math.min(4, Math.max(0, failures - 1))));
    const why = code != null ? `退出码 ${code}` : `信号 ${signal ?? "未知"}`;
    console.log(`${clock()} 服务进程没了（${why}），${wait} 秒后重新拉起`);
    setTimeout(spawnServer, wait * 1000);
  });
  return child;
}

/**
 * 起服务之前先探端口。2026-10-14 连着栽了两次：19:00 那个 serve 还在跑，
 * 又开一个 `npm run serve`，子进程因端口被占立刻退出，而日志只写「退出码 0」——
 * 看不出是端口冲突，白排查。探一下，被占就说清楚，并且**不再重试**
 * （重试没意义：占着端口的那个不退，重试一百次也起不来）。
 */
async function portFree(port) {
  const net = await import("node:net");
  return new Promise((resolve) => {
    const socket = net.connect({ host: "127.0.0.1", port: Number(port) });
    socket.setTimeout(1500);
    socket.once("connect", () => {
      socket.destroy();
      resolve(false); // 连上了 = 有人占着
    });
    socket.once("timeout", () => {
      socket.destroy();
      resolve(true);
    });
    socket.once("error", () => resolve(true)); // 没人听 = 空着
  });
}

let server = null;


async function main() {
  // 先把「自己的」旧实例（含没带走的 vite/nitro 子进程）清掉，保证 8787 上只有我们一个。
  await ensureSoleInstance();
  const free = await portFree(port);
  if (!free) {
    console.log(
      `${clock()} 端口 ${port} 被一个不认识的进程占着，赤轨不敢擅自动它。` +
        `用 \`lsof -i :${port}\` 看看是谁，把它停掉再跑 npm run serve。`,
    );
    // 记账和告警是另一套（直接读 src，不走 .output），所以这里退出不影响它们
    process.exit(0);
  }
  server = spawnServer();
  spawnDSH();
  writeFileSync(PID_FILE, String(process.pid));
}

main();

function shutdown() {
  try { unlinkSync(PID_FILE); } catch { /* pid 文件已不在 */ }
  // 收到停止信号就把自己也带走。早先这里只 kill 子进程、自己不退出，
  // 于是留下一个「以为自己在守着、其实端口已经空了」的进程——
  // 2026-10-05 下午 8787 打不开、日志却在刷「重新拉起」，就是这么来的。
  if (shuttingDown) {
    server.kill("SIGKILL");
    if (dsh) dsh.kill("SIGKILL");
    process.exit(1);
  }
  shuttingDown = true;
  stopping = true;
  // 任务书 007：清**全部**定时器（原来只清了 11 个，漏 21 个）+ 闸住后续 spawn。
  for (const t of _timers) clearInterval(t);
  _timers.clear();
  // 在飞子进程（记账/采集/推送脚本）全部终止，不留僵尸。
  const kids = [..._children].filter((c) => c !== server && c !== dsh);
  for (const c of kids) {
    try { c.kill("SIGTERM"); } catch { /* 已退 */ }
  }
  // 给 3 秒体面退出，到点强杀——但只杀子进程，不含 server/dsh（它们下面有各自的退出路径）。
  setTimeout(() => {
    for (const c of kids) { try { if (c.exitCode == null) c.kill("SIGKILL"); } catch { /* 已退 */ } }
  }, 3000).unref();
  // 子进程会自己打印 "Stopping server gracefully" 并等 5 秒；
  // 到点还没走就强杀。它先退出的话我们跟着退出，不留残骸。
  const hard = setTimeout(() => {
    server.kill("SIGKILL");
    process.exit(0);
  }, 6000);
  server.once("exit", () => {
    clearTimeout(hard);
    process.exit(0);
  });
  server.kill("SIGTERM");
  if (dsh) dsh.kill("SIGTERM");
}
process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);
process.on("SIGHUP", shutdown);

/**
 * 检查源码是不是比构建产物新。
 *
 * 「改了 src 忘了 build」这件事 2026-10-05 坑了三回：页面显示的还是旧逻辑，
 * 而两边都没人提这件事，只能靠人肉对比文件时间。这里把它变成启动时的一条明确提醒。
 *
 * 注意方向：src 比 .output 新 = 该 rebuild 了；反过来（构建更新）不用管。
 */
function newestMtime(dir) {
  let newest = 0;
  for (const name of readdirSync(dir)) {
    const full = join(dir, name);
    let info;
    try {
      info = statSync(full);
    } catch {
      continue;
    }
    if (info.isDirectory()) newest = Math.max(newest, newestMtime(full));
    else newest = Math.max(newest, info.mtimeMs);
  }
  return newest;
}

function warnIfStaleBuild() {
  try {
    const builtAt = statSync(".output").mtimeMs;
    const srcAt = newestMtime("src");
    if (srcAt > builtAt) {
      const mins = Math.round((srcAt - builtAt) / 60000);
      console.warn(
        `[build] src 里的代码比 .output 新 ${mins} 分钟——页面跑的是旧逻辑。` +
          `改完服务端代码要跑 npm run build:mac 才会更新；` +
          `（记账脚本直接读 src，不受影响。）`,
      );
    }
  } catch {
    // 读不到就当没事，别因为这个检查把服务卡住
  }
}

/**
 * 检查自己是不是在服务一份「比自己老」的构建。
 *
 * 这个失败模式比「逻辑旧了」严重得多：Nitro 把静态资源清单**编译进产物**
 * （`public_assets_data_*`），进程启动时读进内存。构建换了新产物之后，
 * 磁盘上的文件名带了新哈希，而内存里还是旧的，于是 /assets/ 下**每一个**
 * 都 404——页面照常渲染出内容，但一点样式都没有，看着像 CSS 坏了。
 * （2026-10-05 实测：public/ 根下的 favicon、logo 正常，只有 /assets/ 全挂。）
 *
 * 所以拿 .output 的时间跟进程启动时间比：产物比进程新，就是在服务旧清单，
 * 明确告诉人重启。
 */
function warnIfSelfIsStale() {
  try {
    const builtAt = statSync(".output").mtimeMs;
    const startedAt = Date.now() - Math.round(process.uptime() * 1000);
    if (builtAt > startedAt) {
      const mins = Math.round((builtAt - startedAt) / 60000);
      console.warn(
        `[build] 现在这份 .output 是 ${mins} 分钟前构建的，晚于本进程启动时间——` +
          `静态资源清单是启动时读进内存的，所以 /assets/ 下的文件会全部 404，` +
          `页面会渲染出内容但没有任何样式。` +
          `请停掉本进程重新跑一次 npm run serve。`,
      );
    }
  } catch {
    // 同上，读不到就当没事
  }
}

if (!pickDev()) warnIfStaleBuild();
warnIfSelfIsStale();
if (pickDev()) {
  console.log(
    `${clock()} dev 模式（src 比构建产物新，自动选的）：改完 src 网页会自动热更新，` +
      `不用 npm run build:mac。记账和告警照跑（它们直接读 src）。` +
      `要跑正式产物就先 npm run build:mac，或者 npm run serve -- --prod。`,
  );
}
console.log(`赤轨在本机 ${host}:${port} 上提供访问。同一局域网用这台电脑的 IP 加端口打开。`);
