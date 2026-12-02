// The databot capabilities without their outside world: createDatabot takes its HTTP and gcloud (the host build) or an
// EngineDeps (the zyg-agents build). index.ts wires the real ones, engine.ts the engine's; nothing here opens a socket.
import fs from "node:fs";

import {
  BotState,
  NotGrantedError,
  StateConflictError,
  fileFindings,
  portStore,
  readIncidents,
  viewOf,
  LOG_CAP_BYTES,
  MAX_BYTES,
  MAX_ROWS,
  brandFreshnessOkShare,
  brandPipelineCoverage,
  closeIncident,
  dagSuccessRate,
  dbtTestedShare,
  diagnosisCoverage,
  expireStale,
  fingerprintOf,
  gateDryRun,
  incidentsIn,
  openIncident,
  parseWindow,
  rowsOf,
  sqlRefusal,
  timeToDetectP50,
  wrapUntrusted,
  type Emit,
  type FindingsSink,
  type GatePolicy,
  type KpiMeasurement,
  type RunLite,
  type Signal,
  type StatePort,
  type StateStore,
} from "./lib.js";
import { buildTested, builtBrands, liveDatasets, mappedInstances, readPipelineRun, type AirflowGet, type PipelineRun } from "./pipeline.js";
import { isRawDataset, watchConfig, type WatchConfig } from "./watch.js";

type Row = Record<string, any>;
type JsonSchema = Record<string, unknown>;

const VERSION = "0.1.0";
const PROTOCOL_VERSION = "1.0.0";
const TOKEN_TTL_MS = 10 * 60_000;
const DAG_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,249}$/;
const enc = encodeURIComponent;
/** Pipeline runs one KPI or one snapshot reads (newest first): bounded, as every Airflow read is. */
const SNAPSHOT_RUNS = 8;
const KPI_RUNS = 48;
const MAX_LOGS_PER_SNAPSHOT = 5;
const LOG_TAIL_CHARS = 1500;

/** The log endpoint answers text/plain; a reader that ignores the Accept header answers the JSON `{content}` form. */
const logText = (body: string): string => {
  if (!body.startsWith("{")) return body;
  try {
    const parsed = JSON.parse(body) as { content?: unknown };
    return typeof parsed.content === "string" ? parsed.content : body;
  } catch {
    return body;
  }
};

export interface HttpRequest {
  host: string;
  path: string;
  method: "GET" | "POST";
  headers: Record<string, string>;
  body?: string;
  timeoutMs?: number;
}
export interface HttpResponse {
  status: number;
  body: string;
}

export interface Deps {
  http(request: HttpRequest): Promise<HttpResponse>;
  /** Runs gcloud with the given arguments and environment; returns stdout. */
  gcloud(args: string[], env: Record<string, string>): Promise<string>;
  now(): Date;
}

/**
 * What the zyg-agents engine gives databot instead of a Google login, a Composer host and local folders. With these,
 * databot opens no socket, runs no `gcloud`, holds no token and writes no file: every outside read and every write goes
 * through them, and the engine's own guards (read-only BigQuery, GET-only Airflow) apply on its side.
 */
export interface EngineDeps {
  /**
   * One guarded BigQuery read: rows are column-keyed objects. `dryRun: true` answers what the dry run found (`bytes`,
   * `referencedTables`, `statementType`) and no rows; the engine must return `statementType`, or databot refuses the query.
   */
  bigquery(sql: string, options: { dryRun: boolean }): Promise<{ rows: Row[]; bytes: number; referencedTables?: { projectId?: string; datasetId?: string; tableId?: string }[]; statementType?: string }>;
  /** One read of Composer's Airflow REST API (GET only; databot sends nothing else). A 403, or a thrown `NotGrantedError`, means the engine's login has no Airflow grant. */
  airflow(method: "GET", path: string, body?: unknown, options?: { accept?: string }): Promise<HttpResponse>;
  /** The bot's state (the incident book and the watcher's marks), write-through, generation-conditional. */
  state: StatePort;
  /** The findings (one line per closed incident) the coverage KPI reads. */
  findings: Pick<FindingsSink, "append" | "read">;
  /** Hands an event (`bot.databot.incident`) to the engine, which starts the units that listen for it. */
  emit: Emit;
  now?(): Date;
}

const isNotGranted = (error: unknown): boolean => error instanceof NotGrantedError || (error as { code?: unknown } | undefined)?.code === "not-granted";

/** The bot's configuration: the Coder host's folders and login, plus any part of the {@link WatchConfig} (zygstinct's defaults fill the rest). */
export interface Config extends Partial<WatchConfig> {
  bot: string;
  stateDir: string;
  outDir: string;
  workspaceRoot?: string;
  cloudsdkConfig: string;
  fixtures?: { snapshot?: string };
}

export interface Context {
  configuration?: Row;
  execute?: (request: Row, invocation?: unknown) => Promise<{ status: string; error?: { code?: string; message?: string }; result?: { output?: any } }>;
}

// ---- schemas ------------------------------------------------------------------------------------------------

const str = (maxLength = 256): JsonSchema => ({ type: "string", maxLength });
const obj = (properties: Record<string, JsonSchema>, required: string[] = []): JsonSchema => ({
  type: "object",
  additionalProperties: false,
  properties,
  ...(required.length ? { required } : {}),
});
const OPEN: JsonSchema = { type: "object", additionalProperties: true };
const UNTRUSTED: JsonSchema = obj({ source: { type: "string" }, preamble: { type: "string" }, text: { type: "string" } }, ["source", "preamble", "text"]);
const out = (properties: Record<string, JsonSchema>): JsonSchema => obj({ ok: { type: "boolean" }, error: { type: "string" }, refused: { type: "string" }, ...properties }, ["ok"]);
const KPI_INPUT: JsonSchema = { type: "object", additionalProperties: true, properties: { bot: str(), kpi: str(), window: str(16), asOf: str(40) } };
const KPI_OUTPUT: JsonSchema = obj(
  { value: { type: ["number", "null"] }, sampleSize: { type: "number" }, asOf: { type: "string" }, detail: OPEN, error: { type: "string" } },
  ["value", "sampleSize", "asOf"],
);

interface Capability {
  name: string;
  title: string;
  description: string;
  input: JsonSchema;
  output: JsonSchema;
  handler(input: Row, invocation?: unknown): Promise<Row>;
}

const describeFailure = (error: unknown, secrets: string[]): string => {
  let text = error instanceof Error ? error.message : String(error);
  for (const secret of secrets) if (secret) text = text.split(secret).join("[token]");
  return text.slice(0, 600);
};

/**
 * Capabilities that write the bot's state, emit events or start investigations. They are `medium`; every other one only
 * reads and is `low`, which the Slack front reads as "a chat session may call it".
 */
export const STATE_WRITERS: ReadonlySet<string> = new Set(["databot.incidents.open", "databot.incidents.close", "databot.incidents.sweep"]);

/**
 * `engine` given: the zyg-agents build. Everything outside goes through it, `deps.http` and `deps.gcloud` are never
 * called, and no `stateDir`/`outDir` configuration is needed. Absent: the Coder host's build, unchanged.
 */
export function createDatabot(context: Context, deps: Deps, engine?: EngineDeps) {
  const config = (context.configuration ?? {}) as Partial<Config>;
  if (!engine && (!config.stateDir || !config.outDir)) throw new Error("@zyg/databot needs stateDir and outDir in its configuration.");
  const bot = config.bot ?? "databot";
  const watch = watchConfig(config);
  const policy: GatePolicy = { project: watch.project, region: watch.region, datasets: watch.datasets };
  const now = engine?.now ? () => engine.now!() : () => deps.now();
  const state: StateStore = engine ? portStore(engine.state) : new BotState(config.stateDir!);
  const findings: FindingsSink = engine ? engine.findings : fileFindings(config.outDir!);
  const secrets: string[] = [];

  // ---- auth and REST ----
  let token: { value: string; at: number } | undefined;
  const accessToken = async (): Promise<string> => {
    const at = deps.now().getTime();
    if (token && at - token.at < TOKEN_TTL_MS) return token.value;
    if (!config.cloudsdkConfig) throw new Error("no cloudsdkConfig configured");
    const value = (await deps.gcloud(["auth", "print-access-token"], { CLOUDSDK_CONFIG: config.cloudsdkConfig })).trim();
    if (!value) throw new Error("gcloud returned no access token");
    secrets.push(value);
    token = { value, at };
    return value;
  };
  let airflowHost: string | undefined;
  const airflowHostName = async (): Promise<string> => {
    if (airflowHost) return airflowHost;
    const uri = (
      await deps.gcloud(
        ["composer", "environments", "describe", watch.composer.environment, "--location", watch.composer.location, "--project", watch.project, "--format=value(config.airflowUri)"],
        { CLOUDSDK_CONFIG: config.cloudsdkConfig ?? "" },
      )
    ).trim();
    airflowHost = new URL(uri).host;
    return airflowHost;
  };
  const request = async (host: string, method: "GET" | "POST", path: string, body?: unknown, accept = "application/json"): Promise<HttpResponse> => {
    if (engine) throw new Error("databot (engine build) makes no direct request");
    const bearer = await accessToken();
    const response = await deps.http({
      host,
      path,
      method,
      headers: { authorization: `Bearer ${bearer}`, accept, ...(body !== undefined ? { "content-type": "application/json" } : {}) },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
    if (response.status < 200 || response.status >= 300) throw new Error(`${method} ${host}${path.split("?")[0]} answered ${response.status}: ${response.body.slice(0, 300)}`);
    return response;
  };
  /** One Airflow read (GET only): Composer through the login on the Coder host, the engine's reader on zyg-agents. */
  const airflowResponse = async (path: string, accept?: string): Promise<HttpResponse> => {
    if (!engine) return request(await airflowHostName(), "GET", path, undefined, accept);
    const response = await engine.airflow("GET", path, undefined, accept ? { accept } : undefined);
    if (response.status === 403) throw new NotGrantedError(`GET ${path.split("?")[0]} answered 403: the engine's login has no Airflow grant`);
    if (response.status < 200 || response.status >= 300) throw new Error(`GET ${path.split("?")[0]} answered ${response.status}: ${response.body.slice(0, 300)}`);
    return response;
  };
  const airflow = async (path: string): Promise<Row> => JSON.parse((await airflowResponse(path)).body) as Row;
  const get: AirflowGet = (path, accept) => airflowResponse(path, accept);

  /** Pages a GET list endpoint to its total_entries. */
  const pageGet = async (path: string, key: string): Promise<Row[]> => {
    const rows: Row[] = [];
    const joiner = path.includes("?") ? "&" : "?";
    for (let offset = 0; offset < 100_000; offset += 100) {
      const page = await airflow(`${path}${joiner}limit=100&offset=${offset}`);
      const items = (page[key] ?? []) as Row[];
      rows.push(...items);
      if (rows.length >= Number(page.total_entries ?? 0) || items.length < 100) break;
    }
    return rows;
  };
  const toRun = (run: Row): RunLite => ({ dagId: String(run.dag_id), runId: String(run.dag_run_id), state: String(run.state), ...(run.end_date ? { endDate: String(run.end_date) } : {}) });

  /** The gate, then the real job. Every BigQuery call of this extension goes through here. */
  const engineBigQuery = async (sql: string): Promise<{ ok: true; rows: Row[]; bytes: number } | { ok: false; refused: string }> => {
    try {
      const dry = await engine!.bigquery(sql, { dryRun: true });
      if (!dry.statementType) return { ok: false, refused: "BigQuery was not read: the dry run gave no statement type, so the read-only check cannot run." };
      // The same gate as the host build, on the engine's dry run: the engine's own guard answers SELECT-only, databot keeps the table allow-list.
      const verdict = gateDryRun({ statistics: { query: { statementType: dry.statementType, referencedTables: dry.referencedTables, totalBytesProcessed: String(dry.bytes) } } }, policy);
      if (!verdict.ok) return verdict;
      const real = await engine!.bigquery(sql, { dryRun: false });
      return { ok: true, rows: real.rows.slice(0, MAX_ROWS), bytes: verdict.bytes };
    } catch (error) {
      return { ok: false, refused: `BigQuery was not read: ${describeFailure(error, secrets)}` };
    }
  };
  const bqQuery = async (sql: string): Promise<{ ok: true; rows: Row[]; bytes: number } | { ok: false; refused: string }> => {
    const early = sqlRefusal(sql);
    if (early) return { ok: false, refused: early };
    if (engine) return engineBigQuery(sql);
    const dry = JSON.parse(
      (await request("bigquery.googleapis.com", "POST", `/bigquery/v2/projects/${watch.project}/jobs`, { configuration: { dryRun: true, query: { query: sql, useLegacySql: false } } })).body,
    );
    const verdict = gateDryRun(dry, policy);
    if (!verdict.ok) return verdict;
    const real = JSON.parse(
      (
        await request("bigquery.googleapis.com", "POST", `/bigquery/v2/projects/${watch.project}/queries`, {
          query: sql,
          useLegacySql: false,
          maximumBytesBilled: String(MAX_BYTES),
          maxResults: MAX_ROWS,
          timeoutMs: 60_000,
        })
      ).body,
    );
    if (real.jobComplete === false) return { ok: false, refused: "the query did not finish within 60 seconds" };
    return { ok: true, rows: rowsOf(real), bytes: verdict.bytes };
  };

  const emit: Emit = async (event, payload) => {
    if (engine) return engine.emit(event, payload);
    if (!context.execute) throw new Error("this host does not let extensions call capabilities");
    const response = await context.execute({ protocolVersion: PROTOCOL_VERSION, targetType: "operation", target: "marshal.events.emit", input: { event, payload } });
    if (response.status !== "success" || response.result?.output?.success === false) {
      throw new Error(response.error?.message ?? response.result?.output?.error ?? response.status);
    }
  };

  const hoursOf = (input: Row, fallback: number): number => {
    const hours = Number(input.hours ?? fallback);
    return Number.isFinite(hours) ? Math.min(Math.max(Math.trunc(hours), 1), 168) : fallback;
  };

  const touchFirstSeen = async () => {
    if (await state.get("meta/first-seen")) return;
    try {
      await state.put("meta/first-seen", now().toISOString());
    } catch (error) {
      // Another unit stamped it first: the clock is running either way.
      if (!(error instanceof StateConflictError)) throw error;
    }
  };

  // ---- the capabilities ----

  // ---- reads over the watched pipelines (GET only) ----

  const listDags = async (): Promise<Map<string, boolean>> => new Map((await pageGet("/api/v1/dags?only_active=true", "dags")).map((dag) => [String(dag.dag_id), dag.is_paused === true]));
  const dagRuns = (dagId: string, query: string) => pageGet(`/api/v1/dags/${enc(dagId)}/dagRuns?${query}`, "dag_runs");
  /** The recent runs of the brand pipeline, read through to their builds and receipts, newest first. */
  const pipelineRuns = async (query: string, limit: number): Promise<PipelineRun[]> => {
    const page = await airflow(`/api/v1/dags/${enc(watch.pipeline.dagId)}/dagRuns?${query}&limit=${limit}&order_by=-start_date`);
    const runs: PipelineRun[] = [];
    for (const run of (page.dag_runs ?? []) as Row[]) runs.push(await readPipelineRun(get, watch.pipeline, run));
    return runs;
  };
  /** Each dataset's last storage change, from the region's TABLE_STORAGE view, through the gate. Names are checked by the caller. */
  const storageTimes = async (datasets: string[]): Promise<{ ok: true; times: Map<string, string> } | { ok: false; refused: string }> => {
    if (!datasets.length) return { ok: true, times: new Map() };
    const result = await bqQuery(
      `SELECT table_schema, UNIX_SECONDS(MAX(storage_last_modified_time)) AS last_modified_epoch FROM \`${watch.project}\`.\`region-${watch.region}\`.INFORMATION_SCHEMA.TABLE_STORAGE WHERE table_schema IN (${datasets.map((name) => `'${name}'`).join(", ")}) GROUP BY table_schema`,
    );
    if (!result.ok) return result;
    return { ok: true, times: new Map(result.rows.filter((row) => row.last_modified_epoch !== null && row.last_modified_epoch !== undefined).map((row) => [String(row.table_schema), new Date(Number(row.last_modified_epoch) * 1000).toISOString()])) };
  };
  const rawDatasetsOf = (live: Map<string, string>): string[] => [...new Set(live.values())].filter((name) => isRawDataset(watch, name));
  const summaryOf = (run: PipelineRun) => ({
    runId: run.runId,
    state: run.state,
    ...(run.endDate ? { endDate: run.endDate } : {}),
    dispatched: run.dispatched.length,
    checked: run.checked.length,
    ...(run.checkFailed.length ? { checkFailed: run.checkFailed } : {}),
    builds: run.builds.map((build) => ({
      lane: build.lane,
      state: build.state,
      ...(build.brandId ? { brandId: build.brandId } : {}),
      ...(build.brandIds ? { brandIds: build.brandIds } : {}),
      ...(build.receipt ? { tested: build.receipt.tested, testedModels: build.receipt.testedModels.length, informational: build.receipt.informational.length, skipped: build.receipt.skipped.length } : {}),
    })),
  });

  const snapshot = async (input: Row): Promise<Row> => {
    const hours = hoursOf(input, 24);
    let signals: Signal[];
    let airflowRefused: string | undefined;
    let pipelineNow: Row | undefined;
    let watching: Row | undefined;
    if (config.fixtures?.snapshot) {
      signals = (JSON.parse(fs.readFileSync(config.fixtures.snapshot, "utf8")).signals ?? []) as Signal[];
    } else {
      const sinceDate = new Date(now().getTime() - hours * 3_600_000);
      const since = sinceDate.toISOString();
      signals = [];
      let live = new Map<string, string>();
      try {
        const dags = await listDags();
        const active = watch.dags.filter((id) => dags.get(id) === false);
        watching = { dags: active.length, paused: watch.dags.filter((id) => dags.get(id) === true), missing: watch.dags.filter((id) => !dags.has(id)) };
        for (const dagId of active) {
          for (const run of await dagRuns(dagId, `state=failed&end_date_gte=${enc(since)}&order_by=-end_date`)) {
            signals.push({ id: `${dagId}/${run.dag_run_id}`, kind: "dag_run", dagId, runId: run.dag_run_id, endDate: run.end_date });
          }
        }
        // Failed tasks and retries of every watched DAG at once; a mapped task carries its map_index.
        const tasks = await pageGet(`/api/v1/dags/~/dagRuns/~/taskInstances?state=failed&state=up_for_retry&end_date_gte=${enc(since)}`, "task_instances").catch((error) => {
          if (isNotGranted(error)) throw error;
          return [] as Row[];
        });
        const runInfo = new Map<string, PipelineRun | undefined>();
        const infoOf = async (runId: string) => {
          if (!runInfo.has(runId)) {
            runInfo.set(runId, runInfo.size < 5 ? await readPipelineRun(get, watch.pipeline, await airflow(`/api/v1/dags/${enc(watch.pipeline.dagId)}/dagRuns/${enc(runId)}`)).catch(() => undefined) : undefined);
          }
          return runInfo.get(runId);
        };
        let logs = 0;
        for (const task of tasks) {
          const dagId = String(task.dag_id);
          if (!active.includes(dagId)) continue;
          const mapIndex = Number(task.map_index ?? -1);
          const signal: Signal = {
            id: `${dagId}/${task.dag_run_id}/${task.task_id}${mapIndex >= 0 ? `/${mapIndex}` : ""}`,
            kind: task.state === "up_for_retry" ? "retry" : "task_failed",
            dagId,
            runId: task.dag_run_id,
            taskId: task.task_id,
            ...(mapIndex >= 0 ? { mapIndex } : {}),
            tryNumber: task.try_number,
          };
          const dbtTask = (dagId === watch.pipeline.dagId && (task.task_id === watch.pipeline.brandBuildTask || task.task_id === watch.pipeline.sharedBuildTask)) || (dagId === watch.pipeline.testsDagId && task.task_id === watch.pipeline.testsTask);
          if (dagId === watch.pipeline.dagId && dbtTask) {
            const info = await infoOf(String(task.dag_run_id));
            const build = info?.builds.find((entry) => (mapIndex >= 0 ? entry.lane === "alone" && entry.mapIndex === mapIndex : entry.lane === "shared"));
            if (build?.brandId) signal.brandId = build.brandId;
            if (build?.brandIds) signal.brandIds = build.brandIds;
            signal.kind = "brand_build";
            signal.state = task.state;
          }
          if (dbtTask && task.state === "failed" && logs < MAX_LOGS_PER_SNAPSHOT) {
            logs += 1;
            // The failing nodes are named in the log's last lines (dbt_failure_summary); the model reads them, nothing parses them here.
            const text = await get(`/api/v1/dags/${enc(dagId)}/dagRuns/${enc(String(task.dag_run_id))}/taskInstances/${enc(String(task.task_id))}/logs/${Math.max(1, Number(task.try_number) || 1)}${mapIndex >= 0 ? `?map_index=${mapIndex}` : ""}`, "text/plain").then(
              (response) => logText(response.body),
              (error) => {
                if (isNotGranted(error)) throw error;
                return undefined;
              },
            );
            if (text) signal.logTail = text.slice(-LOG_TAIL_CHARS);
          }
          signals.push(signal);
        }
        const importErrors = await pageGet("/api/v1/importErrors", "import_errors").catch(() => [] as Row[]);
        for (const error of importErrors) signals.push({ id: `import_error/${error.import_error_id}`, kind: "import_error", file: error.filename, stackTrace: String(error.stack_trace ?? "").slice(0, 600) });
        // The latest brand pipeline runs: a build that passed but whose receipt says untested is red too; the live dataset of each brand is the newest check's.
        const recent = active.includes(watch.pipeline.dagId) ? await pipelineRuns("", SNAPSHOT_RUNS) : [];
        live = liveDatasets(recent);
        if (recent[0]) {
          for (const build of recent[0].builds) {
            if (build.state === "success" && build.receipt && !build.receipt.tested) {
              signals.push({ id: `${watch.pipeline.dagId}/${recent[0].runId}/untested/${build.brandId ?? "shared"}`, kind: "brand_build", dagId: watch.pipeline.dagId, runId: recent[0].runId, state: "success", tested: false, ...(build.brandId ? { brandId: build.brandId } : {}), ...(build.brandIds ? { brandIds: build.brandIds } : {}), informational: build.receipt.informational.slice(0, 10), skipped: build.receipt.skipped.slice(0, 10) });
            }
          }
          pipelineNow = summaryOf(recent[0]);
        }
        if (dags.get(watch.pipeline.testsDagId) === false) {
          const [last] = await dagRuns(watch.pipeline.testsDagId, "order_by=-start_date&limit=1");
          if (last) pipelineNow = { ...pipelineNow, dailyTests: { runId: last.dag_run_id, state: last.state, ...(last.end_date ? { endDate: last.end_date } : {}) } };
        }
      } catch (error) {
        // The login has no Airflow grant: say so, and still read what BigQuery gives.
        if (!isNotGranted(error)) throw error;
        airflowRefused = "not-granted";
      }
      // Freshness: each brand's live raw dataset (the one its newest check used, not every versioned copy) and the shared marts.
      const raw = rawDatasetsOf(live);
      const storage = await storageTimes([...raw, ...watch.families.marts]);
      if (storage.ok) {
        const limit = now().getTime() - watch.cadence.raw * 3_600_000;
        for (const [brandId, dataset] of live) {
          if (!isRawDataset(watch, dataset)) continue;
          const lastModified = storage.times.get(dataset);
          if (!lastModified || Date.parse(lastModified) < limit) signals.push({ id: `brand_stale/${brandId}`, kind: "brand_stale", brandId, dataset, ...(lastModified ? { lastModified } : { note: "no storage row" }), maxAgeHours: watch.cadence.raw });
        }
        const martLimit = now().getTime() - watch.cadence.marts * 3_600_000;
        for (const dataset of watch.families.marts) {
          const lastModified = storage.times.get(dataset);
          if (!lastModified || Date.parse(lastModified) < martLimit) signals.push({ id: `mart_stale/${dataset}`, kind: "mart_stale", dataset, ...(lastModified ? { lastModified } : { note: "no storage row" }), maxAgeHours: watch.cadence.marts });
        }
      } else signals.push({ id: "snapshot_note/freshness_unavailable", kind: "note", note: `freshness was not read: ${storage.refused}` });
    }
    const ids = signals.map((signal) => signal.id);
    const counts: Record<string, number> = {};
    for (const signal of signals) counts[signal.kind] = (counts[signal.kind] ?? 0) + 1;
    return {
      ok: true,
      hours,
      fingerprint: fingerprintOf(ids),
      redCount: ids.length,
      counts,
      ...(watching ? { watching } : {}),
      ...(airflowRefused ? { airflow: { refused: airflowRefused } } : {}),
      untrusted: wrapUntrusted("airflow+bigquery", JSON.stringify(signals)),
      ...(pipelineNow ? { pipeline: wrapUntrusted("airflow:" + watch.pipeline.dagId, JSON.stringify(pipelineNow)) } : {}),
    };
  };

  const capabilities: Capability[] = [
    {
      name: "databot.signals.snapshot",
      title: "Pipeline signals now",
      description:
        "Over the watched, unpaused DAGs: failed runs, failed and retrying tasks (a brand's build names its brand and carries the log tail with dbt's failure summary), import errors, builds that passed untested, brands whose live raw dataset and shared marts have not changed within their cadence. A fingerprint of the red signal ids. Text is wrapped as untrusted.",
      input: obj({ hours: { type: "number", minimum: 1, maximum: 168 } }),
      output: out({ hours: { type: "number" }, fingerprint: { type: "string" }, redCount: { type: "number" }, counts: OPEN, watching: OPEN, airflow: obj({ refused: { type: "string" } }), untrusted: UNTRUSTED, pipeline: UNTRUSTED }),
      handler: snapshot,
    },
    {
      name: "databot.airflow.dagRuns",
      title: "Recent runs of one DAG",
      description: "The latest runs of one Airflow DAG: run id, state, start and end. Wrapped as untrusted.",
      input: obj({ dagId: str(250), limit: { type: "number", minimum: 1, maximum: 50 } }, ["dagId"]),
      output: out({ untrusted: UNTRUSTED }),
      handler: async (input) => {
        const dagId = String(input.dagId ?? "");
        if (!DAG_ID.test(dagId)) return { ok: false, error: "dagId is not a DAG id" };
        const limit = Math.min(Math.max(Math.trunc(Number(input.limit ?? 20)) || 20, 1), 50);
        const page = await airflow(`/api/v1/dags/${enc(dagId)}/dagRuns?limit=${limit}&order_by=-start_date`);
        const runs = ((page.dag_runs ?? []) as Row[]).map((run) => ({ runId: run.dag_run_id, state: run.state, start: run.start_date, end: run.end_date, type: run.run_type }));
        return { ok: true, untrusted: wrapUntrusted(`airflow:${dagId}`, JSON.stringify(runs)) };
      },
    },
    {
      name: "databot.airflow.taskLog",
      title: "One task attempt's log",
      description: "The log of one task attempt, at most 64 KB, the end of it first-class (the tail is kept). Wrapped as untrusted.",
      input: obj({ dagId: str(250), runId: str(250), taskId: str(250), tryNumber: { type: "number", minimum: 1, maximum: 50 }, mapIndex: { type: "number", minimum: 0, maximum: 100000 } }, ["dagId", "runId", "taskId"]),
      output: out({ truncated: { type: "boolean" }, bytes: { type: "number" }, untrusted: UNTRUSTED }),
      handler: async (input) => {
        const dagId = String(input.dagId ?? "");
        const taskId = String(input.taskId ?? "");
        const runId = String(input.runId ?? "");
        if (!DAG_ID.test(dagId) || !DAG_ID.test(taskId) || !runId || runId.length > 250) return { ok: false, error: "dagId, runId or taskId is not valid" };
        const tryNumber = Math.min(Math.max(Math.trunc(Number(input.tryNumber ?? 1)) || 1, 1), 50);
        const mapIndex = input.mapIndex === undefined ? undefined : Math.trunc(Number(input.mapIndex));
        if (mapIndex !== undefined && !(mapIndex >= 0)) return { ok: false, error: "mapIndex is not valid" };
        const response = await airflowResponse(`/api/v1/dags/${enc(dagId)}/dagRuns/${enc(runId)}/taskInstances/${enc(taskId)}/logs/${tryNumber}${mapIndex === undefined ? "" : `?map_index=${mapIndex}`}`, "text/plain");
        const body = engine ? logText(response.body) : response.body;
        const buffer = Buffer.from(body, "utf8");
        const truncated = buffer.length > LOG_CAP_BYTES;
        const text = truncated ? buffer.subarray(buffer.length - LOG_CAP_BYTES).toString("utf8") : body;
        return { ok: true, truncated, bytes: buffer.length, untrusted: wrapUntrusted(`airflow-log:${dagId}/${taskId}`, text) };
      },
    },
    {
      name: "databot.airflow.taskInstances",
      title: "The task instances of one run",
      description: "The task instances of one DAG run (state, try, map index), or with taskId the mapped instances of that task. Wrapped as untrusted.",
      input: obj({ dagId: str(250), runId: str(250), taskId: str(250), state: { type: "string", enum: ["failed", "up_for_retry", "success", "running", "skipped", "upstream_failed"] } }, ["dagId", "runId"]),
      output: out({ untrusted: UNTRUSTED }),
      handler: async (input) => {
        const dagId = String(input.dagId ?? "");
        const runId = String(input.runId ?? "");
        const taskId = input.taskId === undefined ? undefined : String(input.taskId);
        if (!DAG_ID.test(dagId) || !runId || runId.length > 250 || (taskId !== undefined && !DAG_ID.test(taskId))) return { ok: false, error: "dagId, runId or taskId is not valid" };
        const base = `/api/v1/dags/${enc(dagId)}/dagRuns/${enc(runId)}/taskInstances`;
        const rows = taskId
          ? await mappedInstances(get, dagId, runId, taskId)
          : await pageGet(`${base}${input.state ? `?state=${enc(String(input.state))}` : ""}`, "task_instances");
        const tasks = rows.map((row) => ({ taskId: row.task_id, mapIndex: row.map_index, state: row.state, tryNumber: row.try_number, start: row.start_date, end: row.end_date }));
        return { ok: true, untrusted: wrapUntrusted(`airflow:${dagId}/${runId}`, JSON.stringify(tasks)) };
      },
    },
    {
      name: "databot.airflow.xcom",
      title: "One XCom value of a task",
      description: "The return value of one task instance (a dbt build's receipt: tested, tested_models, informational, skipped; the check's brands and datasets). Wrapped as untrusted.",
      input: obj({ dagId: str(250), runId: str(250), taskId: str(250), mapIndex: { type: "number", minimum: 0, maximum: 100000 }, key: str(250) }, ["dagId", "runId", "taskId"]),
      output: out({ untrusted: UNTRUSTED }),
      handler: async (input) => {
        const dagId = String(input.dagId ?? "");
        const runId = String(input.runId ?? "");
        const taskId = String(input.taskId ?? "");
        const key = String(input.key ?? "return_value");
        if (!DAG_ID.test(dagId) || !DAG_ID.test(taskId) || !DAG_ID.test(key) || !runId || runId.length > 250) return { ok: false, error: "dagId, runId, taskId or key is not valid" };
        const mapIndex = input.mapIndex === undefined ? undefined : Math.trunc(Number(input.mapIndex));
        if (mapIndex !== undefined && !(mapIndex >= 0)) return { ok: false, error: "mapIndex is not valid" };
        const response = await airflowResponse(`/api/v1/dags/${enc(dagId)}/dagRuns/${enc(runId)}/taskInstances/${enc(taskId)}/xcomEntries/${enc(key)}${mapIndex === undefined ? "" : `?map_index=${mapIndex}`}`);
        return { ok: true, untrusted: wrapUntrusted(`airflow-xcom:${dagId}/${taskId}`, response.body.slice(0, 20_000)) };
      },
    },
    {
      name: "databot.bq.query",
      title: "Read pipeline metadata in BigQuery",
      description: `A SELECT over the prod datasets of ${watch.project} (${watch.datasets.length} named datasets), or region-${watch.region}.INFORMATION_SCHEMA.TABLE_STORAGE (sizes and last-modified times). A dry run gates it first: SELECT only, allow-listed tables only, at most 2 GB. At most 200 rows, wrapped as untrusted.`,
      input: obj({ sql: str(20_000) }, ["sql"]),
      output: out({ bytesProcessed: { type: "number" }, rowCount: { type: "number" }, untrusted: UNTRUSTED }),
      handler: async (input) => {
        const result = await bqQuery(String(input.sql ?? ""));
        if (!result.ok) return { ok: false, refused: result.refused };
        return { ok: true, bytesProcessed: result.bytes, rowCount: result.rows.length, untrusted: wrapUntrusted("bigquery", JSON.stringify(result.rows)) };
      },
    },
    {
      name: "databot.incidents.open",
      title: "Open an incident",
      description:
        "Records an incident and starts an investigator for it by emitting bot.databot.incident. Refuses a known id. With 2 investigations already open it queues the incident. reemit:true re-sends the event of a pending incident.",
      input: obj({ incidentId: str(64), dagIds: { type: "array", maxItems: 10, items: str(250) }, runIds: { type: "array", maxItems: 20, items: str(250) }, tests: { type: "array", maxItems: 20, items: str(250) }, since: str(40), reemit: { type: "boolean" } }, ["incidentId"]),
      output: out({ incidentId: { type: "string" }, state: { type: "string" }, queued: { type: "boolean" }, pending: { type: "boolean" }, note: { type: "string" } }),
      handler: async (input) => ({ ...(await openIncident(state, input as never, emit, now)) }),
    },
    {
      name: "databot.incidents.close",
      title: "Close an incident with its diagnosis",
      description: "Writes the diagnosis (summary, rootCause, evidence, fix, confidence, runIds citing real run ids) to the incident, the findings file and the report, then starts the oldest queued incident.",
      input: obj(
        {
          incidentId: str(64),
          diagnosis: obj(
            { summary: str(2000), rootCause: str(4000), evidence: { type: "array", maxItems: 30, items: obj({ kind: str(40), ref: str(400) }, ["kind", "ref"]) }, fix: str(4000), confidence: str(40), runIds: { type: "array", minItems: 1, maxItems: 50, items: str(250) } },
            ["summary", "rootCause", "fix", "confidence", "runIds"],
          ),
        },
        ["incidentId", "diagnosis"],
      ),
      output: out({ incidentId: { type: "string" }, started: { type: "string" } }),
      handler: async (input) => ({ ...(await closeIncident(state, findings, String(input.incidentId ?? ""), input.diagnosis, emit, now)) }),
    },
    {
      name: "databot.incidents.sweep",
      title: "Free expired investigation slots",
      description:
        "The watcher's first call each run: marks open incidents past their one-hour lease as stale, starts queued incidents in the freed slots, and starts the accountable KPI's clock on the first run. Answers the ids that expired.",
      input: obj({}),
      output: out({ expired: { type: "array", items: { type: "string" } } }),
      handler: async () => {
        await touchFirstSeen();
        return { ok: true, expired: await expireStale(state, emit, now) };
      },
    },
    {
      name: "databot.incidents.list",
      title: "List incidents",
      description:
        "Incidents with their state (pending, open, queued, closed, stale), and for a closed one its diagnosis, wrapped as untrusted. A pending one has not had its event emitted yet; a stale one was open past its one-hour lease without a diagnosis. Only reads: the watcher's sweep frees stale slots.",
      input: obj({ state: { type: "string", enum: ["pending", "open", "queued", "closed", "stale"] } }),
      output: out({ incidents: { type: "array", items: OPEN } }),
      handler: async (input) => ({
        ok: true,
        incidents: viewOf(await readIncidents(state), now)
          .filter((incident) => !input.state || incident.state === input.state)
          .map((incident) => ({
            id: incident.id,
            state: incident.state,
            dagIds: incident.dagIds,
            runIds: incident.runIds,
            tests: incident.tests,
            createdAt: incident.createdAt,
            ...(incident.closedAt ? { closedAt: incident.closedAt } : {}),
            ...(incident.diagnosis
              ? { diagnosis: wrapUntrusted(`databot-diagnosis:${incident.id}`, JSON.stringify({ summary: incident.diagnosis.summary, rootCause: incident.diagnosis.rootCause, fix: incident.diagnosis.fix, confidence: incident.diagnosis.confidence, runIds: incident.diagnosis.runIds })) }
              : {}),
          })),
      }),
    },
  ];

  const kpi = (name: string, title: string, description: string, measure: (input: Row, asOf: string) => Promise<KpiMeasurement>): Capability => ({
    name,
    title,
    description,
    input: KPI_INPUT,
    output: KPI_OUTPUT,
    handler: async (input) => {
      const asOf = typeof input.asOf === "string" && !Number.isNaN(Date.parse(input.asOf)) ? input.asOf : now().toISOString();
      try {
        return { ...(await measure(input, asOf)) };
      } catch (error) {
        return { value: null, sampleSize: 0, asOf, error: describeFailure(error, secrets) };
      }
    },
  });

  /** The ended runs of the watched DAGs since `sinceMs` (one GET list per DAG, filtered to ended states). */
  const endedRuns = async (dagIds: readonly string[], sinceMs: number): Promise<RunLite[]> => {
    const runs: RunLite[] = [];
    for (const dagId of dagIds) for (const run of await dagRuns(dagId, `end_date_gte=${enc(new Date(sinceMs).toISOString())}&order_by=-end_date`)) runs.push(toRun(run));
    return runs.filter((run) => run.state === "success" || run.state === "failed");
  };
  const failedWatched = async (sinceMs: number): Promise<RunLite[]> => {
    const runs: RunLite[] = [];
    for (const dagId of watch.dags) for (const run of await dagRuns(dagId, `state=failed&end_date_gte=${enc(new Date(sinceMs).toISOString())}&order_by=-end_date`)) runs.push(toRun(run));
    return runs;
  };
  const pipelineRunsSince = (sinceMs: number) => pipelineRuns(`start_date_gte=${enc(new Date(sinceMs).toISOString())}`, KPI_RUNS);

  capabilities.push(
    kpi("databot.kpi.dagSuccessRate", "Watched DAGs green", "Share of unpaused watched DAGs whose latest ended run in the window is a success.", async (input, asOf) => {
      const since = Date.parse(asOf) - parseWindow(input.window, 24);
      const dags = [...(await listDags())].map(([dagId, paused]) => ({ dagId, paused }));
      return dagSuccessRate({ dags, watched: watch.dags, runs: await endedRuns(watch.dags, since), asOf });
    }),
    kpi("databot.kpi.dbtTestedShare", "dbt builds that tested", "Share of dbt builds in the window (the shared build and each brand's own) whose receipt says tested, with the last daily test run as one more.", async (input, asOf) => {
      const since = Date.parse(asOf) - parseWindow(input.window, 24);
      const builds = (await pipelineRunsSince(since)).flatMap((run) => run.builds).filter((build) => build.state === "success" || build.state === "failed");
      const daily = (await dagRuns(watch.pipeline.testsDagId, "order_by=-start_date&limit=1"))[0];
      let dailyState: string | undefined;
      if (daily) {
        const task = await airflow(`/api/v1/dags/${enc(watch.pipeline.testsDagId)}/dagRuns/${enc(String(daily.dag_run_id))}/taskInstances/${enc(watch.pipeline.testsTask)}`).catch((error) => {
          if (isNotGranted(error)) throw error;
          return undefined;
        });
        dailyState = task?.state ? String(task.state) : undefined;
      }
      return dbtTestedShare({ builds: builds.map((build) => ({ tested: buildTested(build) })), ...(dailyState ? { dailyTests: dailyState } : {}), asOf });
    }),
    kpi("databot.kpi.brandFreshnessOkShare", "Brands with fresh raw data", "Share of brands whose live raw dataset (the one the newest pipeline check used) changed within the raw cadence.", async (input, asOf) => {
      const live = liveDatasets(await pipelineRuns("", KPI_RUNS / 2));
      const brands = [...live].filter(([, dataset]) => isRawDataset(watch, dataset));
      const storage = await storageTimes([...new Set(brands.map(([, dataset]) => dataset))]);
      if (!storage.ok) return { value: null, sampleSize: 0, asOf, error: storage.refused };
      return brandFreshnessOkShare({ brands: brands.map(([brandId, dataset]) => ({ brandId, dataset, ...(storage.times.get(dataset) ? { lastModified: storage.times.get(dataset)! } : {}) })), now: asOf, maxAgeHours: watch.cadence.raw, asOf });
    }),
    kpi("databot.kpi.brandPipelineCoverage", "Dispatched brands that built", "Share of the brands the pipeline was dispatched for in the window that had a successful build.", async (input, asOf) => {
      const since = Date.parse(asOf) - parseWindow(input.window, 24);
      const runs = await pipelineRunsSince(since);
      return brandPipelineCoverage({ dispatched: runs.flatMap((run) => run.dispatched), built: runs.flatMap(builtBrands), asOf });
    }),
    kpi("databot.kpi.diagnosisCoverage", "Failed runs with a diagnosis", "Share of failed runs of the watched DAGs, per DAG and UTC day, that a finding cites within 2 hours of the run's end. The window starts at the later of its length ago and the watcher's first sweep.", async (input, asOf) => {
      const windowMs = parseWindow(input.window, 168);
      return diagnosisCoverage({
        failedRuns: await failedWatched(Date.parse(asOf) - windowMs),
        findings: await findings.read(),
        asOf,
        windowMs,
        firstSeen: await state.get<string>("meta/first-seen"),
      });
    }),
    kpi("databot.kpi.timeToDetectP50", "Median time to detect", "Median minutes from a failure's end to the incident that names it, over incidents created in the window.", async (input, asOf) =>
      timeToDetectP50({ incidents: await readIncidents(state), asOf, windowMs: parseWindow(input.window, 168) }),
    ),
  );

  const descriptors = capabilities.map((capability) => ({
    protocolVersion: PROTOCOL_VERSION,
    name: capability.name,
    version: VERSION,
    title: capability.title,
    description: capability.description,
    tags: ["databot", "airflow", "bigquery", "pipelines"],
    inputSchema: capability.input,
    outputSchema: capability.output,
    // A capability that changes the bot's state is `medium`: the Slack front gives `chat` sessions only `low` ones.
    permissions: [{ permission: capability.name, risk: STATE_WRITERS.has(capability.name) ? "medium" : "low" }],
  }));
  const byName = new Map(capabilities.map((capability) => [capability.name, capability]));
  const descriptorByName = new Map(descriptors.map((descriptor) => [descriptor.name, descriptor]));

  const provider = {
    id: "@zyg/databot",
    version: VERSION,
    list: () => descriptors,
    get: (name: string) => descriptorByName.get(name),
    async invoke(name: string, value: unknown) {
      const capability = byName.get(name);
      if (!capability) throw new Error(`Unknown capability "${name}".`);
      const input = (value && typeof value === "object" && !Array.isArray(value) ? value : {}) as Row;
      try {
        return { output: await capability.handler(input) };
      } catch (error) {
        return { output: { ok: false, error: describeFailure(error, secrets) } };
      }
    },
  };
  return { capabilityProviders: [provider], bot, descriptors, call: (name: string, input: Row) => {
      const capability = byName.get(name);
      if (!capability) throw new Error(`Unknown capability "${name}".`);
      return capability.handler(input);
    },
  };
}

export const CAPABILITY_NAMES = [
  "databot.signals.snapshot",
  "databot.airflow.dagRuns",
  "databot.airflow.taskLog",
  "databot.airflow.taskInstances",
  "databot.airflow.xcom",
  "databot.bq.query",
  "databot.incidents.open",
  "databot.incidents.close",
  "databot.incidents.sweep",
  "databot.incidents.list",
  "databot.kpi.dagSuccessRate",
  "databot.kpi.dbtTestedShare",
  "databot.kpi.brandFreshnessOkShare",
  "databot.kpi.brandPipelineCoverage",
  "databot.kpi.diagnosisCoverage",
  "databot.kpi.timeToDetectP50",
];

