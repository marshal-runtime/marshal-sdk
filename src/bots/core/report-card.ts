import { BOT_LABEL, type BotEntry, type CostRow, type KpiRow, type LedgerRow, type ReportCard, type ReportCardDay, type RunRow } from "../types.js";
import { monthToDate, unknownTurnsText } from "./budget.js";

const DAY_MS = 86_400_000;
const COST_BASIS = "API-equivalent, reported by the backend";

const dayOf = (at: string) => at.slice(0, 10);
const startOf = (day: string) => `${day}T00:00:00.000Z`;
const number = (value: number | null | undefined, digits = 3) => (value === null || value === undefined ? "–" : String(Number(value.toFixed(digits))));
const money = (value: number) => `$${value.toFixed(2)}`;

/** The newest of a session's cost rows strictly before `before` (an ISO time), by `at`. */
function cumulativeBefore(rows: readonly CostRow[], before: string): CostRow | undefined {
  let found: CostRow | undefined;
  for (const row of rows) if (row.at < before && (!found || row.at >= found.at)) found = row;
  return found;
}

/**
 * The bot's report card from the ledger only (DESIGN §8): per day over `days` (default 14), month-to-date, accountable
 * KPI vs cost. `rows` must be every row (`LedgerQuery.every`) from the month before the window on: a session's cost
 * rows restate its running total under one id, and its cost is split across days from all of them.
 */
export function buildReportCard(input: { bot: BotEntry; rows: readonly LedgerRow[]; now: Date; days?: number; budgetUsd?: number }): ReportCard {
  const { bot, now } = input;
  const dayCount = Math.max(1, Math.min(60, Math.floor(input.days ?? 14)));
  const rows = input.rows.filter((row) => row.labels?.[BOT_LABEL] === bot.id || (row as { bot?: string }).bot === bot.id);
  const today = dayOf(now.toISOString());
  const days: string[] = [];
  for (let back = dayCount - 1; back >= 0; back -= 1) days.push(dayOf(new Date(Date.parse(startOf(today)) - back * DAY_MS).toISOString()));

  const accountableKpi = bot.kpis?.find((kpi) => kpi.role === "accountable");
  const contextKpis = (bot.kpis ?? []).filter((kpi) => kpi.role !== "accountable");
  const kpiRows = rows.filter((row): row is KpiRow => row.kind === "kpi" && row.bot === bot.id && row.test !== true);
  const latestKpi = (id: string, day?: string): KpiRow | undefined =>
    kpiRows.filter((row) => row.kpi === id && (day === undefined || dayOf(row.at) === day)).sort((left, right) => (left.at < right.at ? -1 : 1)).at(-1);

  // A run is its newest row; job runs are the host's clock and are not counted.
  const newestRun = new Map<string, RunRow>();
  for (const row of rows) {
    if (row.kind !== "run" || row.id.startsWith("job:")) continue;
    const key = row.sessionId ?? row.id;
    const held = newestRun.get(key);
    if (!held || row.at >= held.at) newestRun.set(key, row);
  }

  const costBySession = new Map<string, CostRow[]>();
  for (const row of rows) {
    if (row.kind !== "cost") continue;
    const key = row.sessionId ?? row.id;
    costBySession.set(key, [...(costBySession.get(key) ?? []), row]);
  }

  const cardDays: ReportCardDay[] = days.map((day) => {
    const next = new Date(Date.parse(startOf(day)) + DAY_MS).toISOString();
    let costUsd = 0;
    let costUnknownTurns = 0;
    for (const sessionRows of costBySession.values()) {
      const end = cumulativeBefore(sessionRows, next);
      if (!end) continue;
      const begin = cumulativeBefore(sessionRows, startOf(day));
      costUsd += Math.max(0, end.costUsd - (begin?.costUsd ?? 0));
      costUnknownTurns += Math.max(0, (end.costUnknownTurns ?? 0) - (begin?.costUnknownTurns ?? 0));
    }
    const counts = { finished: 0, skipped: 0, failed: 0, cancelled: 0, error: 0 };
    for (const run of newestRun.values()) {
      if (run.state === "started" || dayOf(run.finishedAt ?? run.at) !== day) continue;
      // A skipped run ended before any model turn because nothing changed: it did no work, so it is not a finished one.
      if (run.outcome === "skipped") counts.skipped += 1;
      else if (run.state === "finished") counts.finished += 1;
      else {
        counts.failed += 1;
        if (run.outcome === "cancelled") counts.cancelled += 1;
        if (run.outcome === "error") counts.error += 1;
      }
    }
    const accountable = accountableKpi ? latestKpi(accountableKpi.id, day) : undefined;
    return {
      day,
      ...(accountableKpi && accountable ? { accountable: { value: accountable.value, ...(accountableKpi.target !== undefined ? { target: accountableKpi.target } : {}) } } : {}),
      context: Object.fromEntries(contextKpis.map((kpi) => [kpi.id, latestKpi(kpi.id, day)?.value ?? null])),
      runs: counts,
      costUsd,
      costPerCompletedRunUsd: counts.finished > 0 ? costUsd / counts.finished : null,
      costUnknownTurns,
    };
  });

  const month = now.toISOString().slice(0, 7);
  const mtd = monthToDate(rows, bot.id, month);
  const latest = accountableKpi ? latestKpi(accountableKpi.id) : undefined;
  const windowStart = startOf(days[0]!);
  const measured = accountableKpi ? kpiRows.filter((row) => row.kpi === accountableKpi.id && row.value !== null && row.at >= windowStart).sort((left, right) => (left.at < right.at ? -1 : 1)) : [];
  const change = measured.length >= 2 ? measured.at(-1)!.value! - measured[0]!.value! : null;
  const accountable =
    accountableKpi && latest
      ? {
          kpi: accountableKpi.id,
          title: accountableKpi.title,
          value: latest.value,
          ...(accountableKpi.target !== undefined ? { target: accountableKpi.target } : {}),
          asOf: latest.asOf,
          changeOverWindow: change,
        }
      : undefined;

  const name = bot.identity?.displayName ?? bot.title;
  const budget = input.budgetUsd ?? bot.budget?.monthlyUsd;
  const lines = [
    `# ${name} report card`,
    "",
    `Generated ${now.toISOString()}. Cost is ${COST_BASIS}.`,
    "",
    `Month to date (${month}): ${mtd.costUnknownTurns > 0 ? "at least " : ""}${money(mtd.spentUsd)}${budget !== undefined ? ` of $${budget} (${Math.round((mtd.spentUsd / budget) * 100)}%)` : ""} over ${mtd.runs} run${mtd.runs === 1 ? "" : "s"}${
      mtd.costUnknownTurns > 0 ? `; ${unknownTurnsText(mtd.costUnknownTurns)}` : ""
    }.`,
    accountable
      ? `Accountable KPI, ${accountable.title}: ${number(accountable.value)}${accountable.target !== undefined ? ` (target ${accountable.target})` : ""}, as of ${accountable.asOf}; change over ${dayCount} days: ${
          accountable.changeOverWindow === null ? "–" : `${accountable.changeOverWindow >= 0 ? "+" : ""}${number(accountable.changeOverWindow)}`
        }.`
      : "Accountable KPI: no measurement yet.",
    "",
    `| Day | ${accountableKpi?.id ?? "KPI"} | ${contextKpis.map((kpi) => kpi.id).join(" | ")}${contextKpis.length ? " | " : ""}Finished | Skipped | Failed | Cancelled | Error | Cost | Cost ÷ finished runs | Unknown turns |`,
    `|${"---|".repeat(10 + contextKpis.length)}`,
    ...cardDays.map(
      (day) =>
        `| ${day.day} | ${number(day.accountable?.value)} | ${contextKpis.map((kpi) => number(day.context[kpi.id])).join(" | ")}${contextKpis.length ? " | " : ""}${day.runs.finished} | ${day.runs.skipped} | ${day.runs.failed} | ${day.runs.cancelled} | ${day.runs.error} | ${money(day.costUsd)} | ${
          day.costPerCompletedRunUsd === null ? "–" : money(day.costPerCompletedRunUsd)
        } | ${day.costUnknownTurns} |`,
    ),
    "",
    "Skipped counts runs that ended before any model turn because nothing had changed (the nightly memory consolidation); they are not finished runs. Failed counts every run that ended failed; Cancelled and Error are the part of it that was cut off or ended in an error. Cost ÷ finished runs divides the day's whole cost (failed runs, owner answers and forks included) by the runs that finished.",
  ];

  return {
    markdown: `${lines.join("\n")}\n`,
    data: {
      bot: bot.id,
      generatedAt: now.toISOString(),
      days: cardDays,
      monthToDate: mtd,
      ...(budget !== undefined ? { budgetUsd: budget } : {}),
      ...(accountable ? { accountable } : {}),
      costBasis: COST_BASIS,
    },
  };
}
