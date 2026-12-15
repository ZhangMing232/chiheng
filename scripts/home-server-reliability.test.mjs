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
