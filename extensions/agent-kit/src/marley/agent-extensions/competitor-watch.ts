// Extract of zygstinct apps/agent-server/src/agent-extensions/competitor-watch.ts at 854edecba: only COMPETITOR_ADVISE, COMPETITOR_ANALYZE, COMPETITOR_COLLECT, COMPETITOR_DISCOVER, COMPETITOR_WATCH_EXTENSION.
import { randomUUID } from "node:crypto";
import { z } from "zod";
import type { Logger } from "../logger.js";
import type { ServerFire } from "./routine-engine.js";

/**
 * The competitor watch as an extension (MLY-870): the agents of `@marley/competitor-watch` (extensions/agents/competitor-watch, rendered by render.ts)
 * and the server's start of them. The package carries prompts, a task and the `competitor-watch` skill only. What a package may not hold stays on the
 * server: the Postgres store and its one writer, the keyed reads of rivals' public pages (the fetch ladder), and the brand list below.
 *
 * P0 has one agent, `competitor-collect`: this brand's side of the page census, read from the brand's own data on its VM (the store's own landing pages,
 * which nobody outside can list). It never fetches a page. Its trigger is manual: nothing schedules it, and `CompetitorCollect.runNow` is its only start.
 *
 * P1 (MLY-874) adds the brand's two agents that work on the record, `competitor-analyze` (weekly) and `competitor-advise` (after each analyze run
 * that ended well). Neither has a host tool into the store: before each run the server builds the brand's view (competitor-watch/snapshot.ts), writes it to
 * the brand repo, copies the pictures it names into the run's inbox after the store's link check, and puts the view's index in the task. The wave-2 lanes
 * fill in what the analysis and the advice say; this is their start, their input and their typed answer.
 */
export const COMPETITOR_WATCH_EXTENSION = "@marley/competitor-watch";

export const COMPETITOR_COLLECT = "competitor-collect";

/**
 * The file a collect run leaves for the server: the brand's own landing pages, typed (`competitor-watch-own-pages/1`), in the brand repo. Each run gets a
 * new name the server picks (ownPagesRepoFile), hands the run its absolute path as `input.outputFile` and reads back from the same place, so the model
 * never guesses a path (a run that guessed `$HOME` wrote to the wrong folder, e2e run-2026-11-26-b step 24) and an earlier run's file is never read as
 * this one's. The server creates nothing there before the run: the run's own chat user creates the file. Gate G-T-competitor-own-pages-path.
 */
export const OWN_PAGES_DIR = "state/competitor-watch";

export const OWN_PAGES_PREFIX = "competitor-collect-own-pages-";

export const ownPagesRepoFile = (runToken: string): string => `${OWN_PAGES_DIR}/${OWN_PAGES_PREFIX}${runToken}.json`;

export const OWN_PAGES_SCHEMA = "competitor-watch-own-pages/1";

/** The most the server reads of the file: above the schema's 20,000 pages at their longest likely rows, so a valid census is never cut. */
export const OWN_PAGES_MAX_BYTES = 16 << 20;

/** How far back a collect run reads the brand's landing-page data. */
export const OWN_PAGES_DAYS = 28;

/**
 * `competitor-discover` (MLY-878): the owner's side of discovery. The server runs the discovery itself (competitor-watch/discover-job.ts) and
 * proposes the ranked rivals; this agent only speaks about them. In `present` mode it writes the one message that shows the owner the top of the
 * list and asks which are real; in `record` mode it reads the owner's replies and answers with typed decisions. It sends nothing and writes
 * nothing: its structured answer (competitor-watch/discover-apply.ts DISCOVER_ANSWER) goes back to the server, which sends the message and moves
 * the links. Its schedule fires the server's gate (competitor-watch/discover-gate.ts), which decides from stored times whether anything is due.
 */
export const COMPETITOR_DISCOVER = "competitor-discover";

export type CompetitorCollectRefusal = "off_for_brand" | "no_website";

const Day = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);

/** The own-pages file as the task spells it. */
export const OWN_PAGES = z.object({
  schema: z.literal(OWN_PAGES_SCHEMA),
  website: z.string().max(400),
  days: z.number().int().min(1).max(366),
  dataThrough: Day.nullable(),
  pages: z.array(z.object({ path: z.string().max(2000), sessions: z.number().int().min(0), orders: z.number().int().min(0), firstDay: Day, lastDay: Day })).max(20_000),
  gaps: z.array(z.string().max(400)).max(50),
});

export type OwnPages = z.infer<typeof OWN_PAGES>;

/** What the server read back from a collect run's file: `missing` when the run left nothing at the path it was given (LN03, never an empty census). */
export type OwnPagesRead =
  | { status: "ok"; file: OwnPages }
  /** The brand's last run left nothing at the path it was given. */
  | { status: "missing" }
  | { status: "invalid"; reason: "not_json" | "not_the_schema" }
  | { status: "unreadable" }
  /** This server started no run for the brand since it came up, so it does not know which file to read (never read as a run that wrote nothing). */
  | { status: "unknown_run" };

/** A collect run that did not start, with the typed reason (LN03): the brand is not on the list, or it has no website on file to take a census of. */
export class CompetitorCollectRefused extends Error {
  constructor(readonly brandId: string, readonly reason: CompetitorCollectRefusal) {
    super(`competitor collect: not started for brand ${brandId} (${reason})`);
    this.name = "CompetitorCollectRefused";
  }
}

export interface CompetitorCollectDeps {
  /** The brands the watch is on for: `COMPETITOR_WATCH_BRANDS` (config.ts `competitorWatchBrands`), default none. */
  brands: ReadonlySet<string>;
  /** The brand's own website on file (the directory): server policy, never model-supplied. */
  websiteOf(brandId: string): Promise<string | null>;
  /** Starts the routine on the engine (TriggerDispatcher.start) and returns the run's session id. */
  start(brandId: string, fire: ServerFire): Promise<string>;
  /** The absolute path of a file of the brand repo as the run sees it (ssh.paths(brand).repo); creates nothing. */
  repoPath(brandId: string, relative: string): string;
  /** Deletes the own-pages files but `keep` (BrandVm.removeRepoFiles), so the repo keeps at most the newest run's. */
  removeRepoFiles(brandId: string, relativeDir: string, prefix: string, suffix: string, keep: string): Promise<{ removed: number; failed: number; linked: boolean }>;
  /** Reads a file of the brand repo (BrandVm.readRepoFile): null when there is none. */
  readRepoFile(brandId: string, relative: string, maxBytes: number): Promise<string | null>;
  logger: Logger;
}

/** The server's start of a `competitor-collect` run: the brand list (gate G-F-competitor-watch) and the run's input. */
export class CompetitorCollect {
  /** Per brand, the file its last run was told to write (relative to the repo). After a restart nothing is known: the read is `unknown_run`. */
  private readonly lastOutput = new Map<string, string>();

  constructor(private readonly deps: CompetitorCollectDeps, private readonly runToken: () => string = () => randomUUID()) {}

  enabledFor(brandId: string): boolean {
    return this.deps.brands.has(brandId);
  }

  /** One run now for the brand, in the brand-level conversation. Throws `CompetitorCollectRefused` when it does not start; an engine refusal is thrown as it is. */
  async runNow(brandId: string, options: { testSlot?: string } = {}): Promise<string> {
    if (!this.enabledFor(brandId)) throw this.refused(brandId, "off_for_brand");
    const website = await this.deps.websiteOf(brandId);
    if (!website) throw this.refused(brandId, "no_website");
    // A new file name per run: what is read after this run is this run's file or nothing, never an earlier run's.
    const relative = ownPagesRepoFile(this.runToken());
    const outputFile = this.deps.repoPath(brandId, relative);
    const sessionId = await this.deps.start(brandId, { input: { website, days: String(OWN_PAGES_DAYS), outputFile }, ...(options.testSlot ? { testSlot: options.testSlot } : {}) });
    this.lastOutput.set(brandId, relative);
    // Only once this run has started do the earlier runs' files go (a run that did not start leaves the last census where it was), so the repo keeps at
    // most this run's. A deletion that fails is logged as a warning and the run goes on: an extra file is a cost, not a wrong read.
    await this.prune(brandId, relative);
    this.deps.logger.info("competitor_watch.collect_started", { brandId, runId: sessionId, test: options.testSlot !== undefined });
    return sessionId;
  }

  /**
   * The file the brand's last run left at the path the server gave it, typed. A file written anywhere else is never looked for: it reads `missing`.
   * Read it after the run's outcome: while the run is still going its file may not be there yet.
   */
  async readOwnPages(brandId: string): Promise<OwnPagesRead> {
    const relative = this.lastOutput.get(brandId);
    if (relative === undefined) {
      this.deps.logger.warn("competitor_watch.own_pages_read", { brandId, status: "unknown_run" });
      return { status: "unknown_run" };
    }
    let read: OwnPagesRead;
    try {
      read = ownPagesOf(await this.deps.readRepoFile(brandId, relative, OWN_PAGES_MAX_BYTES));
    } catch (error) {
      // A file the server may not read (a folder it cannot enter, a file the run's user kept to itself) or a VM that did not answer: typed, never empty.
      this.deps.logger.warn("competitor_watch.own_pages_read", { brandId, status: "unreadable", error: error instanceof Error ? error.message : String(error) });
      return { status: "unreadable" };
    }
    if (read.status === "ok") this.deps.logger.info("competitor_watch.own_pages_read", { brandId, pages: read.file.pages.length, gaps: read.file.gaps.length });
    else this.deps.logger.warn("competitor_watch.own_pages_read", { brandId, status: read.status, ...(read.status === "invalid" ? { reason: read.reason } : {}) });
    return read;
  }

  private async prune(brandId: string, relative: string): Promise<void> {
    try {
      const pruned = await this.deps.removeRepoFiles(brandId, OWN_PAGES_DIR, OWN_PAGES_PREFIX, ".json", relative.slice(OWN_PAGES_DIR.length + 1));
      if (pruned.failed > 0 || pruned.linked) this.deps.logger.warn("competitor_watch.own_pages_pruned", { brandId, ...pruned });
      else if (pruned.removed > 0) this.deps.logger.info("competitor_watch.own_pages_pruned", { brandId, ...pruned });
    } catch (error) {
      this.deps.logger.warn("competitor_watch.own_pages_pruned", { brandId, error: error instanceof Error ? error.message : String(error) });
    }
  }

  private refused(brandId: string, reason: CompetitorCollectRefusal): CompetitorCollectRefused {
    this.deps.logger.info("competitor_watch.collect_refused", { brandId, reason });
    return new CompetitorCollectRefused(brandId, reason);
  }
}

/** The text of the own-pages file, typed: none or empty is `missing`. */
export function ownPagesOf(text: string | null): OwnPagesRead {
  if (text === null || text.trim() === "") return { status: "missing" };
  let value: unknown;
  try { value = JSON.parse(text); } catch { return { status: "invalid", reason: "not_json" }; }
  const parsed = OWN_PAGES.safeParse(value);
  return parsed.success ? { status: "ok", file: parsed.data } : { status: "invalid", reason: "not_the_schema" };
}

export const COMPETITOR_ANALYZE = "competitor-analyze";

export const COMPETITOR_ADVISE = "competitor-advise";
