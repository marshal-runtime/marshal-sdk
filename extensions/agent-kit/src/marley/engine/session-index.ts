// Extract of zygstinct apps/agent-server/src/engine/session-index.ts at 854edecba: only coalesceIndexWrites, IndexWriter.
import * as fs from "node:fs";
import * as path from "node:path";

/**
 * The SDK's FileSessionStore (marshal-sdk-port host) rewrites `<state>/marshal-sessions/index.json`, every session record it holds, pretty-printed, with
 * `writeFileSync` on every create, update and appended message. The folder outlives restarts and every composer turn adds records, so the file only
 * grows, and each turn makes several of those writes on the server's one thread. On staging (2026-11-27, R50) that stalled the event loop for about 6 s
 * whenever a composer run started: a hedge timer set for 10 s fired at 15.8 s, and the Gemini run beside a starting Claude run waited 6.8 s for a VM
 * check that takes 0.5 s alone. Chat turns wait behind the same stalls.
 *
 * Here those writes are coalesced: a change marks the index dirty, and one write follows `delayMs` later with the records as they are then, the file
 * written and renamed asynchronously, never two at once. A write that fails leaves the index dirty (tried again after `retryMs`, and by `flush`), removes
 * its temporary file and warns. `flush` (at dispose) waits for a write in flight and writes what is still pending. A crash loses at most the last
 * `delayMs` of index changes: the sessions' own folders and the org store keep their transcripts; an index entry lost that way only means a resume of
 * that session does not find its record and starts from the VM's copy. Returns null when the store is not the shape this knows (an SDK that changed it),
 * and the store is left as it is.
 */

const INDEX_FILE = "index.json";

/** A write whose serialization takes this long is logged, with the index's size: what the stall costs, on the real store. */
const SLOW_SERIALIZE_MS = 100;

export interface IndexWriter {
  /** Waits for a write in flight, then writes what is still pending (synchronously). Throws when that last write fails. */
  flush(): Promise<void>;
}

type Log = (event: string, fields: Record<string, unknown>) => void;

export function coalesceIndexWrites(
  store: unknown,
  options: { delayMs: number; retryMs?: number; log?: Log; warn?: Log; now?: () => number },
): IndexWriter | null {
  const target = store as { writeIndex?: unknown; root?: unknown; records?: unknown };
  if (typeof target.writeIndex !== "function" || typeof target.root !== "string" || !(target.records instanceof Map)) return null;
  const records = target.records as Map<string, unknown>;
  const file = path.join(target.root, INDEX_FILE);
  // Writes never overlap (one in flight at most, and `flush` waits for it), so one temporary name serves them all and a failed one leaves nothing new.
  const temporary = `${file}.${process.pid}.tmp`;
  const now = options.now ?? Date.now;
  const retryMs = options.retryMs ?? Math.max(options.delayMs, 5000);
  let timer: NodeJS.Timeout | null = null;
  let writing: Promise<void> | null = null;
  let dirty = false;
  let failing = false;
  const serialize = (): { text: string; ms: number } => {
    const started = now();
    // Not pretty-printed (the SDK writes one space of indent): the store's reader parses either, and the file is a third smaller.
    const text = JSON.stringify([...records.values()]);
    return { text, ms: now() - started };
  };
  const written = (serialized: { text: string; ms: number }, ms: number): void => {
    if (failing) { failing = false; options.warn?.("marshal_engine.index_write_recovered", { records: records.size }); }
    if (serialized.ms >= SLOW_SERIALIZE_MS) options.log?.("marshal_engine.index_written", { records: records.size, bytes: Buffer.byteLength(serialized.text), serializeMs: serialized.ms, ms });
  };
  const failed = (error: unknown): void => {
    // The change is still to be written: kept dirty, so the next try and `flush` write it.
    dirty = true;
    fs.rmSync(temporary, { force: true });
    // Once per failing stretch, not every retry.
    if (!failing) options.warn?.("marshal_engine.index_write_failed", { records: records.size, message: error instanceof Error ? error.message : String(error) });
    failing = true;
  };
  const write = async (): Promise<void> => {
    dirty = false;
    const started = now();
    const serialized = serialize();
    try {
      await fs.promises.writeFile(temporary, serialized.text);
      await fs.promises.rename(temporary, file);
    } catch (error) {
      failed(error);
      return;
    }
    written(serialized, now() - started);
  };
  const arm = (ms: number): void => {
    if (timer !== null || writing !== null) return;
    timer = setTimeout(run, Math.max(0, ms));
    timer.unref?.();
  };
  const run = (): void => {
    timer = null;
    writing = write().finally(() => {
      writing = null;
      if (dirty) arm(failing ? retryMs : options.delayMs);
    });
  };
  const schedule = (): void => {
    dirty = true;
    arm(failing ? retryMs : options.delayMs);
  };
  target.writeIndex = schedule;
  return {
    flush: async () => {
      if (timer !== null) { clearTimeout(timer); timer = null; }
      while (writing) await writing;
      if (timer !== null) { clearTimeout(timer); timer = null; }
      if (!dirty) return;
      dirty = false;
      const started = now();
      const serialized = serialize();
      try {
        fs.writeFileSync(temporary, serialized.text);
        fs.renameSync(temporary, file);
      } catch (error) {
        failed(error);
        throw error;
      }
      written(serialized, now() - started);
    },
  };
}
