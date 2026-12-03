// zygstinct-shaped answers for databot's tests: Composer's Airflow REST API for the brand pipeline (a dispatch with two
// brands, the shared dbt build and one brand building alone, with dbt receipts in XCom), the daily dbt tests, and the
// region's TABLE_STORAGE rows. The DAG list is the `dag_id=` of data/airflow/dags/*.py at zygstinct main 39ccaaa74.

export const NOW = new Date("2026-12-01T12:00:00.000Z");
export const PROJECT = "zyg-ecom-zygstinct";
/** Brand ids are the dashed UUIDs Airflow's `brand_ids` and the check's states carry (common/config.py dashed_brand_id). */
export const BRAND_A = "a1a1a1a1-a1a1-a1a1-a1a1-a1a1a1a1a1a1";
export const BRAND_B = "b2b2b2b2-b2b2-b2b2-b2b2-b2b2b2b2b2b2";
export const BRAND_C = "c3c3c3c3-c3c3-c3c3-c3c3-c3c3c3c3c3c3";
export const PIPELINE = "shopify_brand_pipeline";
export const RUN_NEW = "dispatch__scheduled__2026-12-01T11:10:00+00:00";
export const RUN_SINGLE = "manual__2026-12-01T11:50:00+00:00";
export const RUN_OLD = "dispatch__scheduled__2026-12-01T10:10:00+00:00";

/** One entry per DAG file of data/airflow/dags: its id and whether it is paused when created (`is_paused_upon_creation`). */
export const DAG_FIXTURE = {
  commit: "39ccaaa74",
  dags: [
    { dagId: "bq_postgres_mirror", file: "bq_postgres_mirror.py", pausedUponCreation: true },
    { dagId: "dbt_daily_tests", file: "dbt_daily_tests.py", pausedUponCreation: false },
    { dagId: "fivetran_health", file: "fivetran_health.py", pausedUponCreation: true },
    { dagId: "footage_dispatch", file: "footage_dispatch.py", pausedUponCreation: true },
    { dagId: "marley_cogs_daily", file: "marley_cogs_daily.py", pausedUponCreation: true },
    { dagId: "marley_pixel_events", file: "marley_pixel.py", pausedUponCreation: true },
    { dagId: "marley_pixel_manual", file: "marley_pixel.py", pausedUponCreation: true },
    { dagId: "monday_files", file: "monday_files.py", pausedUponCreation: true },
    { dagId: "shopify_brand_dispatch", file: "shopify_brand_dispatch.py", pausedUponCreation: true },
    { dagId: "shopify_brand_pipeline", file: "shopify_brand_pipeline.py", pausedUponCreation: true },
    { dagId: "shopify_compliance", file: "shopify_compliance.py", pausedUponCreation: false },
    { dagId: "shopify_reports_pull", file: "shopify_reports_pull.py", pausedUponCreation: true },
    { dagId: "shopify_store_load", file: "shopify_store_load.py", pausedUponCreation: true },
    { dagId: "triple_whale_pull", file: "triple_whale_pull.py", pausedUponCreation: true },
  ],
};

/** The DAGs the fixture's Airflow has unpaused. */
export const UNPAUSED = ["dbt_daily_tests", "shopify_brand_dispatch", PIPELINE];

export const table = (datasetId: string, tableId: string, projectId = PROJECT) => ({ projectId, datasetId, tableId });
export const TABLE_STORAGE = table("region-us", "INFORMATION_SCHEMA.TABLE_STORAGE");

const hoursAgo = (hours: number) => new Date(NOW.getTime() - hours * 3_600_000).toISOString();
const epochAgo = (hours: number) => String(Math.floor((NOW.getTime() - hours * 3_600_000) / 1000));

export const rawDataset = (brand: string) => `brand_${brand.replaceAll("-", "")}_shopify`;
export const supersededDataset = (brand: string) => `brand_${brand.replaceAll("-", "")}_shopify_v_20261125090000_deadbeef`;

/** A dbt build's XCom: common/pipeline.py build_receipt plus `informational` and `skipped`. */
export const receipt = (tested: boolean, extra: Record<string, unknown> = {}) => ({ tested, tested_models: ["stg_orders", "orders"], models: ["stg_orders", "orders", "customers"], ...extra });

export const FAILURE_LOG = `[2026-12-01T11:41:02] dbt build finished\n...\nairflow.exceptions.AirflowFailException: dbt build failed with a non-transient error, not retrying: test.not_null_orders_id; model.orders\n`;

interface Options {
  /** Answers replacing a path's default (prefix match on the path without its query); return undefined to fall through. */
  override?: (path: string) => { status?: number; body: unknown } | undefined;
  /** Receipt of the shared build in the newest run (default: tested). */
  newSharedReceipt?: Record<string, unknown> | null;
  /** The newest run's mapped brand build state (default: failed). */
  aloneState?: string;
  /** Brands the dispatch asked for besides A and B, which the check did not take up (no new data). */
  idleBrands?: string[];
  /** The raw dataset the newest check chose for brand A (default: its plain `brand_<id>_shopify`). */
  datasetOfA?: string;
  /** Brands whose check raised in the newest run (they are in `failed`, not in `states`). */
  checkFailed?: string[];
  /** A one-brand run (`conf.brand_id`, manual or webhook) newer than the hourly ones; its brand builds in the shared build. */
  singleBrand?: string;
}

/** Airflow 2.10 answers `value` as `str(obj)` (a Python repr) unless the read says `stringify=false`. */
export function pyRepr(value: unknown): string {
  if (value === null || value === undefined) return "None";
  if (typeof value === "boolean") return value ? "True" : "False";
  if (typeof value === "string") return `'${value.replaceAll("'", "\\'")}'`;
  if (Array.isArray(value)) return `[${value.map(pyRepr).join(", ")}]`;
  if (typeof value === "object") return `{${Object.entries(value as Record<string, unknown>).map(([key, entry]) => `${pyRepr(key)}: ${pyRepr(entry)}`).join(", ")}}`;
  return String(value);
}

const xcomEntry = (value: unknown, native: boolean) => ({ key: "return_value", value: native ? value : pyRepr(value) });

/** The paths databot GETs, answered like Composer's Airflow 2.10 would for the fixture's two pipeline runs. */
export function zygstinctAirflow(options: Options = {}) {
  const calls: string[] = [];
  const aloneState = options.aloneState ?? "failed";
  const runs: Record<string, any[]> = {
    [PIPELINE]: [
      ...(options.singleBrand ? [{ dag_id: PIPELINE, dag_run_id: RUN_SINGLE, state: "success", start_date: hoursAgo(0.1), end_date: hoursAgo(0.05), conf: { brand_id: options.singleBrand } }] : []),
      { dag_id: PIPELINE, dag_run_id: RUN_NEW, state: aloneState === "failed" ? "failed" : aloneState === "running" ? "running" : "success", start_date: hoursAgo(0.8), end_date: hoursAgo(0.2), conf: { brand_ids: [BRAND_A, BRAND_B, ...(options.idleBrands ?? [])] } },
      { dag_id: PIPELINE, dag_run_id: RUN_OLD, state: "success", start_date: hoursAgo(1.8), end_date: hoursAgo(1.3), conf: { brand_ids: [BRAND_A, BRAND_B, ...(options.idleBrands ?? [])] } },
    ],
    dbt_daily_tests: [{ dag_id: "dbt_daily_tests", dag_run_id: "scheduled__2026-12-01T04:40:00+00:00", state: "success", start_date: hoursAgo(7.3), end_date: hoursAgo(6.8), conf: {} }],
    shopify_brand_dispatch: [{ dag_id: "shopify_brand_dispatch", dag_run_id: "scheduled__2026-12-01T11:10:00+00:00", state: "success", start_date: hoursAgo(0.9), end_date: hoursAgo(0.85), conf: {} }],
  };
  const xcoms: Record<string, unknown> = {
    [`${PIPELINE}/${RUN_NEW}/check_new_data`]: { states: [{ brand_id: BRAND_A, raw_dataset: options.datasetOfA ?? rawDataset(BRAND_A), builds_alone: false }, { brand_id: BRAND_B, raw_dataset: rawDataset(BRAND_B), builds_alone: true }], failed: options.checkFailed ?? [] },
    ...(options.singleBrand ? { [`${PIPELINE}/${RUN_SINGLE}/check_new_data`]: { states: [{ brand_id: options.singleBrand, raw_dataset: rawDataset(options.singleBrand), builds_alone: false }], failed: [] }, [`${PIPELINE}/${RUN_SINGLE}/dbt_build`]: receipt(true) } : {}),
    [`${PIPELINE}/${RUN_OLD}/check_new_data`]: { states: [{ brand_id: BRAND_A, raw_dataset: supersededDataset(BRAND_A), builds_alone: false }, { brand_id: BRAND_B, raw_dataset: rawDataset(BRAND_B), builds_alone: false }], failed: [] },
    [`${PIPELINE}/${RUN_NEW}/dbt_build`]: options.newSharedReceipt === null ? undefined : receipt(true, { informational: ["test.warn_ok"], ...(options.newSharedReceipt ?? {}) }),
    [`${PIPELINE}/${RUN_OLD}/dbt_build`]: receipt(true),
    [`${PIPELINE}/${RUN_NEW}/brands_alone`]: [{ brand_id: BRAND_B, raw_dataset: rawDataset(BRAND_B), builds_alone: true }],
    [`${PIPELINE}/${RUN_NEW}/alone.brand_build/0`]: aloneState === "success" ? receipt(true) : undefined,
  };
  const tasks: Record<string, any> = {
    [`${PIPELINE}/${RUN_NEW}/dbt_build`]: { task_id: "dbt_build", state: "success", map_index: -1, end_date: hoursAgo(0.3) },
    ...(options.singleBrand ? { [`${PIPELINE}/${RUN_SINGLE}/dbt_build`]: { task_id: "dbt_build", state: "success", map_index: -1, end_date: hoursAgo(0.06) } } : {}),
    [`${PIPELINE}/${RUN_OLD}/dbt_build`]: { task_id: "dbt_build", state: "success", map_index: -1, end_date: hoursAgo(1.35) },
    "dbt_daily_tests/scheduled__2026-12-01T04:40:00+00:00/run_tests": { task_id: "run_tests", state: "success", map_index: -1 },
  };
  const mapped: Record<string, any[]> = {
    [`${PIPELINE}/${RUN_NEW}/alone.brand_build`]: [{ task_id: "alone.brand_build", map_index: 0, state: aloneState, try_number: 3, end_date: hoursAgo(0.25) }],
  };
  const failedTasks = aloneState === "failed" ? [{ dag_id: PIPELINE, dag_run_id: RUN_NEW, task_id: "alone.brand_build", map_index: 0, state: "failed", try_number: 3, end_date: hoursAgo(0.25) }] : [];

  const ok = (body: unknown) => ({ status: 200, body: JSON.stringify(body) });
  const respond = (full: string): { status: number; body: string } => {
    calls.push(full);
    const url = new URL(full, "https://airflow.test");
    const path = decodeURIComponent(url.pathname);
    const params = url.searchParams;
    const custom = options.override?.(full);
    if (custom) return { status: custom.status ?? 200, body: typeof custom.body === "string" ? custom.body : JSON.stringify(custom.body) };
    if (path === "/api/v1/dags") {
      return ok({ dags: DAG_FIXTURE.dags.map((dag) => ({ dag_id: dag.dagId, is_paused: !UNPAUSED.includes(dag.dagId) })), total_entries: DAG_FIXTURE.dags.length });
    }
    if (path === "/api/v1/importErrors") return ok({ import_errors: [], total_entries: 0 });
    if (path === "/api/v1/dags/~/dagRuns/~/taskInstances") return ok({ task_instances: failedTasks, total_entries: failedTasks.length });
    let match = /^\/api\/v1\/dags\/([^/]+)\/dagRuns$/.exec(path);
    if (match) {
      let list = [...(runs[match[1]!] ?? [])];
      const states = params.getAll("state");
      if (states.length) list = list.filter((run) => states.includes(run.state));
      const endFrom = params.get("end_date_gte");
      if (endFrom) list = list.filter((run) => run.end_date && Date.parse(run.end_date) >= Date.parse(endFrom));
      const startFrom = params.get("start_date_gte");
      if (startFrom) list = list.filter((run) => Date.parse(run.start_date) >= Date.parse(startFrom));
      const key = params.get("order_by") === "-end_date" ? "end_date" : "start_date";
      list.sort((a, b) => Date.parse(b[key] ?? 0) - Date.parse(a[key] ?? 0));
      const offset = Number(params.get("offset") ?? 0);
      const limit = Number(params.get("limit") ?? 100);
      return ok({ dag_runs: list.slice(offset, offset + limit), total_entries: list.length });
    }
    match = /^\/api\/v1\/dags\/([^/]+)\/dagRuns\/([^/]+)$/.exec(path);
    if (match) {
      const run = (runs[match[1]!] ?? []).find((entry) => entry.dag_run_id === match![2]);
      return run ? ok(run) : { status: 404, body: "{}" };
    }
    match = /^\/api\/v1\/dags\/([^/]+)\/dagRuns\/([^/]+)\/taskInstances\/([^/]+)\/listMapped$/.exec(path);
    if (match) {
      const list = mapped[`${match[1]}/${match[2]}/${match[3]}`] ?? [];
      return ok({ task_instances: list, total_entries: list.length });
    }
    match = /^\/api\/v1\/dags\/([^/]+)\/dagRuns\/([^/]+)\/taskInstances\/([^/]+)\/xcomEntries\/return_value$/.exec(path);
    if (match) {
      const index = params.get("map_index");
      const value = xcoms[`${match[1]}/${match[2]}/${match[3]}${index === null ? "" : `/${index}`}`];
      return value === undefined ? { status: 404, body: "{}" } : ok(xcomEntry(value, params.get("stringify") === "false"));
    }
    match = /^\/api\/v1\/dags\/([^/]+)\/dagRuns\/([^/]+)\/taskInstances\/([^/]+)\/logs\/(\d+)$/.exec(path);
    if (match) return { status: 200, body: match[3] === "alone.brand_build" ? FAILURE_LOG : "log" };
    match = /^\/api\/v1\/dags\/([^/]+)\/dagRuns\/([^/]+)\/taskInstances\/([^/]+)$/.exec(path);
    if (match) {
      const found = tasks[`${match[1]}/${match[2]}/${match[3]}`];
      return found ? ok(found) : { status: 404, body: "{}" };
    }
    match = /^\/api\/v1\/dags\/([^/]+)\/dagRuns\/([^/]+)\/taskInstances$/.exec(path);
    if (match) return ok({ task_instances: Object.entries(tasks).filter(([key]) => key.startsWith(`${match![1]}/${match![2]}/`)).map(([, task]) => task), total_entries: 1 });
    return { status: 404, body: JSON.stringify({ detail: `no fixture for ${path}` }) };
  };
  return { respond, calls };
}

/** TABLE_STORAGE: brand A's live raw dataset changed an hour ago, brand B's ten hours ago; the marts are fresh. */
export const STORAGE_ROWS = [
  { table_schema: rawDataset(BRAND_A), last_modified_epoch: epochAgo(1) },
  { table_schema: rawDataset(BRAND_B), last_modified_epoch: epochAgo(10) },
  { table_schema: "zyg_layer", last_modified_epoch: epochAgo(1) },
  { table_schema: "zyg_analytics", last_modified_epoch: epochAgo(2) },
];

/** The engine's BigQuery dep over TABLE_STORAGE: the dry run reports the region view, the read answers the rows its WHERE names. */
export function zygstinctBigQuery(rows = STORAGE_ROWS) {
  const calls: { sql: string; dryRun: boolean }[] = [];
  const bigquery = async (sql: string, o: { dryRun: boolean }) => {
    calls.push({ sql, dryRun: o.dryRun });
    if (o.dryRun) return { rows: [], bytes: 1000, referencedTables: [TABLE_STORAGE], statementType: "SELECT" };
    const named = [...sql.matchAll(/'([^']+)'/g)].map((match) => match[1]);
    return { rows: rows.filter((row) => named.includes(row.table_schema)), bytes: 1000 };
  };
  return { bigquery, calls };
}

export interface FixtureTable {
  tableId: string;
  lastModifiedTime: string | number;
  numRows?: string;
  type?: string;
}
const epochMsAgo = (hours: number) => String(NOW.getTime() - hours * 3_600_000);

/** Table metadata: brand A's live raw dataset changed an hour ago (and a view since, which does not count), brand B's ten hours ago; the marts are fresh. BigQuery's `lastModifiedTime` is epoch milliseconds. */
export const DATASET_TABLES: Record<string, FixtureTable[]> = {
  [rawDataset(BRAND_A)]: [
    { tableId: "orders", lastModifiedTime: epochMsAgo(1), numRows: "120", type: "TABLE" },
    { tableId: "orders_v", lastModifiedTime: epochMsAgo(0.1), type: "VIEW" },
  ],
  [rawDataset(BRAND_B)]: [{ tableId: "orders", lastModifiedTime: epochMsAgo(10), numRows: "80", type: "TABLE" }],
  [supersededDataset(BRAND_A)]: [{ tableId: "orders", lastModifiedTime: epochMsAgo(40), type: "TABLE" }],
  zyg_layer: [{ tableId: "orders", lastModifiedTime: epochMsAgo(1), type: "TABLE" }],
  zyg_analytics: [{ tableId: "daily", lastModifiedTime: epochMsAgo(2), type: "TABLE" }],
};

/** BigQuery's REST table metadata for the Coder host's build: `tables.list` of a dataset, then `tables.get` of one table; undefined for any other path. */
export function bigqueryTablesRest(path: string, tables: Record<string, FixtureTable[]> = DATASET_TABLES): { status?: number; body: unknown } | undefined {
  const url = new URL(path, "https://bigquery.test");
  const list = /^\/bigquery\/v2\/projects\/[^/]+\/datasets\/([^/]+)\/tables$/.exec(url.pathname);
  if (list) {
    const found = tables[decodeURIComponent(list[1]!)];
    return found ? { body: { tables: found.map((table) => ({ tableReference: { tableId: table.tableId }, type: table.type ?? "TABLE" })) } } : { status: 404, body: { error: { message: "Not found: Dataset" } } };
  }
  const one = /^\/bigquery\/v2\/projects\/[^/]+\/datasets\/([^/]+)\/tables\/([^/]+)$/.exec(url.pathname);
  if (one) {
    const table = tables[decodeURIComponent(one[1]!)]?.find((entry) => entry.tableId === decodeURIComponent(one[2]!));
    return table ? { body: { lastModifiedTime: String(table.lastModifiedTime), numRows: table.numRows, type: table.type ?? "TABLE" } } : { status: 404, body: {} };
  }
  return undefined;
}

/** The engine's `tableMetadata` dep over {@link DATASET_TABLES}; a dataset it lacks answers no tables. */
export function zygstinctTables(tables: Record<string, FixtureTable[]> = DATASET_TABLES) {
  const calls: string[] = [];
  const tableMetadata = async (dataset: string) => {
    calls.push(dataset);
    return tables[dataset] ?? [];
  };
  return { tableMetadata, calls };
}
// ---- the built bundles ------------------------------------------------------------------------------------------

import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
export const extension = path.join(root, "extensions", "databot");
export const bundlePath = path.join(extension, "out", "package", "dist", "runtime.cjs");
export const enginePath = path.join(extension, "out", "package", "dist", "engine.cjs");

const newest = (dir: string): number => {
  let latest = 0;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === "out" || entry.name === "node_modules") continue;
    const full = path.join(dir, entry.name);
    latest = Math.max(latest, entry.isDirectory() ? newest(full) : fs.statSync(full).mtimeMs);
  }
  return latest;
};

/** Builds extensions/databot when a source, prompt or manifest is newer than its bundles, so a test never runs a stale engine.cjs. */
export function ensureDatabotBuilt(): void {
  const built = [bundlePath, enginePath].map((file) => (fs.existsSync(file) ? fs.statSync(file).mtimeMs : 0));
  if (Math.min(...built) > Math.max(newest(extension), newest(path.join(root, "extensions", "bot-kit")))) return;
  execFileSync(process.execPath, [path.join(extension, "build.mjs")], { stdio: "inherit" });
}
