import type { BotEntry, LedgerRow, ReportCard } from "../types.js";

/** The bot's report card from the ledger only (DESIGN §8): per day over `days` (default 14), month-to-date, accountable KPI vs cost. */
export function buildReportCard(input: { bot: BotEntry; rows: readonly LedgerRow[]; now: Date; days?: number; budgetUsd?: number }): ReportCard {
  void input;
  throw new Error("not implemented yet (Lane A core)");
}
