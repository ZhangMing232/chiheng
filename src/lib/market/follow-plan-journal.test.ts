import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, test } from "node:test";
import { freezeFollowPlanJournal, reconcileFollowPlanJournal } from "../../../scripts/lib/follow-plan-journal.ts";

const rootBase = "/Volumes/colorful/AI工作室面板/协作回执/test-temp";
const created: string[] = [];

async function tempRoot(): Promise<string> {
  await mkdir(rootBase, { recursive: true });
  const root = await mkdtemp(join(rootBase, "follow-plan-journal-"));
  created.push(root);
  return root;
}

afterEach(async () => {
  await Promise.all(created.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

test("freezes one canonical plan and writes a separate execution-day reconciliation", async () => {
  const root = await tempRoot();
  await mkdir(join(root, "signals"), { recursive: true });
  await writeFile(join(root, "capital-budget.json"), JSON.stringify({ totalCapital: 100000, perTrade: 10000, maxOpenPositions: 10 }));
  await writeFile(join(root, "signals", "reviewed.json"), JSON.stringify({
    date: "2026-12-17",
    selectionDate: "2026-12-16",
    signals: [{
      id: "sh600000", code: "600000", name: "浦发银行", strategy: "低估值", leg: "long",
      verdict: "ok", buyPrice: 10, auctionPrice: 10, stop: 9, target: 11, holdDays: 8, score: 9,
    }],
  }));
  const bookDays = [{ date: "2026-12-17", trades: [] }];
  const frozen = await freezeFollowPlanJournal({
    executionDate: "2026-12-17",
    frozenAt: "2026-12-17T01:26:00.000Z",
    dataRoot: root,
    bookDays,
  });
  assert.equal(frozen.ok, true);
  assert.equal(frozen.created, true);
  const reconciled = await reconcileFollowPlanJournal({
    executionDate: "2026-12-17",
    reconciledAt: "2026-12-17T08:00:00.000Z",
    dataRoot: root,
    bookDays,
  });
  assert.equal(reconciled.ok, true);
  const raw = JSON.parse(await readFile(join(root, "plans", "follow-plan-reconcile-2026-12-17.json"), "utf8"));
  assert.equal(raw.executionDate, "2026-12-17");
  assert.equal(raw.reviewedDate, "2026-12-17");
  assert.equal(raw.selectionDate, "2026-12-16");
  assert.equal(raw.summary.planOnly, 1);
});

test("concurrent reconciles keep one execution-day result instead of overwriting", async () => {
  const root = await tempRoot();
  await mkdir(join(root, "signals"), { recursive: true });
  await writeFile(join(root, "capital-budget.json"), JSON.stringify({ totalCapital: 100000, perTrade: 10000, maxOpenPositions: 10 }));
  await writeFile(join(root, "signals", "reviewed.json"), JSON.stringify({
    date: "2026-12-17",
    selectionDate: "2026-12-16",
    signals: [{
      id: "sh600000", code: "600000", name: "浦发银行", strategy: "低估值", leg: "long",
      verdict: "ok", buyPrice: 10, auctionPrice: 10, stop: 9, target: 11, holdDays: 8, score: 9,
    }],
  }));
  const bookDays = [{ date: "2026-12-17", trades: [] }];
  await freezeFollowPlanJournal({ executionDate: "2026-12-17", frozenAt: "2026-12-17T01:26:00.000Z", dataRoot: root, bookDays });
  const [first, second] = await Promise.all([
    reconcileFollowPlanJournal({ executionDate: "2026-12-17", reconciledAt: "2026-12-17T08:00:00.000Z", dataRoot: root, bookDays }),
    reconcileFollowPlanJournal({ executionDate: "2026-12-17", reconciledAt: "2026-12-17T09:00:00.000Z", dataRoot: root, bookDays }),
  ]);
  assert.equal(first.ok, true);
  assert.equal(second.ok, true);
  if (!first.ok || !second.ok) return;
  assert.equal(Number(first.written) + Number(second.written), 1);
  const raw = JSON.parse(await readFile(join(root, "plans", "follow-plan-reconcile-2026-12-17.json"), "utf8"));
  assert.ok(["2026-12-17T08:00:00.000Z", "2026-12-17T09:00:00.000Z"].includes(raw.reconciledAt));
});

test("keeps an unreadable ledger as unknown instead of reporting every plan as unfilled", async () => {
  const root = await tempRoot();
  const result = await reconcileFollowPlanJournal({
    executionDate: "2026-12-17",
    dataRoot: root,
    bookDays: null,
  });
  assert.equal(result.ok, true);
  const raw = JSON.parse(await readFile(join(root, "plans", "follow-plan-reconcile-2026-12-17.json"), "utf8"));
  assert.equal(raw.planStatus, "missing");
  assert.equal(raw.summary.matched, null);
  assert.ok(raw.missing.some((item: string) => item.includes("账本")));
});

test("does not permanently freeze an unavailable plan during the intraday retry window", async () => {
  const root = await tempRoot();
  const result = await freezeFollowPlanJournal({
    executionDate: "2026-12-17",
    frozenAt: "2026-12-17T01:26:00.000Z",
    dataRoot: root,
    bookDays: [],
    allowUnavailable: false,
  });
  assert.equal(result.ok, true);
  assert.equal(result.created, false);
  assert.match(result.reason ?? "", /等待恢复/);
});
