import assert from "node:assert/strict";
import { test } from "node:test";

import { buildReportCard } from "../src/bots/core/report-card.js";
import type { BotEntry, CostRow, KpiRow, LedgerRow, RunRow } from "../src/bots/types.js";

const bot: BotEntry = {
  id: "databot",
  title: "Databot",
  description: "",
  owner: "o@e.com",
  agents: ["watcher"],
  routines: [],
  identity: { displayName: "Databot" },
  budget: { monthlyUsd: 100 },
  kpis: [
    { id: "coverage", title: "Coverage", unit: "ratio", better: "up", target: 0.8, role: "accountable", primary: true, measure: { capability: "c" }, schedule: "0 6 * * *", window: "7d" },
    { id: "success", title: "Success", unit: "ratio", better: "up", role: "context", measure: { capability: "s" }, schedule: "0 6 * * *", window: "24h" },
  ],
};
const labels = { bot: "databot" };
const base = { v: 1 as const, host: "h", labels };

const cost = (sessionId: string, at: string, costUsd: number, costUnknownTurns = 0): CostRow => ({ ...base, kind: "cost", id: `${sessionId}:${at}`, at, sessionId, rootSessionId: sessionId, model: "m", costUsd, inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, costUnknownTurns });
const run = (sessionId: string, at: string, state: RunRow["state"], outcome?: RunRow["outcome"], id = `run:${sessionId}`): RunRow => ({ ...base, kind: "run", id, at, trigger: "t", state, ...(outcome ? { outcome } : {}), sessionId, agent: "watcher", finishedAt: at });
const kpi = (id: string, at: string, value: number | null): KpiRow => ({ ...base, kind: "kpi", id: `databot:${id}:${at}`, at, bot: "databot", kpi: id, value, sampleSize: 3, window: "7d", asOf: at });

const NOW = new Date("2026-12-03T12:00:00.000Z");

const rows: LedgerRow[] = [
  cost("s1", "2026-12-01T10:00:00.000Z", 4),
  cost("s1", "2026-12-02T10:00:00.000Z", 10, 1),
  cost("s2", "2026-12-02T11:00:00.000Z", 2),
  cost("s3", "2026-12-03T09:00:00.000Z", 1),
  run("s1", "2026-12-01T10:00:00.000Z", "finished"),
  run("s2", "2026-12-02T11:00:00.000Z", "failed", "cancelled"),
  run("s3", "2026-12-03T09:00:00.000Z", "failed", "error"),
  run("s4", "2026-12-03T09:30:00.000Z", "started"),
  run("job1", "2026-12-03T06:00:00.000Z", "finished", undefined, "job:kpi:1"),
  kpi("coverage", "2026-12-01T06:00:00.000Z", 0.5),
  kpi("coverage", "2026-12-03T06:00:00.000Z", 0.7),
  kpi("success", "2026-12-02T06:00:00.000Z", 0.9),
  { ...cost("x", "2026-12-02T10:00:00.000Z", 500), labels: { bot: "other" } },
];

test("per day: runs by outcome, cost as the day's change in each session's cumulative cost, KPI values", () => {
  const { data } = buildReportCard({ bot, rows, now: NOW, days: 3 });
  assert.deepEqual(
    data.days.map((day) => day.day),
    ["2026-12-01", "2026-12-02", "2026-12-03"],
  );
  const [first, second, third] = data.days;
  assert.deepEqual(first!.runs, { finished: 1, skipped: 0, failed: 0, cancelled: 0, error: 0 });
  assert.equal(first!.costUsd, 4);
  assert.equal(first!.costPerCompletedRunUsd, 4);
  assert.deepEqual(first!.accountable, { value: 0.5, target: 0.8 });
  assert.deepEqual(first!.context, { success: null });

  assert.deepEqual(second!.runs, { finished: 0, skipped: 0, failed: 1, cancelled: 1, error: 0 });
  assert.equal(second!.costUsd, 8, "s1 grew 4 to 10, s2 started at 2");
  assert.equal(second!.costUnknownTurns, 1);
  assert.equal(second!.costPerCompletedRunUsd, null);
  assert.equal(second!.accountable, undefined);
  assert.deepEqual(second!.context, { success: 0.9 });

  assert.deepEqual(third!.runs, { finished: 0, skipped: 0, failed: 1, cancelled: 0, error: 1 }, "a started run and a job run are not counted");
  assert.equal(third!.costUsd, 1);
  assert.deepEqual(third!.accountable, { value: 0.7, target: 0.8 });
});

test("month to date, the budget and the accountable KPI over the window", () => {
  const { data } = buildReportCard({ bot, rows, now: NOW, days: 3 });
  assert.equal(data.monthToDate.spentUsd, 13);
  assert.equal(data.monthToDate.runs, 4);
  assert.equal(data.monthToDate.costUnknownTurns, 1);
  assert.equal(data.budgetUsd, 100);
  assert.equal(data.costBasis, "API-equivalent, reported by the backend");
  assert.equal(data.generatedAt, NOW.toISOString());
  assert.equal(data.accountable?.kpi, "coverage");
  assert.equal(data.accountable?.value, 0.7);
  assert.equal(data.accountable?.target, 0.8);
  assert.ok(Math.abs((data.accountable?.changeOverWindow ?? 0) - 0.2) < 1e-9);
});

test("the window defaults to 14 days and is clamped to 1..60", () => {
  assert.equal(buildReportCard({ bot, rows, now: NOW }).data.days.length, 14);
  assert.equal(buildReportCard({ bot, rows, now: NOW, days: 0 }).data.days.length, 1);
  assert.equal(buildReportCard({ bot, rows, now: NOW, days: 500 }).data.days.length, 60);
});

test("the markdown names the bot, says at least and the cut-off turns, and has one table row per day", () => {
  const { markdown } = buildReportCard({ bot, rows, now: NOW, days: 3 });
  const lines = markdown.split("\n");
  assert.equal(lines[0], "# Databot report card");
  assert.ok(lines.includes("Generated 2026-12-03T12:00:00.000Z. Cost is API-equivalent, reported by the backend."));
  assert.ok(lines.includes("Month to date (2026-12): at least $13.00 of $100 (13%) over 4 runs; 1 cut-off turn of unknown cost, each at most its agent's maxBudgetUsd."));
  assert.ok(lines.some((line) => line.startsWith("Accountable KPI, Coverage: 0.7 (target 0.8), as of 2026-12-03T06:00:00.000Z; change over 3 days: +0.2.")));
  const header = lines.find((line) => line.startsWith("| Day |"))!;
  assert.match(header, /^\| Day \| coverage \| success \| Finished \| Skipped \| Failed \| Cancelled \| Error \| Cost \| Cost ÷ finished runs \| Unknown turns \|$/);
  const separator = lines[lines.indexOf(header) + 1]!;
  assert.equal(separator.split("|").length, header.split("|").length);
  assert.equal(lines.filter((line) => /^\| 2026-12-0\d /.test(line)).length, 3);
  assert.ok(lines.includes("| 2026-12-02 | – | 0.9 | 0 | 0 | 1 | 1 | 0 | $8.00 | – | 1 |"));
});

test("an empty ledger gives a card with zeros and no accountable KPI line", () => {
  const { markdown, data } = buildReportCard({ bot, rows: [], now: NOW, days: 2 });
  assert.equal(data.monthToDate.spentUsd, 0);
  assert.equal(data.accountable, undefined);
  assert.match(markdown, /Month to date \(2026-12\): \$0\.00 of \$100 \(0%\) over 0 runs\./);
  assert.match(markdown, /Accountable KPI: no measurement yet\./);
});

test("a bot with no budget or KPIs has a plain month line", () => {
  const plain: BotEntry = { ...bot, budget: undefined, kpis: undefined };
  const { markdown, data } = buildReportCard({ bot: plain, rows, now: NOW, days: 2 });
  assert.equal(data.budgetUsd, undefined);
  assert.match(markdown, /Month to date \(2026-12\): at least \$13\.00 over 4 runs; 1 cut-off turn of unknown cost, each at most its agent's maxBudgetUsd\./);
  assert.match(markdown, /\| Day \| KPI \| Finished/);
});

test("an explicit budget overrides the bot's", () => {
  const { data, markdown } = buildReportCard({ bot, rows, now: NOW, days: 2, budgetUsd: 50 });
  assert.equal(data.budgetUsd, 50);
  assert.match(markdown, /of \$50 \(26%\)/);
});

test("a skipped consolidation run is counted apart from finished, in no cost-per-run divisor and not in the month's runs", () => {
  const skipped: RunRow = { ...run("consolidate:databot:1", "2026-12-03T02:30:00.000Z", "finished", "skipped", "consolidate:databot:2026-12-03T02:30:00.000Z"), sessionId: undefined, agent: undefined };
  delete (skipped as { sessionId?: string }).sessionId;
  delete (skipped as { agent?: string }).agent;
  const withSkip = [...rows, skipped, { ...skipped, id: "consolidate:databot:2026-12-02T02:30:00.000Z", at: "2026-12-02T02:30:00.000Z", finishedAt: "2026-12-02T02:30:00.000Z" } as RunRow];
  const { data, markdown } = buildReportCard({ bot, rows: withSkip, now: NOW, days: 3 });
  assert.deepEqual(data.days[2]!.runs, { finished: 0, skipped: 1, failed: 1, cancelled: 0, error: 1 });
  assert.deepEqual(data.days[1]!.runs, { finished: 0, skipped: 1, failed: 1, cancelled: 1, error: 0 });
  assert.equal(data.days[2]!.costPerCompletedRunUsd, null, "a skipped run does not make a finished one");
  assert.equal(data.monthToDate.runs, 4, "a skipped run is no run of the bot's work");
  assert.match(markdown, /Skipped counts runs that ended before any model turn/);
});
