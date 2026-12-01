// @zyg/databot: read-only capabilities over the Zyg data pipelines (Airflow on Composer, BigQuery pipeline metadata),
// plus the bot's own incident bookkeeping. Node built-ins only. The bot host gives it a configuration:
//   {bot, stateDir, outDir, workspaceRoot, cloudsdkConfig, fixtures?: {snapshot?}}
import { execFile } from "node:child_process";
import fs from "node:fs";
import https from "node:https";

import {
  BotState,
  BQ_PROJECT,
  DBT_RESULTS_TABLE,
  E2E_DAG,
  LOG_CAP_BYTES,
  MAX_BYTES,
  MAX_ROWS,
  PIPELINE_DATASET,
  PROD_SUFFIX,
  closeIncident,
  dbtTestPass,
  diagnosisCoverage,
  e2eSuccess,
  expireStale,
  incidentsView,
  fingerprintOf,
  gateDryRun,
  incidentsIn,
  openIncident,
  parseWindow,
  prodDagSuccess,
  readFindings,
  rowsOf,
  sqlRefusal,
  wrapUntrusted,
  type Emit,
  type KpiMeasurement,
  type RunLite,
  type Signal,
} from "./lib.js";

type Row = Record<string, any>;
type JsonSchema = Record<string, unknown>;

const VERSION = "0.1.0";
const PROTOCOL_VERSION = "1.0.0";
const AIRFLOW_ENVIRONMENT = "zyg-ecom-prod-airflow";
const AIRFLOW_LOCATION = "us-central1";
const TOKEN_TTL_MS = 10 * 60_000;
const DAG_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,249}$/;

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

export const realDeps: Deps = {
  http: (request) =>
    new Promise((resolve, reject) => {
      const req = https.request(
        { host: request.host, path: request.path, method: request.method, headers: request.headers, timeout: request.timeoutMs ?? 60_000 },
        (response) => {
          const chunks: Buffer[] = [];
          response.on("data", (chunk: Buffer) => chunks.push(chunk));
          response.on("end", () => resolve({ status: response.statusCode ?? 0, body: Buffer.concat(chunks).toString("utf8") }));
        },
      );
      req.on("timeout", () => req.destroy(new Error("request timed out")));
      req.on("error", reject);
      if (request.body !== undefined) req.write(request.body);
      req.end();
    }),
  gcloud: (args, env) =>
    new Promise((resolve, reject) => {
      execFile("gcloud", args, { env: { ...process.env, ...env }, timeout: 60_000, maxBuffer: 4 * 1024 * 1024 }, (error, stdout, stderr) => {
        if (error) reject(new Error(`gcloud ${args.slice(0, 2).join(" ")} failed: ${String(stderr || error.message).slice(0, 300)}`));
        else resolve(stdout);
      });
    }),
  now: () => new Date(),
};

export interface Config {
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

export function createDatabot(context: Context, deps: Deps = realDeps) {
  const config = (context.configuration ?? {}) as Partial<Config>;
  if (!config.stateDir || !config.outDir) throw new Error("@zyg/databot needs stateDir and outDir in its configuration.");
  const bot = config.bot ?? "databot";
  const state = new BotState(config.stateDir);
  const outDir = config.outDir;
  const secrets: string[] = [];

  // ---- auth and REST ----
  let token: { value: string; at: number } | undefined;
  const accessToken = async (): Promise<string> => {
    const now = deps.now().getTime();
    if (token && now - token.at < TOKEN_TTL_MS) return token.value;
    if (!config.cloudsdkConfig) throw new Error("no cloudsdkConfig configured");
    const value = (await deps.gcloud(["auth", "print-access-token"], { CLOUDSDK_CONFIG: config.cloudsdkConfig })).trim();
    if (!value) throw new Error("gcloud returned no access token");
    secrets.push(value);
    token = { value, at: now };
    return value;
  };
  let airflowHost: string | undefined;
  const airflowHostName = async (): Promise<string> => {
    if (airflowHost) return airflowHost;
    const uri = (
      await deps.gcloud(
        ["composer", "environments", "describe", AIRFLOW_ENVIRONMENT, "--location", AIRFLOW_LOCATION, "--project", BQ_PROJECT, "--format=value(config.airflowUri)"],
        { CLOUDSDK_CONFIG: config.cloudsdkConfig ?? "" },
      )
    ).trim();
    airflowHost = new URL(uri).host;
    return airflowHost;
  };
  const request = async (host: string, method: "GET" | "POST", path: string, body?: unknown, accept = "application/json"): Promise<HttpResponse> => {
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
  const airflow = async (method: "GET" | "POST", path: string, body?: unknown): Promise<Row> =>
    JSON.parse((await request(await airflowHostName(), method, path, body)).body) as Row;

  /** Pages a list endpoint to its total_entries. */
  const pageAll = async (path: string, body: Row, key: string): Promise<Row[]> => {
    const rows: Row[] = [];
    for (let offset = 0; offset < 100_000; offset += 100) {
      const page = await airflow("POST", path, { ...body, page_limit: 100, page_offset: offset });
      const items = (page[key] ?? []) as Row[];
      rows.push(...items);
      if (rows.length >= Number(page.total_entries ?? 0) || items.length < 100) break;
    }
    return rows;
  };
  const pageGet = async (path: string, key: string): Promise<Row[]> => {
    const rows: Row[] = [];
    const joiner = path.includes("?") ? "&" : "?";
    for (let offset = 0; offset < 100_000; offset += 100) {
      const page = await airflow("GET", `${path}${joiner}limit=100&offset=${offset}`);
      const items = (page[key] ?? []) as Row[];
      rows.push(...items);
      if (rows.length >= Number(page.total_entries ?? 0) || items.length < 100) break;
    }
    return rows;
  };
  const toRun = (run: Row): RunLite => ({ dagId: String(run.dag_id), runId: String(run.dag_run_id), state: String(run.state), ...(run.end_date ? { endDate: String(run.end_date) } : {}) });

  /** The gate, then the real job. Every BigQuery call of this extension goes through here. */
  const bqQuery = async (sql: string): Promise<{ ok: true; rows: Row[]; bytes: number } | { ok: false; refused: string }> => {
    const early = sqlRefusal(sql);
    if (early) return { ok: false, refused: early };
    const dry = JSON.parse(
      (await request("bigquery.googleapis.com", "POST", `/bigquery/v2/projects/${BQ_PROJECT}/jobs`, { configuration: { dryRun: true, query: { query: sql, useLegacySql: false } } })).body,
    );
    const verdict = gateDryRun(dry);
    if (!verdict.ok) return verdict;
    const real = JSON.parse(
      (
        await request("bigquery.googleapis.com", "POST", `/bigquery/v2/projects/${BQ_PROJECT}/queries`, {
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

  const touchFirstSeen = () => {
    if (!state.get("meta/first-seen")) state.put("meta/first-seen", deps.now().toISOString());
  };

  // ---- the capabilities ----

  const snapshot = async (input: Row): Promise<Row> => {
    const hours = hoursOf(input, 24);
    let signals: Signal[];
    if (config.fixtures?.snapshot) {
      signals = (JSON.parse(fs.readFileSync(config.fixtures.snapshot, "utf8")).signals ?? []) as Signal[];
    } else {
      const since = new Date(deps.now().getTime() - hours * 3_600_000).toISOString();
      signals = [];
      const failed = await pageAll("/api/v1/dags/~/dagRuns/list", { states: ["failed"], end_date_gte: since }, "dag_runs");
      for (const run of failed) {
        if (String(run.dag_id).endsWith(PROD_SUFFIX)) signals.push({ id: `${run.dag_id}/${run.dag_run_id}`, kind: "dag_run", dagId: run.dag_id, runId: run.dag_run_id, endDate: run.end_date });
      }
      const retries = await pageAll("/api/v1/dags/~/dagRuns/~/taskInstances/list", { state: ["up_for_retry"], start_date_gte: since }, "task_instances").catch(() => [] as Row[]);
      for (const task of retries) {
        if (String(task.dag_id).endsWith(PROD_SUFFIX)) signals.push({ id: `${task.dag_id}/${task.dag_run_id}/${task.task_id}`, kind: "retry", dagId: task.dag_id, runId: task.dag_run_id, taskId: task.task_id });
      }
      const importErrors = await pageGet("/api/v1/importErrors", "import_errors").catch(() => [] as Row[]);
      for (const error of importErrors) signals.push({ id: `import_error/${error.import_error_id}`, kind: "import_error", file: error.filename, stackTrace: String(error.stack_trace ?? "").slice(0, 600) });
      const e2e = (await airflow("POST", "/api/v1/dags/~/dagRuns/list", { dag_ids: [E2E_DAG], order_by: "-end_date", page_limit: 8 })).dag_runs as Row[] | undefined;
      for (const run of e2e ?? []) {
        if (run.state === "failed") signals.push({ id: `${E2E_DAG}/${run.dag_run_id}`, kind: "e2e_run", dagId: E2E_DAG, runId: run.dag_run_id, endDate: run.end_date });
      }
      const dbt = await bqQuery(
        `SELECT test_unique_id, test_name, tested_node, pipeline, status, failures, message, UNIX_SECONDS(run_hour) AS run_hour_epoch FROM \`${BQ_PROJECT}.${PIPELINE_DATASET}.${DBT_RESULTS_TABLE}\` WHERE run_hour >= TIMESTAMP_SUB(CURRENT_TIMESTAMP(), INTERVAL ${hours} HOUR) AND status IN ('fail', 'error') ORDER BY run_hour DESC LIMIT 100`,
      );
      if (dbt.ok) {
        for (const row of dbt.rows) {
          const hour = new Date(Number(row.run_hour_epoch) * 1000).toISOString();
          signals.push({ id: `${row.test_unique_id}/${hour}`, kind: "dbt_test", testName: row.test_name, node: row.tested_node, pipeline: row.pipeline, status: row.status, failures: row.failures, message: String(row.message ?? "").slice(0, 400) });
        }
      } else signals.push({ id: `snapshot_note/dbt_unavailable`, kind: "import_error", note: `dbt results were not read: ${dbt.refused}` });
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
      untrusted: wrapUntrusted("airflow+bigquery", JSON.stringify(signals)),
    };
  };

  const capabilities: Capability[] = [
    {
      name: "databot.signals.snapshot",
      title: "Pipeline signals now",
      description: "Failed and retrying production DAG runs, import errors, the last 8 pipeline_e2e runs and failing dbt tests over the last hours, with a fingerprint of the red signal ids. Text is wrapped as untrusted.",
      input: obj({ hours: { type: "number", minimum: 1, maximum: 168 } }),
      output: out({ hours: { type: "number" }, fingerprint: { type: "string" }, redCount: { type: "number" }, counts: OPEN, untrusted: UNTRUSTED }),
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
        const page = await airflow("GET", `/api/v1/dags/${encodeURIComponent(dagId)}/dagRuns?limit=${limit}&order_by=-start_date`);
        const runs = ((page.dag_runs ?? []) as Row[]).map((run) => ({ runId: run.dag_run_id, state: run.state, start: run.start_date, end: run.end_date, type: run.run_type }));
        return { ok: true, untrusted: wrapUntrusted(`airflow:${dagId}`, JSON.stringify(runs)) };
      },
    },
    {
      name: "databot.airflow.taskLog",
      title: "One task attempt's log",
      description: "The log of one task attempt, at most 64 KB, the end of it first-class (the tail is kept). Wrapped as untrusted.",
      input: obj({ dagId: str(250), runId: str(250), taskId: str(250), tryNumber: { type: "number", minimum: 1, maximum: 50 } }, ["dagId", "runId", "taskId"]),
      output: out({ truncated: { type: "boolean" }, bytes: { type: "number" }, untrusted: UNTRUSTED }),
      handler: async (input) => {
        const dagId = String(input.dagId ?? "");
        const taskId = String(input.taskId ?? "");
        const runId = String(input.runId ?? "");
        if (!DAG_ID.test(dagId) || !DAG_ID.test(taskId) || !runId || runId.length > 250) return { ok: false, error: "dagId, runId or taskId is not valid" };
        const tryNumber = Math.min(Math.max(Math.trunc(Number(input.tryNumber ?? 1)) || 1, 1), 50);
        const response = await request(
          await airflowHostName(),
          "GET",
          `/api/v1/dags/${encodeURIComponent(dagId)}/dagRuns/${encodeURIComponent(runId)}/taskInstances/${encodeURIComponent(taskId)}/logs/${tryNumber}`,
          undefined,
          "text/plain",
        );
        const buffer = Buffer.from(response.body, "utf8");
        const truncated = buffer.length > LOG_CAP_BYTES;
        const text = truncated ? buffer.subarray(buffer.length - LOG_CAP_BYTES).toString("utf8") : response.body;
        return { ok: true, truncated, bytes: buffer.length, untrusted: wrapUntrusted(`airflow-log:${dagId}/${taskId}`, text) };
      },
    },
    {
      name: "databot.bq.query",
      title: "Read pipeline metadata in BigQuery",
      description: `A SELECT over ${PIPELINE_DATASET}.* or INFORMATION_SCHEMA TABLES, COLUMNS, PARTITIONS, TABLE_STORAGE, SCHEMATA in ${BQ_PROJECT}. A dry run gates it first: SELECT only, allow-listed tables only, at most 2 GB. At most 200 rows, wrapped as untrusted.`,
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
      handler: async (input) => ({ ...(await openIncident(state, input as never, emit, deps.now)) }),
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
      handler: async (input) => ({ ...(await closeIncident(state, outDir, String(input.incidentId ?? ""), input.diagnosis, emit, deps.now)) }),
    },
    {
      name: "databot.incidents.sweep",
      title: "Free expired investigation slots",
      description:
        "The watcher's first call each run: marks open incidents past their one-hour lease as stale, starts queued incidents in the freed slots, and starts the accountable KPI's clock on the first run. Answers the ids that expired.",
      input: obj({}),
      output: out({ expired: { type: "array", items: { type: "string" } } }),
      handler: async () => {
        touchFirstSeen();
        return { ok: true, expired: await expireStale(state, emit, deps.now) };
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
        incidents: incidentsView(state, deps.now)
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
      const asOf = typeof input.asOf === "string" && !Number.isNaN(Date.parse(input.asOf)) ? input.asOf : deps.now().toISOString();
      try {
        return { ...(await measure(input, asOf)) };
      } catch (error) {
        return { value: null, sampleSize: 0, asOf, error: describeFailure(error, secrets) };
      }
    },
  });

  const endedRuns = async (dagIds: string[] | undefined, sinceMs: number): Promise<RunLite[]> => {
    const rows = await pageAll("/api/v1/dags/~/dagRuns/list", { ...(dagIds ? { dag_ids: dagIds } : {}), states: ["success", "failed"], end_date_gte: new Date(sinceMs).toISOString() }, "dag_runs");
    return rows.map(toRun);
  };

  capabilities.push(
    kpi("databot.kpi.prodDagSuccess", "Production DAGs green", "Share of unpaused production DAGs whose latest ended run in the window is a success.", async (input, asOf) => {
      const since = Date.parse(asOf) - parseWindow(input.window, 24);
      const dags = (await pageGet("/api/v1/dags?only_active=true", "dags")).map((dag) => ({ dagId: String(dag.dag_id), paused: dag.is_paused === true }));
      const runs = (await endedRuns(undefined, since)).filter((run) => run.dagId.endsWith(PROD_SUFFIX));
      return prodDagSuccess({ dags, runs, asOf });
    }),
    kpi("databot.kpi.e2eSuccess", "End-to-end pipeline success", "Share of pipeline_e2e runs that ended successfully in the window.", async (input, asOf) =>
      e2eSuccess({ runs: await endedRuns([E2E_DAG], Date.parse(asOf) - parseWindow(input.window, 168)), asOf }),
    ),
    kpi("databot.kpi.dbtTestPass", "dbt hourly tests passing", "Share of dbt hourly test results with status pass among pass, warn, fail and error in the window.", async (input, asOf) => {
      const hours = Math.min(Math.max(Math.trunc(parseWindow(input.window, 24) / 3_600_000), 1), 168);
      const result = await bqQuery(
        `SELECT status, COUNT(*) AS n FROM \`${BQ_PROJECT}.${PIPELINE_DATASET}.${DBT_RESULTS_TABLE}\` WHERE run_hour >= TIMESTAMP_SUB(CURRENT_TIMESTAMP(), INTERVAL ${hours} HOUR) GROUP BY status`,
      );
      if (!result.ok) return { value: null, sampleSize: 0, asOf, error: result.refused };
      return dbtTestPass({ counts: Object.fromEntries(result.rows.map((row) => [String(row.status), Number(row.n)])), asOf });
    }),
    kpi("databot.kpi.diagnosisCoverage", "Failed production runs with a diagnosis", "Share of failed production runs, per DAG and UTC day, that a finding cites within 2 hours of the run's end. The window starts at the later of its length ago and the watcher's first sweep.", async (input, asOf) => {
      const windowMs = parseWindow(input.window, 168);
      const failed = await pageAll(
        "/api/v1/dags/~/dagRuns/list",
        { states: ["failed"], end_date_gte: new Date(Date.parse(asOf) - windowMs).toISOString() },
        "dag_runs",
      );
      return diagnosisCoverage({
        failedRuns: failed.map(toRun).filter((run) => run.dagId.endsWith(PROD_SUFFIX)),
        findings: readFindings(outDir),
        asOf,
        windowMs,
        firstSeen: state.get<string>("meta/first-seen"),
      });
    }),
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
  return { capabilityProviders: [provider], bot, call: (name: string, input: Row) => byName.get(name)!.handler(input) };
}

export const CAPABILITY_NAMES = [
  "databot.signals.snapshot",
  "databot.airflow.dagRuns",
  "databot.airflow.taskLog",
  "databot.bq.query",
  "databot.incidents.open",
  "databot.incidents.close",
  "databot.incidents.sweep",
  "databot.incidents.list",
  "databot.kpi.prodDagSuccess",
  "databot.kpi.e2eSuccess",
  "databot.kpi.dbtTestPass",
  "databot.kpi.diagnosisCoverage",
];

export function activate(context: Context) {
  const { capabilityProviders } = createDatabot(context);
  return { capabilityProviders };
}

export * as lib from "./lib.js";
export default { activate };
