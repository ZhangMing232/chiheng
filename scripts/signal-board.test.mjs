/**
 * 2026-12-16（用户拍板方案 3）：今日竞价审核名单只在 /today 买入矩阵画一次。
 * 跟单页不再重复画 reviewed 卡片——同一份 reviewed.json 两处展示、两套口径
 * （/today 标「观察·不建仓」，跟单页旧卡全叫「可执行」）互相打架。
 *
 * 这两条守门测试防止有人把重复卡片加回来、或把 /today 矩阵重新截断。
 */
import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const board = readFileSync(join(process.cwd(), "src/components/strategy/signal-board.tsx"), "utf8");
const today = readFileSync(join(process.cwd(), "src/routes/today.tsx"), "utf8");

test("跟单页不再画「竞价审核后可执行」重复卡片，只留指向 /today 的入口", () => {
  assert.ok(!board.includes('title="竞价审核后可执行"'), "旧的可执行卡片标题不得回来");
  assert.match(board, /to="\/today"/, "必须有指向 /today 的入口");
  assert.match(board, /买入矩阵看/, "入口文案要点明去买入矩阵");
});

test("/today 矩阵展示全部审核信号，不再 slice(0,8) 吞掉第 9 名之后", () => {
  const lines = today.split("\n").filter((l) => /leg === "(long|short)"/.test(l));
  assert.ok(lines.length >= 2, "long/short 两路都要有");
  for (const l of lines) {
    assert.ok(!/slice\(0,\s*8\)/.test(l), `这一行不得再截断：${l.trim()}`);
  }
});
