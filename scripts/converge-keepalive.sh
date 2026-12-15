#!/bin/bash
# 任务书 007-④：三层保活收敛到 launchd 一层。
# 前提：launchd 的 com.chiheng.serve 已改指向本机盘包装 chiheng-start.sh（等外置卷挂载），
# 且探活端点统一 /today。本脚本把 cron 的 keep-alive 下线（保留脚本文件，只移除 crontab 行）。
set -u
CUR="$(crontab -l 2>/dev/null)"
if echo "$CUR" | grep -q 'keep-alive.sh'; then
  echo "$CUR" | grep -v 'keep-alive.sh' | crontab -
  echo "已移除 crontab 的 keep-alive 行（保留 scripts/keep-alive.sh 文件备查）"
else
  echo "crontab 里没有 keep-alive 行（已收敛）"
fi
crontab -l 2>/dev/null | sed 's/^/  crontab: /'
