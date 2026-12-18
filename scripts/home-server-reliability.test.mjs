/**
 * home-server 可靠性守门测试（任务书 007 项 1/2/3/4）。
 * 静态检查：启动自愈、退出清全部实例、时区、保活端点——都不许回潮。
 */
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const src = readFileSync("scripts/home-server.mjs", "utf8");

test("007-1 崩溃自愈：连续失败不退出（exit(1)不许出现在服务重启回调）", () => {
  // failures>=3 时必须进入自愈重试而不是 clearInterval + process.exit(1)
  assert.match(src, /已进入自愈重试/, "要有自愈重试日志");
  assert.doesNotMatch(src, /failures >= 3[\s\S]{0,400}?process\.exit\(1\)/, "连续失败不许直接退出");
});

test("007-1 exit(127) 根因：launchd 启动脚本放本机盘并等外置卷挂载", () => {
  const wrap = readFileSync("/Users/zhangweimin/Library/LaunchAgents/chiheng-start.sh", "utf8");
  assert.match(wrap, /for i in \$\(seq 1 120\)/, "等外置卷最多 120 秒");
  assert.match(wrap, /start-mac\.sh/, "挂载后交给盘上的 start-mac.sh");
});

test("007-2 shutdown 清全部定时器（走 every 注册表，不再逐个 clearInterval）", () => {
  assert.match(src, /for \(const t of _timers\) clearInterval\(t\)/, "must clear all registered timers");
  assert.match(src, /_timers\.clear\(\)/, "registry cleared");
  // 不许再出现逐个 clearInterval(xxxTimer) 的漏网写法
  const legacy = src.match(/clearInterval\(\w+Timer\)/g) ?? [];
  assert.equal(legacy.length, 0, `残留逐个 clearInterval：${legacy.join(",")}`);
});

test("007-2 退出窗口内不许再 spawn（spawnT 有 shuttingDown 闸）", () => {
  assert.match(src, /function spawnT[\s\S]{0,300}?if \(shuttingDown\)/, "spawnT 检查 shuttingDown");
  assert.match(src, /_children\.add\(child\)/, "子进程登记在 _children");
  assert.match(src, /for \(const c of kids\)[\s\S]{0,100}?kill\("SIGTERM"\)/, "shutdown 终原子进程");
});

test("007-3 时区：shDay/shMinutes 用上海时区，无本地时区残留", () => {
  assert.match(src, /function shDay[\s\S]{0,160}?Asia\/Shanghai/);
  assert.match(src, /function shMinutes[\s\S]{0,260}?Asia\/Shanghai/);
  assert.doesNotMatch(src, /\.getHours\(\)/);
  assert.doesNotMatch(src, /\.getMinutes\(\)/);
});

test("007-4 保活端点统一 /today（start-mac 与 keep-alive 都不探 /）", () => {
  const startMac = readFileSync("scripts/start-mac.sh", "utf8");
  const keep = readFileSync("scripts/keep-alive.sh", "utf8");
  assert.match(startMac, /\/today/, "start-mac 探 /today");
  assert.match(keep, /\/today/, "keep-alive 探 /today");
  assert.doesNotMatch(startMac, /127\.0\.0\.1:\$\{PORT\}\/"/, "不许探 /");
});

test("收盘策略判决只有成功才记当天，子进程失败会释放运行锁并重试", () => {
  const start = src.indexOf("function runStrategyVerdict() {");
  const end = src.indexOf("function runSignalGen() {", start);
  const body = src.slice(start, end);
  assert.match(body, /strategyVerdictRanDay === day \|\| strategyVerdictRunning \|\| shuttingDown/);
  assert.match(body, /strategyVerdictRunning = true;[\s\S]*?child\.once\("error"/);
  assert.match(body, /Date\.now\(\) < strategyVerdictRetryAfter/);
  assert.match(body, /child\.once\("error"[\s\S]*?strategyVerdictRunning = false;/);
  assert.match(body, /strategyVerdictFailures \+= 1;[\s\S]*?strategyVerdictRetryAfter = Date\.now\(\) \+ delay;/);
  assert.match(body, /child\.once\("exit", \(code\) => \{[\s\S]*?if \(code === 0\) \{\s*strategyVerdictRanDay = day;/);
  assert.equal((body.match(/strategyVerdictRanDay = day;/g) ?? []).length, 1, "失败分支不能提前落当天标记");
});

test("收盘候选生成只有成功或已有当日文件才去重，失败可以重试", () => {
  const start = src.indexOf("function runSignalGen() {");
  const end = src.indexOf("function runSignalReview() {", start);
  const body = src.slice(start, end);
  assert.match(body, /signalGenRanDay === day \|\| signalGenRunning \|\| shuttingDown/);
  assert.match(body, /readSignalField\("candidates\.json", "date"\) === day[\s\S]*?signalGenRanDay = day;\s*return;/);
  assert.match(body, /Date\.now\(\) < signalGenRetryAfter/);
  assert.match(body, /child\.once\("error"[\s\S]*?signalGenRunning = false;/);
  assert.match(body, /signalGenFailures \+= 1;[\s\S]*?signalGenRetryAfter = Date\.now\(\) \+ delay;/);
  assert.match(body, /child\.once\("exit", \(code\) => \{[\s\S]*?if \(code === 0\) \{\s*signalGenRanDay = day;/);
  assert.equal((body.match(/signalGenRanDay = day;/g) ?? []).length, 2, "仅成功完成或读到当日有效候选时落标");
});

test("竞价审核失败或空退出码不会记成功，且释放锁后可重试", () => {
  const start = src.indexOf("function runSignalReview() {");
  const end = src.indexOf("// ── 竞价买单推送", start);
  const body = src.slice(start, end);
  assert.match(body, /signalReviewRunning = true;[\s\S]*?watchRetryableChild\(child/);
  assert.match(body, /onSuccess: \(\) => \{\s*signalReviewRunning = false;\s*signalReviewRanDay = day;/);
  assert.match(body, /onFailure: \(failure\) => \{\s*signalReviewRunning = false;/);
  assert.match(body, /signalReviewFailures \+= 1;\s*const delay = retryDelayMs\(signalReviewFailures\);\s*signalReviewRetryAfter = Date\.now\(\) \+ delay;/);
  assert.match(body, /Date\.now\(\) < signalReviewRetryAfter/);
  assert.match(body, /failure\.type === "error" \? failure\.error\.message/);
  assert.match(src, /import \{ watchRetryableChild \} from "\.\/lib\/retryable-child\.mjs"/);
});

test("home-server and session calendar share one holiday source", () => {
  const session = readFileSync("src/lib/market/session.ts", "utf8");
  assert.match(src, /import \{ MARKET_HOLIDAYS \} from "\.\.\/src\/lib\/market\/market-holidays\.mjs"/);
  assert.doesNotMatch(src, /const MARKET_HOLIDAYS = new Set\(/);
  assert.match(session, /import \{ MARKET_HOLIDAYS as HOLIDAYS \} from "\.\/market-holidays\.mjs"/);
});
