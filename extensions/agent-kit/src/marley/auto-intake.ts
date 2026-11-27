// Extract of zygstinct apps/agent-server/src/auto-intake.ts at 854edecba: only AUTO_INTAKE, AutoIntake:declare.
import pg from "pg";
import { answersTooLarge, mergeAnswers, sameAnswers, type BrandAnswers } from "@zygstinct/brand-intake";
import type { PgConnection } from "./directory.js";
import type { Logger } from "./logger.js";
import { failureFields } from "./operation-error.js";
import type { Store } from "./store.js";

/** The routine that runs the intake (the auto-intake agent of @marley/auto-intake). */
export const AUTO_INTAKE = "auto-intake";

/**
 * A run a server restart cut (and the engine could not resume) gives its try back and waits no hour, at most this many times per brand: a restart is not the
 * run's failure, and three releases in 21 minutes (2026-11-25, 19:04Z to 19:25Z) must not spend a brand's three tries. Past it an interrupted run counts
 * like any other, so a run that never survives is still bounded.
 */
export const AUTO_INTAKE_INTERRUPTIONS = 5;

/** How far back the registration sweep looks for any brand; older brands are swept only while they have no completed intake. */
export const REGISTERED_WINDOW_DAYS = 7;

/**
 * Brands with a website on file that were registered in the window, or that have no completed intake at all (Omer R7, 2026-11-25: "make sure we have
 * intake results for every brand who don't have them yet"), newest first. Read as zs_agent_ro (brands and brand_profiles are readable there). Each still
 * passes maybeStart's once-per-brand claim, so an older brand is run once, like a new one.
 * A deleted brand is never listed: delete-brand keeps its `brands` row but hands it to the tombstone owner (`zs-deleted-brand:<id>`, the provisioner's
 * deletedBrandGoogleSub) after removing its accounts, so a run for it can only fail (2026-11-25: Omer's deleted test brands terminal and mashbir spent all
 * three tries on daytona.credential_push_failed, their zs-brand account being gone).
 */
const NOT_DELETED = `NOT EXISTS (SELECT 1 FROM users u WHERE u.id = b.owner_user_id AND u.google_sub LIKE 'zs-deleted-brand:%')`;

export const REGISTERED_BRANDS_SQL = `SELECT b.id::text AS id FROM brands b
  WHERE b.website_url IS NOT NULL AND b.website_url <> ''
    AND ${NOT_DELETED}
    AND (b.created_at >= now() - make_interval(days => ${REGISTERED_WINDOW_DAYS})
      OR NOT EXISTS (SELECT 1 FROM brand_profiles p WHERE p.brand_id = b.id AND p.status = 'completed'))
  ORDER BY b.created_at DESC LIMIT 500`;

/** Which of the given brands ($1, uuid text[]) were deleted since: the sweep drops them from the runs it resumes from agent.db. */
export const DELETED_BRANDS_SQL = `SELECT b.id::text AS id FROM brands b WHERE b.id = ANY($1::uuid[]) AND NOT (${NOT_DELETED})`;

export type ProfileWriteResult =
  | { ok: true; version: number; changed: boolean; completed: boolean }
  | { ok: false; reason: string };

/** Writes the DETECTED answers into brand_profiles (PgProfileWriter); a fake in tests. */
export interface ProfileWriter {
  applyDetected(brandId: string, answers: BrandAnswers): Promise<ProfileWriteResult>;
}

export interface AutoIntakeDeps {
  store: Store;
  logger: Logger;
  now?: () => number;
  /** AUTO_INTAKE_BRANDS (config.ts): which brands run it. */
  enabled: (brandId: string) => boolean;
  /** The brand's website on file (directory), never the run's input. */
  websiteOf: (brandId: string) => Promise<string | null>;
  /** Brands registered recently with a website on file (REGISTERED_BRANDS_SQL), for `sweep`; null when the database cannot be read. */
  registeredBrands?: () => Promise<string[] | null>;
  /** Of the given brands, those deleted since (DELETED_BRANDS_SQL); null when the database cannot be read, and then nothing is dropped. */
  deletedBrands: (brandIds: string[]) => Promise<string[] | null>;
  /** Starts the routine on the engine (service.ts; fire-and-forget, the outcome comes back through runFinished). */
  start: (brandId: string, website: string) => Promise<unknown>;
  profiles: ProfileWriter;
}

export interface ResearchProduct {
  name: string;
  url?: string;
  reason: string;
}

const isObj = (value: unknown): value is Record<string, unknown> => Boolean(value) && typeof value === "object" && !Array.isArray(value);

const text = (value: unknown, max: number): string | null => (typeof value === "string" && value.trim() && value.trim().length <= max ? value.trim() : null);

export declare class AutoIntake {
  private readonly now;
  private readonly deps;
  constructor(deps: AutoIntakeDeps);
  /**
   * After a start, once the routine engine has carried on the runs the restart cut (service.ts settleInterruptedRuns): a claim whose run is neither working
   * nor being resumed (`inFlight`: the brands the engine still holds an intake run for) belongs to a run that is gone, so it is released as an
   * interrupted one for the sweep to start again. The engine tells every cut run it knows through `runFinished`; this covers the run it never knew (a
   * process killed between the claim and the run's start). Before the engine resumed cut runs this ran in the constructor for every unreported claim
   * (#2324), which would now start a second run beside a resumed one.
   */
releaseOrphans(inFlight: ReadonlySet<string>): string[];
  /**
   * The registration moment (Omer R2, 2026-11-25: "we do this at the background once he registers"): every minute, each brand registered in the
   * last REGISTERED_WINDOW_DAYS with a website on file gets its once-per-brand claim (maybeStart), so the run starts within a minute of signup,
   * before the owner writes or syncs anything. It is the only start: a chat turn never starts a run (review of #2244, finding 1).
   */
sweep(): Promise<void>;
  /**
   * One brand of the sweep. Claims the run in agent.db first, so two sweeps never fire two runs; a brand with no website on file gives its claim
   * back and is tried again by a later sweep.
   */
maybeStart(brandId: string): void;
  /**
   * The run ended. It counts as done once its report was recorded after the claim: the report and the living sheet entries come last, so a run cut
   * off after its detected answers (a release restart, 2026-11-25) left the brand with a profile and no context. Otherwise the claim is released for a
   * later moment (a resumed run finds the completed profile unchanged and the research already started), and the run that spends the last try is
   * logged at ERROR, so a cap never stops in silence.
   * `interrupted`: a server restart cut the run and the engine could not resume it (RoutineRunOutcome.interrupted). That is not the run's failure: the
   * try is given back and the next sweep starts it again with no hour's wait, up to AUTO_INTAKE_INTERRUPTIONS times per brand.
   */
runFinished(brandId: string, ended: "idle" | "failed", interrupted?: any): void;
  /**
   * `marley.intake.detected`. The scraped site must be the brand's website on file. Every answer is checked on its own against the intake's strict
   * schema with source DETECTED; keys the website cannot fill and answers that fail the schema are dropped and named in the result, so one bad field
   * never loses the rest.
   */
recordDetected(brandId: string, input: Record<string, unknown>): Promise<
    | { ok: true; written: string[]; dropped: string[]; version: number; changed: boolean; completed: boolean }
    | { ok: false; reason: string }
  >;
  /** `marley.intake.report`: the research report of the run, after its detected answers. Replaces the brand's earlier report. */
recordReport(brandId: string, input: Record<string, unknown>): { ok: true; bytes: number } | { ok: false; reason: string };
  /** When the brand's research was filed (`marley.intake.report`), or null: the intake reveal tells the owner what it found once it is (onboarding-intake.ts). */
reportedAt(brandId: string): number | null;
  /** The brand's newest report and research product, for the operator and later readers. Null when none. */
report(brandId: string): { researchProduct: ResearchProduct | null; report: Record<string, unknown> | null; reportedAt: string | null } | null;
  private researchProductOf;
}

const SELECT_SQL = "SELECT version, status, source, answers FROM brand_profiles WHERE brand_id = $1::uuid FOR UPDATE";

const INSERT_SQL = `INSERT INTO brand_profiles (brand_id, version, status, source, answers, progress, completed_at, updated_at)
  SELECT b.id, 1, $2, 'auto', $3::jsonb, '{}'::jsonb, CASE WHEN $2 = 'completed' THEN now() END, now() FROM brands b WHERE b.id = $1::uuid
  ON CONFLICT (brand_id) DO NOTHING RETURNING version`;

const UPDATE_SQL = `UPDATE brand_profiles SET version = version + 1, status = $3, source = $4, answers = $5::jsonb,
  completed_at = CASE WHEN $3 = 'completed' THEN coalesce(completed_at, now()) ELSE completed_at END, updated_at = now(), updated_by_user_id = NULL
  WHERE brand_id = $1::uuid AND version = $2 RETURNING version`;

const VERSION_SQL = `INSERT INTO brand_profile_versions (brand_id, version, status, source, answers, saved_by_user_id) VALUES ($1::uuid, $2, $3, $4, $5::jsonb, NULL)`;

const hasUserAnswer = (answers: Record<string, unknown>): boolean => Object.values(answers).some((field) => isObj(field) && field.source === "USER");

/**
 * The profile write, as the web app's save does it (apps/web/src/lib/brand-profile.ts): one transaction, the row locked, version + 1 and a row in
 * brand_profile_versions. Connects as the app user (PG_APP_USER), as the artifact store does. The profile is completed (source `auto`) only when it
 * is a draft or absent and holds no USER answer: an owner who typed anything, finished or skipped keeps their own status.
 */
export class PgProfileWriter implements ProfileWriter {
  private pool: pg.Pool | null = null;

  constructor(private readonly options: { connection: () => Promise<PgConnection>; logger: Logger }) {}

  async applyDetected(brandId: string, incoming: BrandAnswers): Promise<ProfileWriteResult> {
    const pool = await this.getPool();
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      const current = (await client.query<{ version: number; status: string; source: string; answers: Record<string, unknown> }>(SELECT_SQL, [brandId])).rows[0];
      if (!current) {
        const answers = mergeAnswers({}, incoming, { as: "DETECTED" });
        if (answersTooLarge(answers)) { await client.query("ROLLBACK"); return { ok: false, reason: `the answers are too large (${answersTooLarge(answers)})` }; }
        const inserted = await client.query<{ version: number }>(INSERT_SQL, [brandId, "completed", JSON.stringify(answers)]);
        if (!inserted.rows[0]) { await client.query("ROLLBACK"); return { ok: false, reason: "the brand does not exist or its profile was created at the same time; try again" }; }
        await client.query(VERSION_SQL, [brandId, 1, "completed", "auto", JSON.stringify(answers)]);
        await client.query("COMMIT");
        return { ok: true, version: 1, changed: true, completed: true };
      }
      // A completed profile (the owner's, a copied Zyg intake, or an earlier run's) is never changed by this run: DETECTED answers would replace
      // unconfirmed IMPORTED ones (packages/brand-intake merge keeps only USER answers). Review of #2244, finding 1.
      if (current.status === "completed") {
        await client.query("ROLLBACK");
        return { ok: true, version: current.version, changed: false, completed: true };
      }
      const merged = mergeAnswers(current.answers as BrandAnswers, incoming, { as: "DETECTED" });
      // The website no longer asks the owner for the intake (Omer R7, 2026-11-25), so a draft is completed by this run, owner answers kept; it is `auto`
      // only when no answer in it is the owner's own.
      const complete = current.status === "draft";
      const status = complete ? "completed" : current.status;
      const source = complete && !hasUserAnswer(merged as Record<string, unknown>) ? "auto" : current.source;
      if (status === current.status && sameAnswers(merged, current.answers as BrandAnswers)) {
        await client.query("ROLLBACK");
        return { ok: true, version: current.version, changed: false, completed: current.status === "completed" };
      }
      if (answersTooLarge(merged)) { await client.query("ROLLBACK"); return { ok: false, reason: `the answers are too large (${answersTooLarge(merged)})` }; }
      const updated = await client.query<{ version: number }>(UPDATE_SQL, [brandId, current.version, status, source, JSON.stringify(merged)]);
      const version = updated.rows[0]?.version;
      if (!version) { await client.query("ROLLBACK"); return { ok: false, reason: "the profile changed while it was written; try again" }; }
      await client.query(VERSION_SQL, [brandId, version, status, source, JSON.stringify(merged)]);
      await client.query("COMMIT");
      return { ok: true, version, changed: true, completed: status === "completed" };
    } catch (error) {
      await client.query("ROLLBACK").catch(() => undefined);
      this.options.logger.warn("auto_intake.profile_write_failed", { brandId, ...failureFields(error) });
      return { ok: false, reason: "the profile could not be written right now" };
    } finally {
      client.release();
    }
  }

  async close(): Promise<void> {
    await this.pool?.end();
    this.pool = null;
  }

  private async getPool(): Promise<pg.Pool> {
    if (this.pool) return this.pool;
    const c = await this.options.connection();
    if (!c.host || !c.password) throw new Error("the profile database is not configured");
    this.pool = new pg.Pool({
      host: c.host, port: c.port, database: c.database, user: c.user, password: c.password, max: 2, idleTimeoutMillis: 30_000,
      connectionTimeoutMillis: 5_000, statement_timeout: 10_000, query_timeout: 12_000,
    });
    this.pool.on("error", (error) => this.options.logger.warn("auto_intake.pool_error", { ...failureFields(error) }));
    return this.pool;
  }
}
