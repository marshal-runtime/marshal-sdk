import fs from "node:fs";
import path from "node:path";

import type { LedgerQuery, LedgerRow, LedgerStore } from "../types.js";

/** `YYYY-MM` (UTC) of an ISO time: the ledger month file a row lives in. */
export function ledgerMonth(at: string): string {
  return new Date(at).toISOString().slice(0, 7);
}

const MONTH_FILE = /^(\d{4}-\d{2})\.jsonl$/;

const matches = (row: LedgerRow, q: LedgerQuery): boolean => {
  if (q.kinds && !q.kinds.includes(row.kind)) return false;
  if (q.automationId !== undefined && row.automationId !== q.automationId) return false;
  if (q.label) {
    const own = (row as { bot?: unknown }).bot;
    const viaRow = q.label.key === "bot" && typeof own === "string" && own === q.label.value;
    if (!viaRow && row.labels?.[q.label.key] !== q.label.value) return false;
  }
  if (q.since !== undefined && row.at < q.since) return false;
  if (q.until !== undefined && row.at >= q.until) return false;
  return true;
};

/**
 * `<root>/ledger/<YYYY-MM>.jsonl`, one JSON row per line, append-only. One host process owns `root`.
 *
 * `query` filters first and then keeps the newest row per `(kind, id)` within what is left, so a caller that needs
 * a session's cumulative cost before and after a boundary asks twice (`until` the boundary, `since` the boundary).
 */
export class FileLedgerStore implements LedgerStore {
  constructor(readonly root: string) {}

  private get directory(): string {
    return path.join(this.root, "ledger");
  }

  async append(rows: readonly LedgerRow[]): Promise<void> {
    if (rows.length === 0) return;
    const byMonth = new Map<string, string[]>();
    for (const row of rows) {
      const month = ledgerMonth(row.at);
      const lines = byMonth.get(month) ?? [];
      lines.push(JSON.stringify(row));
      byMonth.set(month, lines);
    }
    await fs.promises.mkdir(this.directory, { recursive: true });
    for (const [month, lines] of byMonth) {
      await fs.promises.appendFile(path.join(this.directory, `${month}.jsonl`), `${lines.join("\n")}\n`, "utf8");
    }
  }

  async query(q: LedgerQuery): Promise<LedgerRow[]> {
    let names: string[];
    try {
      names = await fs.promises.readdir(this.directory);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
      throw error;
    }
    const first = q.since !== undefined ? ledgerMonth(q.since) : undefined;
    const last = q.until !== undefined ? ledgerMonth(q.until) : undefined;
    const months = names
      .map((name) => MONTH_FILE.exec(name)?.[1])
      .filter((month): month is string => month !== undefined && (first === undefined || month >= first) && (last === undefined || month <= last))
      .sort();
    const newest = new Map<string, LedgerRow>();
    for (const month of months) {
      const text = await fs.promises.readFile(path.join(this.directory, `${month}.jsonl`), "utf8");
      for (const line of text.split("\n")) {
        if (!line.trim()) continue;
        let row: LedgerRow;
        try {
          row = JSON.parse(line) as LedgerRow;
        } catch {
          continue;
        }
        if (!row || typeof row !== "object" || typeof row.kind !== "string" || typeof row.id !== "string" || typeof row.at !== "string") continue;
        if (!matches(row, q)) continue;
        const key = `${row.kind}\u0000${row.id}`;
        newest.delete(key);
        newest.set(key, row);
      }
    }
    const rows = [...newest.values()].sort((left, right) => (left.at < right.at ? -1 : left.at > right.at ? 1 : 0));
    return q.limit !== undefined && q.limit >= 0 ? rows.slice(Math.max(0, rows.length - q.limit)) : rows;
  }
}
