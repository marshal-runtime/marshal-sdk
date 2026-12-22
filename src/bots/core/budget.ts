import { BOT_LABEL, DEFAULT_ALERT_AT, type BotEntry, type BudgetNotice, type BudgetRow, type CostRow, type LedgerRow, type MonthToDate } from "../types.js";

const STEP = 0.5;
const round = (value: number) => Math.round(value * 1000) / 1000;

/** The ascending thresholds up to `upTo`: `alertAt` (default DEFAULT_ALERT_AT), then every further +0.5. */
export function budgetThresholds(alertAt: readonly number[] | undefined, upTo: number): number[] {
  const base = [...(alertAt?.length ? alertAt : DEFAULT_ALERT_AT)].sort((left, right) => left - right);
  const result = base.filter((threshold) => threshold <= upTo + 1e-9);
  if (!Number.isFinite(upTo) || result.length < base.length) return result;
  for (let next = round(base[base.length - 1]! + STEP); next <= upTo + 1e-9 && result.length < 100_000; next = round(next + STEP)) result.push(next);
  return result;
}

const monthRange = (month: string): { start: string; end: string } => {
  const [year, number] = month.split("-").map(Number) as [number, number];
  return { start: new Date(Date.UTC(year, number - 1, 1)).toISOString(), end: new Date(Date.UTC(year, number, 1)).toISOString() };
};

/** M1: cut-off turns reported no cost; each is bounded by its agent's own `maxBudgetUsd`. */
export const unknownTurnsText = (turns: number): string =>
  `${turns} cut-off turn${turns === 1 ? "" : "s"} of unknown cost, each at most its agent's maxBudgetUsd`;

/**
 * Month-to-date spend of `bot` in `month` (UTC `YYYY-MM`) from cost and run rows: per session, its newest cumulative
 * `costUsd` in the month minus its newest cumulative before the month (0 when none); summed over the bot's sessions.
 * `rows` must be every row (`LedgerQuery.every`), not the newest per id, from before the month on (and, for a run
 * count, the month's run rows): a session's cost rows share one id.
 */
export function monthToDate(rows: readonly LedgerRow[], bot: string, month: string): MonthToDate {
  const { start, end } = monthRange(month);
  const ofBot = (row: LedgerRow) => row.labels?.[BOT_LABEL] === bot;
  const sessions = new Map<string, { inMonth?: CostRow; before?: CostRow }>();
  for (const row of rows) {
    if (row.kind !== "cost" || !ofBot(row) || row.at >= end) continue;
    const key = row.sessionId ?? row.id;
    const held = sessions.get(key) ?? {};
    const slot = row.at >= start ? "inMonth" : "before";
    if (!held[slot] || row.at >= held[slot]!.at) held[slot] = row;
    sessions.set(key, held);
  }
  const agentOfRoot = new Map<string, string>();
  const runKeys = new Set<string>();
  for (const row of rows) {
    if (row.kind !== "run" || !ofBot(row)) continue;
    if (row.agent) {
      agentOfRoot.set(row.sessionId ?? row.id, row.agent);
      agentOfRoot.set(row.id, row.agent);
    }
    // Job runs (KPI measures, the report card) are the host's clock, not the bot's work.
    if (row.at >= start && row.at < end && !row.id.startsWith("job:") && row.outcome !== "skipped") runKeys.add(row.sessionId ?? row.id);
  }
  let spentUsd = 0;
  let costUnknownTurns = 0;
  const byAgent: Record<string, number> = {};
  for (const held of sessions.values()) {
    if (!held.inMonth) continue;
    const spent = Math.max(0, held.inMonth.costUsd - (held.before?.costUsd ?? 0));
    spentUsd += spent;
    costUnknownTurns += Math.max(0, (held.inMonth.costUnknownTurns ?? 0) - (held.before?.costUnknownTurns ?? 0));
    const agent = agentOfRoot.get(held.inMonth.rootSessionId) ?? "unknown";
    byAgent[agent] = (byAgent[agent] ?? 0) + spent;
  }
  return { bot, month, spentUsd, costUnknownTurns, byAgent, runs: runKeys.size };
}

/**
 * The highest threshold newly crossed this month for this budget (none already reported under
 * `${bot}:${month}:${budgetUsd}:${threshold}`), or undefined. Report-only: nothing is ever held.
 *
 * Only the highest crossed threshold is a candidate: when it was already reported, lower unreported ones are subsumed
 * by that notice and nothing is returned, so one jump from 0% to 1500% gives one notice, not thirty.
 */
export function evaluateBudget(input: { bot: BotEntry; budgetUsd: number; mtd: MonthToDate; reported: readonly BudgetRow[] }): BudgetNotice | undefined {
  const { bot, budgetUsd, mtd, reported } = input;
  if (!(budgetUsd > 0)) return undefined;
  const ratio = mtd.spentUsd / budgetUsd;
  if (!Number.isFinite(ratio)) return undefined;
  const crossed = budgetThresholds(bot.budget?.alertAt, ratio);
  const threshold = crossed[crossed.length - 1];
  if (threshold === undefined) return undefined;
  // A notice at or above this threshold already covered it: a figure that later drops never sends a lower one.
  if (reported.some((row) => row.bot === bot.id && row.month === mtd.month && row.budgetUsd === budgetUsd && row.threshold >= threshold)) return undefined;
  const agents = Object.entries(mtd.byAgent)
    .filter(([, spent]) => spent > 0)
    .sort((left, right) => right[1] - left[1])
    .map(([agent, spent]) => `${agent} $${spent.toFixed(2)}`);
  const unknown = mtd.costUnknownTurns > 0 ? unknownTurnsText(mtd.costUnknownTurns) : undefined;
  const spent = `${unknown ? "at least " : ""}$${mtd.spentUsd.toFixed(2)}`;
  const detail = [`${spent} over ${mtd.runs} run${mtd.runs === 1 ? "" : "s"}`, ...agents, ...(unknown ? [unknown] : [])].join("; ");
  const name = bot.identity?.displayName ?? bot.title;
  return {
    threshold,
    text: `${name} is at ${Math.round(ratio * 100)}% of its $${budgetUsd} monthly budget (API-equivalent, reported by the backend): ${detail}. Pause: \`marshal.bots.pause {bot: "${bot.id}"}\`.`,
    row: {
      v: 1,
      kind: "budget",
      id: `${bot.id}:${mtd.month}:${budgetUsd}:${threshold}`,
      bot: bot.id,
      month: mtd.month,
      budgetUsd,
      threshold,
      spentUsd: mtd.spentUsd,
      labels: { [BOT_LABEL]: bot.id },
    },
  };
}
