// Extract of zygstinct apps/agent-server/src/agent-extensions/run-checkpoints.ts at 854edecba: only AwaitedRuns, RunCheckpoints, AwaitedRun, RunCheckpoint.
import type Database from "better-sqlite3";
import type { ConversationKey } from "../store.js";

/**
 * One run of the routine engine that started and has not settled, as the server needs it to carry the run across a restart: where it runs (its home and
 * data-grant member), which slot its report, run-log row and graph node are keyed by, and what the server already took from it (`outboxed`). It holds no
 * prompt, no model output and no secret; the run's own words stay in its session on the brand VM.
 */
export interface RunCheckpoint {
  sessionId: string;
  brandId: string;
  routineId: string;
  slot: number;
  home: ConversationKey;
  runMember: string | null;
  /** A run the inspector fired for a test chain: never resumed, and its interrupted end is told under the test slot. */
  testSlot: string | null;
  /** The routine record as the run started, for the re-check of each batch it puts to the outbox (runSends). */
  delivery: { revision: number; memberId: string } | null;
  pixelWalk: { websiteUrl: string; daily?: true } | null;
  /** The shop day the run covers, as its fire said it. */
  covers: string;
  /** The routine record's revision when the run started; null for a routine with no record. A resume needs the same revision, still enabled. */
  revision: number | null;
  /** How many times a restart cut this run and the server resumed it. */
  resumes: number;
  /** Outbox parts the server read from the run and handed over so far. */
  outboxed: number;
  startedAt: number;
}

interface Row {
  session_id: string; brand_id: string; routine_id: string; slot: number; home: string; run_member: string | null; test_slot: string | null;
  delivery: string | null; pixel_walk: string | null; covers: string; revision: number | null; resumes: number; outboxed: number; started_at: number;
}

const fromRow = (row: Row): RunCheckpoint => ({
  sessionId: row.session_id, brandId: row.brand_id, routineId: row.routine_id, slot: row.slot, home: JSON.parse(row.home) as ConversationKey,
  runMember: row.run_member, testSlot: row.test_slot,
  delivery: row.delivery ? (JSON.parse(row.delivery) as RunCheckpoint["delivery"]) : null,
  pixelWalk: row.pixel_walk ? (JSON.parse(row.pixel_walk) as RunCheckpoint["pixelWalk"]) : null,
  covers: row.covers, revision: row.revision, resumes: row.resumes, outboxed: row.outboxed, startedAt: row.started_at,
});

/**
 * The engine's durable list of runs in flight (agent.db). A row is written when a run starts on its sandbox and removed when the run's outcome was told
 * to the server, so after a restart the rows are exactly the runs that were cut: started, never finished. The engine resumes or fails each one once
 * (ExtensionRoutineEngine.recoverInterrupted).
 */
export class RunCheckpoints {
  constructor(private readonly db: Database.Database, private readonly now: () => number = Date.now) {
    db.exec(`CREATE TABLE IF NOT EXISTS routine_run_checkpoints (
      session_id TEXT PRIMARY KEY, brand_id TEXT NOT NULL, routine_id TEXT NOT NULL, slot INTEGER NOT NULL, home TEXT NOT NULL,
      run_member TEXT, test_slot TEXT, delivery TEXT, pixel_walk TEXT, covers TEXT NOT NULL DEFAULT '', revision INTEGER,
      resumes INTEGER NOT NULL DEFAULT 0, outboxed INTEGER NOT NULL DEFAULT 0, started_at INTEGER NOT NULL
    )`);
  }

  /** The run started. A resumed run keeps its row (and its counts): only the first start writes one. */
  open(run: Omit<RunCheckpoint, "resumes" | "outboxed" | "startedAt">): void {
    this.db.prepare(`INSERT INTO routine_run_checkpoints (session_id,brand_id,routine_id,slot,home,run_member,test_slot,delivery,pixel_walk,covers,revision,started_at)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT (session_id) DO NOTHING`)
      .run(run.sessionId, run.brandId, run.routineId, run.slot, JSON.stringify(run.home), run.runMember, run.testSlot,
        run.delivery ? JSON.stringify(run.delivery) : null, run.pixelWalk ? JSON.stringify(run.pixelWalk) : null, run.covers, run.revision, this.now());
  }

  get(sessionId: string): RunCheckpoint | null {
    const row = this.db.prepare("SELECT * FROM routine_run_checkpoints WHERE session_id=?").get(sessionId) as Row | undefined;
    return row ? fromRow(row) : null;
  }

  has(sessionId: string): boolean {
    return this.db.prepare("SELECT 1 FROM routine_run_checkpoints WHERE session_id=?").get(sessionId) !== undefined;
  }

  /** Every run in flight, oldest first. */
  all(): RunCheckpoint[] {
    return (this.db.prepare("SELECT * FROM routine_run_checkpoints ORDER BY started_at, session_id").all() as Row[]).map(fromRow);
  }

  /** Counts one resume, before the resumed turn starts: a run that takes the server down with it is not resumed without end. Returns the new count. */
  resumed(sessionId: string): number {
    const row = this.db.prepare("UPDATE routine_run_checkpoints SET resumes=resumes + 1 WHERE session_id=? RETURNING resumes").get(sessionId) as { resumes: number } | undefined;
    return row?.resumes ?? 0;
  }

  /** The server took `parts` more outbox parts from the run. */
  addOutboxed(sessionId: string, parts: number): void {
    this.db.prepare("UPDATE routine_run_checkpoints SET outboxed=outboxed + ? WHERE session_id=?").run(parts, sessionId);
  }

  /** The run's outcome was told: it is no longer in flight. */
  close(sessionId: string): void {
    this.db.prepare("DELETE FROM routine_run_checkpoints WHERE session_id=?").run(sessionId);
  }
}

/**
 * One awaited run a gate started (`runGated` through TriggerDispatcher.startAwaited: free time's hunt and follow pass, the dream, the store check,
 * competitor analyze and advise) and whose end its gate has not heard. Its answer goes to a caller that waits in this process, so a restart cannot
 * continue it: the gate starts it again from scratch. `restarts` is how many times that already happened to this run; `memo` is what its gate needs
 * to start the same run again and cannot read back (short plain fields, never the run's input or output).
 */
export interface AwaitedRun { id: number; brandId: string; routineId: string; startedAt: number; restarts: number; memo: Record<string, string> | null; outboxed: number }

/**
 * The engine's durable list of awaited runs in flight (agent.db). A row is written when the run is asked for and removed when its gate got an end
 * that was the run's own, so after a restart the rows are exactly the awaited runs that were cut (ExtensionRoutineEngine.recoverAwaited).
 */
export class AwaitedRuns {
  constructor(private readonly db: Database.Database, private readonly now: () => number = Date.now) {
    db.exec(`CREATE TABLE IF NOT EXISTS routine_awaited_runs (
      id INTEGER PRIMARY KEY AUTOINCREMENT, brand_id TEXT NOT NULL, routine_id TEXT NOT NULL, started_at INTEGER NOT NULL,
      restarts INTEGER NOT NULL DEFAULT 0, memo TEXT
    )`);
    // How many outbox parts the run handed over (sendsOf): a run that sent something is not started again from scratch.
    if (!(db.prepare("PRAGMA table_info(routine_awaited_runs)").all() as { name: string }[]).some((column) => column.name === "outboxed")) db.exec("ALTER TABLE routine_awaited_runs ADD COLUMN outboxed INTEGER NOT NULL DEFAULT 0");
  }

  addOutboxed(id: number, parts: number): void {
    this.db.prepare("UPDATE routine_awaited_runs SET outboxed=outboxed+? WHERE id=?").run(parts, id);
  }

  open(run: { brandId: string; routineId: string; restarts: number; memo: Record<string, string> | null }): number {
    return Number(this.db.prepare("INSERT INTO routine_awaited_runs (brand_id,routine_id,started_at,restarts,memo) VALUES (?,?,?,?,?)")
      .run(run.brandId, run.routineId, this.now(), run.restarts, run.memo ? JSON.stringify(run.memo) : null).lastInsertRowid);
  }

  /** Every awaited run in flight, oldest first. */
  all(): AwaitedRun[] {
    const rows = this.db.prepare("SELECT * FROM routine_awaited_runs ORDER BY started_at, id").all() as { id: number; brand_id: string; routine_id: string; started_at: number; restarts: number; memo: string | null; outboxed: number }[];
    return rows.map((row) => ({ id: row.id, brandId: row.brand_id, routineId: row.routine_id, startedAt: row.started_at, restarts: row.restarts, memo: row.memo ? (JSON.parse(row.memo) as Record<string, string>) : null, outboxed: row.outboxed }));
  }

  close(id: number): void {
    this.db.prepare("DELETE FROM routine_awaited_runs WHERE id=?").run(id);
  }
}
