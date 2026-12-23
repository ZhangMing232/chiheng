/**
 * 静态守门：六类自动推送的脚本必须接入统一投递账本。
 * 这里只读源码、不跑脚本、不发任何真实推送。改动调度/账本接线时先改这个测试，
 * 免得「设置页有记录」但某条自动路径其实没记账。
 */
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { dirname, resolve } from "node:path";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const read = (rel) => readFile(resolve(ROOT, rel), "utf8");

const REQUIRED = [
  { file: "scripts/forecast.ts", tasks: ["forecast-morning"] },
  { file: "scripts/review-auction.ts", tasks: ["auction-buys"] },
  { file: "scripts/push-buys.ts", tasks: ["auction-buys"] },
  { file: "scripts/theme-heat.ts", tasks: ["theme-heat"] },
  { file: "scripts/reconcile-weekly.ts", tasks: ["weekly-reconcile"] },
  { file: "scripts/record-journal.ts", tasks: ["open-event", "exit-event", "daily-digest", "system-alert"] },
  { file: "scripts/preflight.ts", tasks: ["preflight"] },
  { file: "scripts/push-no-open.ts", tasks: ["market-scan"] },
  { file: "scripts/daban-scan.ts", tasks: ["market-scan"] },
  { file: "scripts/scan-short-forms.ts", tasks: ["market-scan"] },
  { file: "scripts/resume-progress.ts", tasks: ["system-alert"] },
  { file: "scripts/auto-verdict.ts", tasks: ["system-alert"] },
  { file: "scripts/strategy-signal-push.ts", tasks: ["market-scan"] },
  { file: "src/lib/market/quotes.functions.ts", tasks: ["system-alert"] },
];

for (const { file, tasks } of REQUIRED) {
  test(`${file} 接入了投递账本：${tasks.join(", ")}`, async () => {
    const src = await read(file);
    assert.match(src, /push-delivery/);
    for (const task of tasks) {
      assert.match(src, new RegExp(`task:\\s*"${task}"`), `${file} 缺少任务 ${task}`);
    }
  });
}

test("新增接线用 readPushToken + notePushSend 区分配置缺失与接口失败", async () => {
  const files = [
    "scripts/preflight.ts",
    "scripts/push-no-open.ts",
    "scripts/daban-scan.ts",
    "scripts/scan-short-forms.ts",
    "scripts/resume-progress.ts",
    "scripts/auto-verdict.ts",
    "scripts/strategy-signal-push.ts",
    "src/lib/market/quotes.functions.ts",
    "scripts/record-journal.ts",
  ];
  for (const file of files) {
    const src = await read(file);
    assert.match(src, /readPushToken/, `${file} 未读取 token，配置缺失会被误记为失败`);
    assert.match(src, /notePushSend/, `${file} 未用 notePushSend 统一分类`);
  }
});

test("新增接线的跳过/未知分支有明确原因，不只写一句失败", async () => {
  const noOpen = await read("scripts/push-no-open.ts");
  for (const marker of ["今日已推送", "审核名单读不到", "账本读不到", "今天已有新仓"]) {
    assert.ok(noOpen.includes(marker), `push-no-open 缺少分支原因：${marker}`);
  }
  const daban = await read("scripts/daban-scan.ts");
  assert.ok(daban.includes("今日已推送"));
  assert.ok(daban.includes("没有符合条件的封板/冲板候选"));

  const strategy = await read("scripts/strategy-signal-push.ts");
  assert.ok(strategy.includes("名单未变"));
  assert.ok(strategy.includes("无审核通过名单"));
  assert.match(strategy, /已停掉本脚本的盘中调度/);
  assert.match(strategy, /只在真实运行时记录/);

  const verdict = await read("scripts/auto-verdict.ts");
  for (const marker of ["数据审计熔断", "因子判决失败", "策略判决失败"]) {
    assert.ok(verdict.includes(marker), `auto-verdict 缺少提醒类别：${marker}`);
  }
  // 账本记录不能把原发送/读配置异常吞成 false。
  assert.match(verdict, /throw error;/);

  const journal = await read("scripts/record-journal.ts");
  assert.ok(journal.includes('title.startsWith("赤轨")'));
  assert.ok(journal.includes("system-alert"));
  assert.ok(journal.includes("未配置 token"));
});

test("打板扫描已改观察口径，不再含具体买卖动作指令", async () => {
  const src = await read("scripts/daban-scan.ts");
  assert.ok(src.includes("打板观察"));
  assert.ok(src.includes("不构成买入、卖出、止损或仓位建议"));
  assert.ok(!src.includes("买 100 股"));
  assert.ok(!src.includes("明天开盘卖"));
});

test("设置页读的是服务端投递记录，而不是只看配置状态", async () => {
  const src = await read("src/routes/settings.tsx");
  assert.match(src, /getPushDeliveries/);
  assert.match(src, /push-deliveries/);
  assert.match(src, /已配置.*不等于.*已送达|配置好不等于已送达|配置好不等于已送达/);
});
