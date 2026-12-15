#!/bin/bash
# 任务书 007 收盘后动作（15:05 之后跑）：
#   1) 切换 launchd plist 到本机盘包装 chiheng-start.sh（等外置卷挂载，修 exit 127）
#   2) 停用 cron 的 keep-alive 行（三层保活收敛到 launchd 一层）
#   3) 崩溃自愈演练：kill -9 服务 → 记录恢复用时（目标 <120 秒）
# 只许收盘后跑；全部结果写 data/crash-drill.log。
set -u
ROOT="/Volumes/colorful/chiheng"
LA="$HOME/Library/LaunchAgents"
LOG="$ROOT/data/crash-drill.log"
say() { echo "$(date '+%Y-%m-%d %H:%M:%S') $*" | tee -a "$LOG"; }
cd "$ROOT" || exit 1

say "=== 收盘后动作开始 ==="

# --- 1) 切换 launchd plist ---
cp "$LA/com.chiheng.serve.plist" "$LA/com.chiheng.serve.plist.bak-20261215" 2>/dev/null || true
cp "$LA/com.chiheng.serve.plist.new" "$LA/com.chiheng.serve.plist"
say "plist 已切到本机盘包装 chiheng-start.sh"
launchctl bootout "gui/$(id -u)/com.chiheng.serve" 2>/dev/null || launchctl unload "$LA/com.chiheng.serve.plist" 2>/dev/null || true
sleep 2
launchctl bootstrap "gui/$(id -u)" "$LA/com.chiheng.serve.plist" 2>/dev/null || launchctl load "$LA/com.chiheng.serve.plist" 2>/dev/null || true
say "launchd 已重新加载 com.chiheng.serve"

# 等它把服务拉起来（最多 90 秒）
UP=no
for i in $(seq 1 30); do
  sleep 3
  if curl -sf -o /dev/null --max-time 2 "http://127.0.0.1:8787/today"; then UP=yes; break; fi
done
say "launchd 重启后服务存活：$UP"

# --- 2) 保活收敛：移除 cron keep-alive 行 ---
bash "$ROOT/scripts/converge-keepalive.sh" 2>&1 | tee -a "$LOG"

# --- 3) 崩溃自愈演练 ---
sleep 3
bash "$ROOT/scripts/drill-crash-recovery.sh" 2>&1 | tee -a "$LOG"

say "=== 收盘后动作结束 ==="
echo "DONE" >> "$LOG"
