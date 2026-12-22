import fs from "node:fs";
import path from "node:path";

import type { LedgerQuery, LedgerRow, LedgerStore } from "../types.js";

const invalid = (message: string) => Object.assign(new Error(message), { code: "invalid-request" });

/** Milliseconds of an ISO time; an unreadable time is the caller's mistake (`invalid-request`). */
function timeOf(at: string, field: string): number {
  const ms = Date.parse(at);
  if (!Number.isFinite(ms)) throw invalid(`${field} must be an ISO time.`);
  return ms;
}

/** `YYYY-MM` (UTC) of an ISO time: the ledger month file a row lives in. */
export function ledgerMonth(at: string): string {
  return new Date(timeOf(at, "at")).toISOString().slice(0, 7);
}

const MONTH_FILE = /^(\d{4}-\d{2})\.jsonl$/;

const matches = (row: LedgerRow, at: number, q: LedgerQuery, since: number | undefined, until: number | undefined): boolean => {
  if (q.kinds && !q.kinds.includes(row.kind)) return false;
  if (q.automationId !== undefined && row.automationId !== q.automationId) return false;
  if (q.label) {
    const own = (row as { bot?: unknown }).bot;
    const viaRow = q.label.key === "bot" && typeof own === "string" && own === q.label.value;
    if (!viaRow && row.labels?.[q.label.key] !== q.label.value) return false;
  }
  if (since !== undefined && at < since) return false;
  if (until !== undefined && at >= until) return false;
  return true;
};

/**
 * `<root>/ledger/<YYYY-MM>.jsonl`, one JSON row per line, append-only. One host process owns `root`.
 *
 * `query` filters first and then keeps the newest row per `(kind, id)` within what is left; `every: true` keeps every
 * row instead (what `monthToDate` and `buildReportCard` need, since cost rows restate a running total under one id).
 */
export class FileLedgerStore implements LedgerStore {
  private writes: Promise<void> = Promise.resolve();

  constructor(readonly root: string) {}

  private get directory(): string {
    return path.join(this.root, "ledger");
  }

  /** Appends one write at a time, so a torn-line check and its append never interleave with another append. */
  append(rows: readonly LedgerRow[]): Promise<void> {
    const write = this.writes.then(() => this.write(rows));
    this.writes = write.catch(() => undefined);
    return write;
  }

  private async write(rows: readonly LedgerRow[]): Promise<void> {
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
      const file = path.join(this.directory, `${month}.jsonl`);
      // A process that died mid-append leaves a last line with no newline: start on a fresh line, or the next row is
      // glued to the torn one and lost with it.
      const lead = (await endsTorn(file)) ? "\n" : "";
      await fs.promises.appendFile(file, `${lead}${lines.join("\n")}\n`, "utf8");
    }
  }

  async query(q: LedgerQuery): Promise<LedgerRow[]> {
    const since = q.since !== undefined ? timeOf(q.since, "since") : undefined;
    const until = q.until !== undefined ? timeOf(q.until, "until") : undefined;
    let names: string[];
    try {
      names = await fs.promises.readdir(this.directory);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
      throw error;
    }
    const first = since !== undefined ? new Date(since).toISOString().slice(0, 7) : undefined;
    const last = until !== undefined ? new Date(until).toISOString().slice(0, 7) : undefined;
    const months = names
      .map((name) => MONTH_FILE.exec(name)?.[1])
      .filter((month): month is string => month !== undefined && (first === undefined || month >= first) && (last === undefined || month <= last))
      .sort();
    const kept = new Map<string, { row: LedgerRow; at: number }>();
    const all: { row: LedgerRow; at: number }[] = [];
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
        const at = Date.parse(row.at);
        if (!Number.isFinite(at) || !matches(row, at, q, since, until)) continue;
        if (q.every) {
          all.push({ row, at });
          continue;
        }
        const key = `${row.kind}\u0000${row.id}`;
        kept.delete(key);
        kept.set(key, { row, at });
      }
    }
    // A stable sort: rows of the same time keep their append order.
    const rows = (q.every ? all : [...kept.values()]).sort((left, right) => left.at - right.at).map((entry) => entry.row);
    return q.limit !== undefined && q.limit >= 0 ? rows.slice(Math.max(0, rows.length - q.limit)) : rows;
  }
}

async function endsTorn(file: string): Promise<boolean> {
  let handle: fs.promises.FileHandle | undefined;
  try {
    handle = await fs.promises.open(file, "r");
    const { size } = await handle.stat();
    if (size === 0) return false;
    const last = Buffer.alloc(1);
    await handle.read(last, 0, 1, size - 1);
    return last[0] !== 0x0a;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw error;
  } finally {
    await handle?.close();
  }
}
