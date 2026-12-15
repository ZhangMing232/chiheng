# P2 工程债清偿 · 任务书 007（2026-12-15）

## 1. 五项修复位置

| # | 修复 | 位置 |
|---|---|---|
| ① | 崩溃自愈（不退出）+ exit(127) 修 | `scripts/home-server.mjs` failures>=3 分支：删 `process.exit(1)`，改指数退避 5→60s 重试 + `ensureSoleInstance()` 清理残留；`~/Library/LaunchAgents/chiheng-start.sh`（本机盘包装，等外置卷最多 120s 再 exec 盘上 start-mac.sh）→ 修 127；plist ProgramArguments 改指包装 |
| ② | shutdown 清全部定时器 | `home-server.mjs`：`every()` 注册表 + `spawnT()` 子进程表；shutdown `for (const t of _timers) clearInterval(t)` + 杀在飞子进程 + `shuttingDown` 闸住后续 spawn |
| ③ | 时区收敛 | `home-server.mjs` 新增 `shDay()/shMinutes()`（显式 Asia/Shanghai），替换全部 `toLocaleDateString("sv-SE")`、`getHours()/getMinutes()`（残留 0） |
| ④ | 保活收敛 | `scripts/converge-keepalive.sh` 移 crontab keep-alive 行；`start-mac.sh` 与 `keep-alive.sh` 探活端点统一 `/today`；launchd 一层保留 |
| ⑤ | eslint 清零 | 154 warnings（122 no-unused-vars / 29 react-refresh / 3 hooks）→ **0/0** |

## 2. 崩溃自愈演练记录（收盘后 15:07）

- 15:06:30 切 plist → 本机盘包装，launchd 重新加载；服务恢复 yes
- 15:06:40 移除 crontab keep-alive 行（三层保活 → launchd 一层）
- 15:07:05 演练：`kill -9` 外层(62081) + 监听(62083)
- **15:07:16 恢复成功：用时 11 秒**（目标 <120 秒）
- 进程检查：唯一 serve（62063）+ 其 vite 子进程（62143），无僵尸 record-journal 等残留
- 恢复机制：外层 serve 检测到子进程 SIGKILL → 5 秒后重新拉起
- 日志：`data/crash-drill.log`

## 3. eslint 0/0

`npx eslint src scripts` → exit 0，空输出（0 error / 0 warning）。
`npx tsc --noEmit` → exit 0。
`npm test` → 257 + 1636 全过。

## 4. 测试 + commit

- `scripts/home-server-reliability.test.mjs`（6 条）：自愈不退出 / exit127 包装 / shutdown 清全部 / spawnT 闸 / 时区 / 探活端点
- `src/lib/market/tz-converge.test.ts`（3 条）：时区 helper 同口径 + 主机时区非上海场景
- commit：`5f57f46`（可靠性修复 ①②③④）、`4d7b0f7`（eslint 清零 ⑤）、本文件随演练脚本提交
