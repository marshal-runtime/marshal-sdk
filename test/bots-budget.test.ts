import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

import { budgetThresholds, evaluateBudget, monthToDate } from "../src/bots/core/budget.js";
import { FileLedgerStore } from "../src/bots/core/ledger.js";
import type { BotEntry, BudgetRow, CostRow, LedgerRow, MonthToDate, RunRow } from "../src/bots/types.js";

const bot: BotEntry = { id: "databot", title: "Databot", description: "", owner: "o@e.com", agents: ["watcher", "investigator"], routines: [], budget: { monthlyUsd: 100 } };
const labels = { bot: "databot" };
const base = { v: 1 as const, host: "h", labels };

const cost = (sessionId: string, at: string, costUsd: number, costUnknownTurns = 0, rootSessionId = sessionId): CostRow => ({
  ...base,
  kind: "cost",
  id: `${sessionId}:${at}`,
  at,
  sessionId,
  rootSessionId,
  model: "m",
  costUsd,
  inputTokens: 0,
  outputTokens: 0,
  cacheReadTokens: 0,
  cacheWriteTokens: 0,
  costUnknownTurns,
});

const run = (sessionId: string, at: string, agent: string, id = `run:${sessionId}`): RunRow => ({ ...base, kind: "run", id, at, trigger: "t", state: "finished", sessionId, agent });

const mtd = (overrides: Partial<MonthToDate>): MonthToDate => ({ bot: "databot", month: "2026-12", spentUsd: 0, costUnknownTurns: 0, byAgent: {}, runs: 0, ...overrides });

test("thresholds: the default and custom alerts, then every further +0.5", () => {
  assert.deepEqual(budgetThresholds(undefined, 0.3), []);
  assert.deepEqual(budgetThresholds(undefined, 0.85), [0.5, 0.8]);
  assert.deepEqual(budgetThresholds(undefined, 1), [0.5, 0.8, 1]);
  assert.deepEqual(budgetThresholds(undefined, 2.2), [0.5, 0.8, 1, 1.5, 2]);
  assert.deepEqual(budgetThresholds([0.9], 1.6), [0.9, 1.4]);
  assert.equal(budgetThresholds(undefined, 15).at(-1), 15);
});

test("month to date: a session that crosses the month boundary counts only what it spent in the month", () => {
  const rows: LedgerRow[] = [
    cost("s1", "2026-11-30T22:00:00.000Z", 10, 1),
    cost("s1", "2026-12-02T10:00:00.000Z", 25, 3),
    cost("s2", "2026-12-03T10:00:00.000Z", 5),
    run("s1", "2026-11-30T21:00:00.000Z", "watcher"),
    run("s2", "2026-12-03T09:00:00.000Z", "investigator"),
    run("s3", "2026-12-04T09:00:00.000Z", "investigator", "job:kpi:1"),
  ];
  const result = monthToDate(rows, "databot", "2026-12");
  assert.equal(result.spentUsd, 20);
  assert.equal(result.costUnknownTurns, 2);
  assert.equal(result.runs, 1, "the November run and the job run do not count");
  assert.deepEqual(result.byAgent, { watcher: 15, investigator: 5 });
  assert.equal(monthToDate(rows, "databot", "2026-11").spentUsd, 10);
});

test("month to date: only this bot's rows, and rows after the month are ignored", () => {
  const other = { ...cost("x", "2026-12-02T00:00:00.000Z", 99), labels: { bot: "other" } };
  const rows: LedgerRow[] = [other, cost("s1", "2026-12-02T00:00:00.000Z", 4), cost("s1", "2027-01-02T00:00:00.000Z", 40)];
  assert.equal(monthToDate(rows, "databot", "2026-12").spentUsd, 4);
});

test("nothing is reported below the first threshold, with no budget, or on a non-number ratio", () => {
  assert.equal(evaluateBudget({ bot, budgetUsd: 100, mtd: mtd({ spentUsd: 49 }), reported: [] }), undefined);
  assert.equal(evaluateBudget({ bot, budgetUsd: 0, mtd: mtd({ spentUsd: 49 }), reported: [] }), undefined);
});

test("a crossed threshold gives one notice with a row keyed on bot, month, budget and threshold", () => {
  const notice = evaluateBudget({ bot, budgetUsd: 100, mtd: mtd({ spentUsd: 85, runs: 4, byAgent: { watcher: 60, investigator: 25 } }), reported: [] });
  assert.ok(notice);
  assert.equal(notice.threshold, 0.8);
  assert.equal(notice.row.id, "databot:2026-12:100:0.8");
  assert.equal(notice.row.kind, "budget");
  assert.equal(notice.row.spentUsd, 85);
  assert.deepEqual(notice.row.labels, labels);
  assert.match(notice.text, /Databot is at 85% of its \$100 monthly budget/);
  assert.match(notice.text, /\$85\.00 over 4 runs; watcher \$60\.00; investigator \$25\.00\./);
  assert.match(notice.text, /marshal\.bots\.pause \{bot: "databot"\}/);
  assert.doesNotMatch(notice.text, /cut-off/);
});

test("the text says at least, with the cut-off turns, when some cost is unknown", () => {
  const one = evaluateBudget({ bot, budgetUsd: 100, mtd: mtd({ spentUsd: 60, costUnknownTurns: 1, runs: 1 }), reported: [] })!;
  assert.match(one.text, /1 cut-off turn of unknown cost, each at most its agent's maxBudgetUsd/);
  assert.match(one.text, /: at least \$60\.00 over 1 run;/);
  const many = evaluateBudget({ bot, budgetUsd: 100, mtd: mtd({ spentUsd: 60, costUnknownTurns: 3, runs: 2 }), reported: [] })!;
  assert.match(many.text, /3 cut-off turns of unknown cost/);
});

const reportedRow = (threshold: number, budgetUsd = 100, month = "2026-12"): BudgetRow => ({
  ...base,
  kind: "budget",
  id: `databot:${month}:${budgetUsd}:${threshold}`,
  at: "2026-12-01T00:00:00.000Z",
  bot: "databot",
  month,
  budgetUsd,
  threshold,
  spentUsd: 0,
  deskEntryId: "d",
});

test("highest only: a jump from 0 to 1500% gives one notice at 15", () => {
  const notice = evaluateBudget({ bot, budgetUsd: 100, mtd: mtd({ spentUsd: 1500 }), reported: [] });
  assert.equal(notice?.threshold, 15);
});

test("nothing is reported twice, and a lower unreported threshold is subsumed by a reported higher one", () => {
  const spent = mtd({ spentUsd: 85 });
  assert.equal(evaluateBudget({ bot, budgetUsd: 100, mtd: spent, reported: [reportedRow(0.8)] }), undefined);
  assert.equal(evaluateBudget({ bot, budgetUsd: 100, mtd: spent, reported: [reportedRow(0.5)] })?.threshold, 0.8);
  assert.equal(evaluateBudget({ bot, budgetUsd: 100, mtd: mtd({ spentUsd: 130 }), reported: [reportedRow(1)] }), undefined);
  assert.equal(evaluateBudget({ bot, budgetUsd: 100, mtd: mtd({ spentUsd: 160 }), reported: [reportedRow(1)] })?.threshold, 1.5);
  assert.equal(evaluateBudget({ bot, budgetUsd: 100, mtd: mtd({ spentUsd: 120 }), reported: [reportedRow(1.5)] }), undefined, "a figure that drops sends no lower notice");
});

test("month to date through the ledger: a session's cost rows share one id, and every row splits it across the month", async () => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "marshal-sdk-budget-")));
  const store = new FileLedgerStore(root);
  // The host restates the session's running total under the session id on each idle (Lane B's cost rows).
  const restated = (at: string, costUsd: number): CostRow => ({ ...cost("inv-1", at, costUsd), id: "inv-1" });
  await store.append([restated("2026-11-30T23:50:00.000Z", 5), run("inv-1", "2026-11-30T23:40:00.000Z", "investigator")]);
  await store.append([restated("2026-12-01T00:20:00.000Z", 6)]);
  const rows = await store.query({ every: true, since: "2026-11-01T00:00:00.000Z" });
  assert.equal(monthToDate(rows, "databot", "2026-12").spentUsd, 1);
  assert.equal(monthToDate(rows, "databot", "2026-11").spentUsd, 5);
});

test("a different budget amount or month restarts the key", () => {
  const spent = mtd({ spentUsd: 85 });
  assert.equal(evaluateBudget({ bot, budgetUsd: 100, mtd: spent, reported: [reportedRow(0.8, 200)] })?.threshold, 0.8);
  assert.equal(evaluateBudget({ bot, budgetUsd: 100, mtd: spent, reported: [reportedRow(0.8, 100, "2026-11")] })?.threshold, 0.8);
  assert.equal(evaluateBudget({ bot: { ...bot, id: "other" }, budgetUsd: 100, mtd: { ...spent, bot: "other" }, reported: [reportedRow(0.8)] })?.threshold, 0.8);
});

test("custom alertAt thresholds are used", () => {
  const custom: BotEntry = { ...bot, budget: { monthlyUsd: 100, alertAt: [0.25] } };
  assert.equal(evaluateBudget({ bot: custom, budgetUsd: 100, mtd: mtd({ spentUsd: 30 }), reported: [] })?.threshold, 0.25);
  assert.equal(evaluateBudget({ bot: custom, budgetUsd: 100, mtd: mtd({ spentUsd: 80 }), reported: [] })?.threshold, 0.75);
});
