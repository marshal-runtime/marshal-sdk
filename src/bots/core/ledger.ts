import type { LedgerQuery, LedgerRow, LedgerStore } from "../types.js";

/** `YYYY-MM` (UTC) of an ISO time: the ledger month file a row lives in. */
export function ledgerMonth(at: string): string {
  return new Date(at).toISOString().slice(0, 7);
}

/** `<root>/ledger/<YYYY-MM>.jsonl`, one JSON row per line, append-only. One host process owns `root`. */
export class FileLedgerStore implements LedgerStore {
  constructor(readonly root: string) {}

  async append(rows: readonly LedgerRow[]): Promise<void> {
    void rows;
    throw new Error("not implemented yet (Lane A core)");
  }

  async query(q: LedgerQuery): Promise<LedgerRow[]> {
    void q;
    throw new Error("not implemented yet (Lane A core)");
  }
}
