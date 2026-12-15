#!/bin/bash
# 任务书 007 验收：崩溃自愈演练（只许收盘后跑）。
# 步骤：确认服务在跑 → 记开始时间 → kill -9 服务进程（模拟崩溃）→ 轮询 /today
#       记录恢复用时（目标 < 2 分钟）→ 检查无僵尸子进程 → 只留一个 serve 实例。
set -u
PORT=8787
LOG="$PWD/data/crash-drill.log"
say() { echo "$(date '+%H:%M:%S') $*" | tee -a "$LOG"; }

OLD=$(lsof -tiTCP:$PORT -sTCP:LISTEN 2>/dev/null | head -1)
[ -z "$OLD" ] && { say "FAIL: 8787 没人在听，无法演练"; exit 1; }
PARENT=$(ps -o ppid= -p "$OLD" 2>/dev/null | tr -d ' ')
say "演练开始：port holder=$OLD parent=$PARENT"
T0=$(date +%s)
# 模拟整机崩溃：同时杀外层 serve 与监听子进程
[ -n "$PARENT" ] && [ "$PARENT" != "1" ] && kill -9 "$PARENT" 2>/dev/null
kill -9 "$OLD" 2>/dev/null
say "已 kill -9 外层(${PARENT:-无}) 与监听($OLD)"

RESTORED=no
for i in $(seq 1 40); do
  sleep 3
  if curl -sf -o /dev/null --max-time 2 "http://127.0.0.1:${PORT}/today"; then
    T1=$(date +%s)
    say "恢复成功：用时 $((T1-T0)) 秒（目标 <120 秒）"
    RESTORED=yes
    break
  fi
done
[ "$RESTORED" = "no" ] && say "FAIL: 120 秒内没恢复"

# 检查进程：应该只有一个 serve 外层 + 一个监听子进程，没有僵尸的 record-journal 等残留
sleep 3
say "--- 进程检查 ---"
ps aux | grep -E '[h]ome-server\.mjs|[r]ecord-journal\.ts' | awk '{print "  " $2, $11, $12}'
say "--- 端口持有者 ---"
lsof -iTCP:$PORT -sTCP:LISTEN 2>/dev/null | tail -2 | sed 's/^/  /'
say "--- /today 状态 ---"
curl -s -o /dev/null -w "   today HTTP:%{http_code}\n" --max-time 5 "http://127.0.0.1:${PORT}/today"
