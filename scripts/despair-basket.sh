#!/bin/bash
# 每天 15:15 由 launchd（com.chiheng.despair-basket）调起：绝望底仓篮子刷新+推送。
cd /Volumes/colorful/chiheng || exit 1
exec /Users/zhangweimin/nodejs/bin/node --experimental-strip-types --import ./scripts/alias.mjs scripts/despair-basket.ts
