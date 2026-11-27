// Extract of zygstinct apps/agent-server/src/routines/outcomes.ts at 854edecba: only RoutineOutcomes:declare, copiesAsText, OUTCOME_FILE_MAX_BYTES, OUTCOME_MAX_FILES, OUTCOME_RUN_MAX_BYTES.
import path from "node:path";
import type Database from "better-sqlite3";
import type { Logger } from "../logger.js";
import { inert, type RoutineReport } from "./routine-report.js";

/**
 * What every routine run leaves for the brand's other agents to read (docs/design/routine-outcomes.md; Omer, 2026-11-27): one folder per run,
 * `routines/<routine>/<run>/`, with `status.json`, the run's report and its text outputs, kept the same way for every routine: a fire of the routine engine, an
 * awaited run (free time, its follow-up, the dream, the store watch), the server's Meta and Amazon analyses and the brief send.
 *
 * Server-owned: the index rows are in agent.db and the file bodies under the agent server's state volume, never on the brand VM (a brand VM file is readable by
 * every chat of the brand, PM03, so figures cannot sit there, SB20). A path a model names is looked up as (routine, run, file name) in the index and never joined
 * into a filesystem path; every path component the server writes matches a fixed pattern.
 *
 * Two views (decided by the caller from a fresh directory read, never from model input): `full` reads every file; `limited` reads `status.json` and the files
 * the writer marked `public` (the UA engine's money-free record), never a report's words. Videos, voice and images are named with the path they already have
 * and never copied here: uploaded artifacts keep their own life in file storage, and only this store's rows and bodies are deleted after OUTCOME_KEEP_DAYS.
 *
 * Text in these files is data a run wrote (untrusted). It is stored as written and made inert, or handed over as a quoted tool result, where it is framed (PI01).
 */
export const OUTCOME_KEEP_DAYS = 90;

export const OUTCOME_MAX_FILES = 12;

export const OUTCOME_FILE_MAX_BYTES = 256 * 1024;

export const OUTCOME_RUN_MAX_BYTES = 1024 * 1024;

/** The most characters one read returns; a longer file is read on with `offset`. */
export const OUTCOME_READ_CHARS = 20_000;

/** A recorded file whose body could not be read (outcomes `read`, log code). */
export const OUTCOME_FILE_UNREADABLE = "outcome_file_unreadable";

export type OutcomeStatus = "ok" | "failed" | "waiting" | "interrupted";

export type OutcomeView = "full" | "limited";

export type FileView = "full" | "public";

const TEXT_EXTENSIONS = new Set([".md", ".txt", ".json", ".csv"]);

/** Where the file bodies live. The folder backend is the release's; a bucket prefix can replace it without touching a caller. */
export interface OutcomeFiles {
  /** Writes one file of a run; every component already matched its pattern. Throws when it cannot be written. */
  write(brandId: string, routineId: string, run: string, name: string, body: Buffer): void;
  /** The file's bytes, or null when it is not there. Any other failure (permissions, I/O) throws: it is not "not there". */
  read(brandId: string, routineId: string, run: string, name: string): Buffer | null;
  removeRun(brandId: string, routineId: string, run: string): void;
}

export interface OutcomeTags {
  routine: string;
  status: OutcomeStatus;
  /** Fixed per routine by the server (ROUTINE_FACTS), never read out of a run's text. */
  topics: string[];
  /** The days of data the run covered, when it said. */
  from: string | null;
  to: string | null;
  /** Names from typed sources only (the UA public record's campaigns); empty for every other run. */
  entities: string[];
}

export interface OutcomeFileInput { name: string; body: Buffer | string; view: FileView }

export interface OutcomeInput {
  brandId: string;
  routineId: string;
  /** The run's own id (a Marshal session, a UA run id): filing the same run twice writes nothing the second time. */
  sourceRun: string;
  /** The routine's display name for the report's heading. */
  name: string;
  startedAt: number;
  endedAt: number;
  status: OutcomeStatus;
  /** The server's fixed reason, or the run report's typed outcome; never a sentence a model wrote. */
  reason: string | null;
  covers?: { from?: string | null; to?: string | null };
  topics?: readonly string[];
  entities?: readonly string[];
  /** The run's typed report (routine-report/1), when it left one. */
  report?: RoutineReport | null;
  /** The final text of a run that writes no report (an awaited run), kept as the report's body. */
  finalText?: string | null;
  files?: readonly OutcomeFileInput[];
  /** Files the run named that stay where they are (a video, a voice note, an image, anything not text): named in the report, never copied. */
  artifacts?: readonly { kind: string; path: string }[];
}

export interface OutcomeRow {
  routine: string;
  run: string;
  /** `routines/<routine>/<run>/`. */
  path: string;
  startedAt: string;
  endedAt: string;
  status: OutcomeStatus;
  reason: string | null;
  covers: { from: string | null; to: string | null };
  tags: OutcomeTags;
  /** True when the folder holds more than `status.json`. */
  readable: boolean;
}

export interface OutcomeFileRow { name: string; view: FileView; bytes: number }

export type OutcomeRead =
  | { status: "ok"; path: string; view: FileView; bytes: number; offset: number; content: string; next: number | null }
  | { status: "not_found"; path: string }
  | { status: "refused"; path: string; reason: "members_direct_chat_only" }
  /** The file is on record but its body could not be read (permissions, I/O, a body missing under its row): never reported as not found. */
  | { status: "unavailable"; path: string; reason: typeof OUTCOME_FILE_UNREADABLE };

export type OutcomeListing =
  | { status: "ok"; path: string; routines: { routine: string; runs: number; latest: OutcomeRow }[] }
  | { status: "ok"; path: string; runs: OutcomeRow[]; more: number }
  | { status: "ok"; path: string; run: OutcomeRow; files: (OutcomeFileRow & { readable: boolean })[]; hidden?: number }
  | { status: "not_found"; path: string };

/** Whether a file a run named is text this store copies (by its extension; the bytes are bounded either way). */
export const copiesAsText = (file: string): boolean => TEXT_EXTENSIONS.has(path.posix.extname(file).toLowerCase());

export interface OutcomeStoreDeps {
  db: Database.Database;
  files: OutcomeFiles;
  logger: Pick<Logger, "info" | "warn" | "error">;
  now?: () => number;
}

export declare class RoutineOutcomes {
  private readonly deps;
  constructor(deps: OutcomeStoreDeps);
  private now;
  /**
   * Files one finished run. Never throws: a run whose outcome cannot be kept is logged at ERROR (`routine_outcome.write_failed`) and the run's own end stands.
   * Returns the folder, or null when nothing was written (an invalid id, a failed write, or the same run filed before: then its existing folder).
   */
record(input: OutcomeInput): { run: string; path: string } | null;
  private clear;
  private freeRun;
  private shaped;
  /** The newest run of each routine of the brand, with how many runs each has on record. */
latest(brandId: string): { routine: string; runs: number; latest: OutcomeRow }[];
  /** The brand's runs since `sinceMs`, newest first (for the Brain publish). */
since(brandId: string, sinceMs: number, limit: number): OutcomeRow[];
  /** A folder's listing: every routine, one routine's runs, or one run's files. `limited` sees only the public files and a count of the others. */
list(brandId: string, rawPath: unknown, view: OutcomeView): OutcomeListing;
  /** One file of one run, as text, at most OUTCOME_READ_CHARS from `offset` (characters). A file of the full view is refused to a limited reader, typed. */
read(brandId: string, rawPath: unknown, view: OutcomeView, offset?: any): OutcomeRead;
  /**
   * Deletes every run that ended more than OUTCOME_KEEP_DAYS ago: its folder, then its rows. A folder that cannot be removed keeps its rows, so the next sweep tries
   * it again, and is logged at ERROR with its code; the sweep goes on with the next run. Uploaded artifacts are not this store's and are untouched.
   */
prune(): { runs: number; failed: number };
}
