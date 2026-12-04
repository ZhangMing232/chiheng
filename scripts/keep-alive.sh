#!/bin/bash
# 赤轨服务保活（cron 每5分钟调）：/today 探测不通就拉起。
# 为什么不用 launchd/登录项：外置盘 launchd 进不去；登录项只在开机时跑一次，
# 进程中途死了没人管。cron 独立于登录会话，是最可靠的兜底。
PORT=8787
if curl -sf -o /dev/null --max-time 3 "http://127.0.0.1:${PORT}/today"; then
  exit 0  # 活着，什么都不做
fi
cd /Volumes/colorful/chiheng || exit 1
echo "$(date '+%Y-%m-%d %H:%M') 保活拉起" >> data/serve.log
nohup /Users/zhangweimin/nodejs/bin/node scripts/home-server.mjs >> data/serve.log 2>&1 &
