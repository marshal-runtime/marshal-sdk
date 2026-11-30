import type { BotEntry, BudgetNotice, BudgetRow, LedgerRow, MonthToDate } from "../types.js";

/** The ascending thresholds up to `upTo`: `alertAt` (default DEFAULT_ALERT_AT), then every further +0.5. */
export function budgetThresholds(alertAt: readonly number[] | undefined, upTo: number): number[] {
  void alertAt; void upTo;
  throw new Error("not implemented yet (Lane A core)");
}

/**
 * Month-to-date spend of `bot` in `month` (UTC `YYYY-MM`) from cost and run rows: per session, its newest cumulative
 * `costUsd` in the month minus its newest cumulative before the month (0 when none); summed over the bot's sessions.
 * `rows` must include the month before.
 */
export function monthToDate(rows: readonly LedgerRow[], bot: string, month: string): MonthToDate {
  void rows; void bot; void month;
  throw new Error("not implemented yet (Lane A core)");
}

/**
 * The highest threshold newly crossed this month for this budget (none already reported under
 * `${bot}:${month}:${budgetUsd}:${threshold}`), or undefined. Report-only: nothing is ever held.
 */
export function evaluateBudget(input: { bot: BotEntry; budgetUsd: number; mtd: MonthToDate; reported: readonly BudgetRow[] }): BudgetNotice | undefined {
  void input;
  throw new Error("not implemented yet (Lane A core)");
}
