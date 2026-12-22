import assert from "node:assert/strict";
import fs from "node:fs";
import { builtinModules, createRequire } from "node:module";
import path from "node:path";
import { test } from "node:test";
import { pathToFileURL } from "node:url";

import { MAX_FACT_CHARS, MAX_LINKS } from "../src/bots/kit/plan.js";
import { BRAND_A, BRAND_B, BRAND_C, DAG_FIXTURE, DATASET_TABLES, NOW, PIPELINE, PROJECT, RUN_NEW, RUN_OLD, RUN_SINGLE, TABLE_STORAGE, UNPAUSED, ensureDatabotBuilt, enginePath, extension, rawDataset, supersededDataset, table, zygstinctAirflow, zygstinctBigQuery, zygstinctTables, type FixtureTable } from "./databot-fixtures.js";

// The zygstinct build of databot (`dist/engine.cjs`): every outside read and every write goes through EngineDeps, so
// these tests run it against zygstinct-shaped fakes and show that http, gcloud and the filesystem are never touched.
ensureDatabotBuilt();
const engineBundle: any = createRequire(import.meta.url)(enginePath);
const { createEngineDatabot, createDatabot, lib } = engineBundle;

/** The records bucket as the port promises it: generation-conditional writes, a typed conflict, `null` meaning create-only. */
function memoryPort() {
  const store = new Map<string, { value: unknown; generation: number }>();
  const log: string[] = [];
  let beforePut: ((key: string) => void) | undefined;
  return {
    store,
    log,
    interleave: (hook: (key: string) => void) => (beforePut = hook),
    port: {
      async get(key: string) {
        const found = store.get(key);
        return found ? { value: JSON.parse(JSON.stringify(found.value)), generation: found.generation } : undefined;
      },
      async put(key: string, value: unknown, generation?: string | number | null) {
        beforePut?.(key);
        const current = store.get(key);
        if (generation === null && current) throw new lib.StateConflictError(key);
        if (typeof generation === "number" && current?.generation !== generation) throw new lib.StateConflictError(key);
        const next = (current?.generation ?? 0) + 1;
        store.set(key, { value: JSON.parse(JSON.stringify(value)), generation: next });
        log.push(key);
        return next;
      },
      async list(prefix: string) {
        return [...store.keys()].filter((key) => key === prefix || key.startsWith(`${prefix}/`)).sort();
      },
    },
  };
}

interface Harness {
  invoke(name: string, input?: any): Promise<any>;
  instance: any;
  state: ReturnType<typeof memoryPort>;
  bq: { sql: string; dryRun: boolean }[];
  meta: string[];
  airflow: { method: string; path: string; body?: any; accept?: string }[];
  findings: any[];
  emitted: { event: string; payload: any; stateAtEmit?: string }[];
  clock: { now: Date };
}

type AirflowAnswer = { status?: number; body?: unknown } | Error;

function engine(
  options: {
    bigquery?: (sql: string, dryRun: boolean) => any;
    tableMetadata?: (dataset: string) => Promise<any>;
    airflow?: (call: { method: string; path: string }) => AirflowAnswer;
    state?: ReturnType<typeof memoryPort>;
    watch?: Record<string, unknown>;
    fixture?: Parameters<typeof zygstinctAirflow>[0];
    tables?: Record<string, FixtureTable[]>;
  } = {},
): Harness {
  const state = options.state ?? memoryPort();
  const bq: Harness["bq"] = [];
  const airflow: Harness["airflow"] = [];
  const findings: any[] = [];
  const emitted: Harness["emitted"] = [];
  const clock = { now: NOW };
  const fixture = zygstinctAirflow(options.fixture);
  const storage = zygstinctBigQuery();
  const tables = zygstinctTables(options.tables);
  const meta: string[] = [];
  const deps = {
    tableMetadata: async (dataset: string) => {
      meta.push(dataset);
      return options.tableMetadata ? options.tableMetadata(dataset) : tables.tableMetadata(dataset);
    },
    bigquery: async (sql: string, o: { dryRun: boolean }) => {
      bq.push({ sql, dryRun: o.dryRun });
      return options.bigquery ? options.bigquery(sql, o.dryRun) : storage.bigquery(sql, o);
    },
    airflow: async (method: "GET", p: string, body?: any, o?: { accept?: string }) => {
      airflow.push({ method, path: p, ...(body !== undefined ? { body } : {}), ...(o?.accept ? { accept: o.accept } : {}) });
      const answer: AirflowAnswer = options.airflow ? options.airflow({ method, path: p }) : (() => {
        const found = fixture.respond(p);
        return { status: found.status, body: found.body };
      })();
      if (answer instanceof Error) throw answer;
      const text = typeof answer.body === "string" ? answer.body : JSON.stringify(answer.body ?? {});
      return { status: answer.status ?? 200, body: text };
    },
    state: state.port,
    findings: {
      append: (line: any) => void findings.push(line),
      read: () => [...findings],
    },
    emit: async (event: string, payload: any) => {
      const found = state.store.get(`ext/incidents/${payload.incidentId}`)?.value as { state?: string } | undefined;
      emitted.push({ event, payload, ...(found?.state ? { stateAtEmit: found.state } : {}) });
    },
    now: () => clock.now,
  };
  const instance = createEngineDatabot(deps, options.watch ? { watch: options.watch } : {});
  const provider = instance.capabilityProviders[0];
  return { invoke: async (name, input = {}) => (await provider.invoke(name, input)).output, instance, state, bq, meta, airflow, findings, emitted, clock };
}

const diagnosis = (runIds: string[]) => ({ summary: "brand build failed", rootCause: "a not_null test failed", evidence: [{ kind: "log", ref: "d/r/t/try1" }], fix: "fix the model", confidence: "high", runIds });
const kinds = (signals: any[]) => signals.map((signal) => signal.kind).sort();

// ---- BigQuery ----------------------------------------------------------------------------------------------------

test("databot.bq.query reads metadata only by default and keeps the gate: the region's TABLE_STORAGE and the datasets a deployment names, dry run first", async () => {
  const sql = `SELECT table_schema FROM \`${PROJECT}\`.\`region-us\`.INFORMATION_SCHEMA.TABLE_STORAGE LIMIT 5`;
  const h = engine({ bigquery: (_sql, dryRun) => (dryRun ? { rows: [], bytes: 1000, referencedTables: [TABLE_STORAGE], statementType: "SELECT" } : { rows: [{ table_schema: "zyg_layer" }], bytes: 1000 }) });
  const result = await h.invoke("databot.bq.query", { sql });
  assert.equal(result.ok, true);
  assert.deepEqual([result.rowCount, result.bytesProcessed], [1, 1000]);
  assert.deepEqual(JSON.parse(result.untrusted.text), [{ table_schema: "zyg_layer" }]);
  assert.deepEqual(h.bq.map((call) => call.dryRun), [true, false], "the dry run, then the read");

  // The service account has no dataViewer: with no dataset named in the configuration, no row read is allowed at all.
  const rows = engine({ bigquery: () => ({ rows: [], bytes: 10, referencedTables: [table("dbt_int_customers", "customers")], statementType: "SELECT" }) });
  assert.match((await rows.invoke("databot.bq.query", { sql: "SELECT * FROM dbt_int_customers.customers" })).refused, /not on the allow-list/);
  const named = { datasets: ["dbt_staging", "zyg_layer"] };
  const allowed = engine({ watch: named, bigquery: () => ({ rows: [], bytes: 10, referencedTables: [table("dbt_staging", "stg_orders"), table("zyg_layer", "orders")], statementType: "SELECT" }) });
  assert.equal((await allowed.invoke("databot.bq.query", { sql: "SELECT 1 FROM t" })).ok, true, "a deployment granted dataViewer names its datasets");

  const refuse = async (referencedTables: unknown[], pattern: RegExp, extra: Record<string, unknown> = {}) => {
    const h2 = engine({ watch: named, bigquery: () => ({ rows: [], bytes: 10, referencedTables, statementType: "SELECT", ...extra }) });
    const refused = await h2.invoke("databot.bq.query", { sql: "SELECT 1 FROM x" });
    assert.equal(refused.ok, false, JSON.stringify(referencedTables));
    assert.match(refused.refused, pattern);
    assert.deepEqual(h2.bq.map((call) => call.dryRun), [true], "a refused dry run never reads");
  };
  await refuse([table("analytics", "orders")], /not on the allow-list/);
  await refuse([table("infra_pipeline_tables", "dbt_hourly_test_results")], /not on the allow-list/);
  await refuse([table("dbt_marley_omer", "stg_orders")], /not on the allow-list/);
  await refuse([table("dbt_w1_x", "t"), table("zyg_layer", "orders")], /not on the allow-list/);
  await refuse([table("leads_x", "t")], /not on the allow-list/);
  await refuse([table("zyg_layer", "__TABLES__")], /meta table/);
  await refuse([table("region-us", "INFORMATION_SCHEMA.TABLES")], /not allowed/);
  await refuse([table("region-us", "INFORMATION_SCHEMA.JOBS_BY_PROJECT")], /not allowed/);
  await refuse([table("zyg_layer", "INFORMATION_SCHEMA.COLUMNS")], /not allowed/);
  await refuse([table("zyg_layer", "orders", "zyg-ecom-prod")], /outside project/);
  await refuse([], /references no tables/);
  await refuse([table("zyg_layer", "orders")], /over the limit/, { bytes: lib.MAX_BYTES + 1 });
  await refuse([table("zyg_layer", "orders")], /INSERT is not SELECT/, { statementType: "INSERT" });

  const external = await h.invoke("databot.bq.query", { sql: "SELECT * FROM EXTERNAL_QUERY('c', 'x')" });
  assert.match(external.refused, /EXTERNAL_QUERY/);
  assert.equal(h.bq.length, 2, "an early refusal calls nothing");
});

test("a dry run that gives no statement type is refused, not read as a SELECT", async () => {
  const h = engine({ bigquery: () => ({ rows: [], bytes: 10, referencedTables: [table("zyg_layer", "orders")] }) });
  const result = await h.invoke("databot.bq.query", { sql: "SELECT 1 FROM t" });
  assert.equal(result.ok, false);
  assert.match(result.refused, /no statement type/);
  assert.deepEqual(h.bq.map((call) => call.dryRun), [true]);
});

test("a failing BigQuery reader is a refusal with the error text, not a crash", async () => {
  const h = engine({ bigquery: () => Promise.reject(new Error("dry run failed: BigQuery HTTP 403: Access Denied")) });
  const result = await h.invoke("databot.bq.query", { sql: "SELECT 1 FROM t" });
  assert.equal(result.ok, false);
  assert.match(result.refused, /403/);
});

// ---- Airflow (GET only) ------------------------------------------------------------------------------------------

test("Airflow reads are GETs through the engine reader: runs, mapped instances, XCom and a log with its Accept header", async () => {
  const h = engine();
  const runs = await h.invoke("databot.airflow.dagRuns", { dagId: PIPELINE, limit: 5 });
  assert.equal(runs.ok, true);
  assert.deepEqual(h.airflow[0], { method: "GET", path: `/api/v1/dags/${PIPELINE}/dagRuns?limit=5&order_by=-start_date` });
  assert.equal(JSON.parse(runs.untrusted.text)[0].runId, RUN_NEW);

  const mapped = await h.invoke("databot.airflow.taskInstances", { dagId: PIPELINE, runId: RUN_NEW, taskId: "alone.brand_build" });
  assert.equal(mapped.ok, true);
  assert.match(h.airflow.at(-1)!.path, /\/taskInstances\/alone\.brand_build\/listMapped\?limit=100$/);
  assert.deepEqual(JSON.parse(mapped.untrusted.text).map((task: any) => [task.mapIndex, task.state]), [[0, "failed"]]);

  const xcom = await h.invoke("databot.airflow.xcom", { dagId: PIPELINE, runId: RUN_OLD, taskId: "dbt_build" });
  assert.equal(xcom.ok, true);
  assert.equal(JSON.parse(xcom.untrusted.text).value.tested, true, "read as the native value, not a Python repr");
  const alone = await h.invoke("databot.airflow.xcom", { dagId: PIPELINE, runId: RUN_NEW, taskId: "brands_alone" });
  assert.equal(JSON.parse(alone.untrusted.text).value[0].brand_id, BRAND_B);
  await h.invoke("databot.airflow.xcom", { dagId: PIPELINE, runId: RUN_NEW, taskId: "alone.brand_build", mapIndex: 0 });
  assert.match(h.airflow.at(-1)!.path, /\/taskInstances\/alone\.brand_build\/xcomEntries\/return_value\?stringify=false&map_index=0$/);

  const log = await h.invoke("databot.airflow.taskLog", { dagId: PIPELINE, runId: RUN_NEW, taskId: "alone.brand_build", tryNumber: 3, mapIndex: 0 });
  assert.equal(log.ok, true);
  assert.match(log.untrusted.text, /not_null_orders_id/);
  assert.equal(h.airflow.at(-1)!.accept, "text/plain");
  assert.match(h.airflow.at(-1)!.path, /\/logs\/3\?map_index=0$/);
  assert.equal((await h.invoke("databot.airflow.taskLog", { dagId: PIPELINE, runId: RUN_NEW, taskId: "t", mapIndex: -1 })).ok, false);
  assert.equal((await h.invoke("databot.airflow.xcom", { dagId: "../x", runId: "r", taskId: "t" })).ok, false);

  const wrapped = engine({ airflow: () => ({ body: { content: "from the JSON form", continuation_token: "x" } }) });
  assert.equal((await wrapped.invoke("databot.airflow.taskLog", { dagId: "d", runId: "r", taskId: "t" })).untrusted.text, "from the JSON form");
  assert.ok(h.airflow.every((call) => call.method === "GET"), "databot only ever reads");
});

// ---- the signals -------------------------------------------------------------------------------------------------

test("databot.signals.snapshot reads the watched DAGs, names a brand's failed build with its log tail, and flags a stale brand", async () => {
  const h = engine();
  const result = await h.invoke("databot.signals.snapshot", { hours: 24 });
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.equal("airflow" in result, false);
  const signals = JSON.parse(result.untrusted.text);
  assert.deepEqual(kinds(signals), ["brand_build", "brand_stale", "dag_run"]);
  assert.deepEqual(result.counts, { dag_run: 1, brand_build: 1, brand_stale: 1 });

  const build = signals.find((signal: any) => signal.kind === "brand_build");
  assert.deepEqual([build.dagId, build.runId, build.taskId, build.mapIndex, build.brandId, build.state], [PIPELINE, RUN_NEW, "alone.brand_build", 0, BRAND_B, "failed"]);
  assert.match(build.logTail, /dbt build failed with a non-transient error, not retrying: test\.not_null_orders_id; model\.orders/);
  assert.equal(build.id, `${PIPELINE}/${RUN_NEW}/alone.brand_build/0`);

  const stale = signals.find((signal: any) => signal.kind === "brand_stale");
  assert.deepEqual([stale.brandId, stale.dataset, stale.maxAgeHours], [BRAND_B, rawDataset(BRAND_B), 6]);
  assert.equal(signals.some((signal: any) => signal.brandId === BRAND_A && signal.kind === "brand_stale"), false, "brand A changed an hour ago");
  assert.equal(signals.some((signal: any) => signal.kind === "mart_stale"), false);

  // Freshness is read from table metadata, not a query; the live dataset is the newest check's, never a superseded copy.
  assert.deepEqual(h.bq, [], "no BigQuery query on the freshness path");
  assert.deepEqual([...h.meta].sort(), [rawDataset(BRAND_A), rawDataset(BRAND_B), "zyg_analytics", "zyg_layer"].sort());

  assert.deepEqual(result.watching.paused.includes("triple_whale_pull"), true);
  assert.equal(result.watching.dags, UNPAUSED.length);
  const pipeline = JSON.parse(result.pipeline.text);
  assert.equal(pipeline.runId, RUN_NEW);
  assert.deepEqual(pipeline.builds.map((entry: any) => [entry.lane, entry.state, entry.tested]), [["shared", "success", true], ["alone", "failed", undefined]]);
  assert.equal(pipeline.dailyTests.state, "success");
  assert.equal(result.fingerprint, lib.fingerprintOf(signals.map((signal: any) => signal.id)));
  assert.ok(h.airflow.every((call) => call.method === "GET"));
  assert.ok(h.airflow.every((call) => !/\/list(\?|$)/.test(call.path)), "no list POST: only GET paths");
});

test("a build that passed without its tests is red, and a pipeline that built has no failed-run signal", async () => {
  const fixture = zygstinctAirflow({ newSharedReceipt: { tested: false }, aloneState: "success" });
  const h = engine({ airflow: ({ path: p }) => fixture.respond(p) });
  const result = await h.invoke("databot.signals.snapshot", {});
  const signals = JSON.parse(result.untrusted.text);
  const bad = signals.filter((signal: any) => signal.kind === "brand_build");
  assert.equal(bad.length, 1);
  assert.deepEqual([bad[0].tested, bad[0].state, bad[0].brandIds], [false, "success", [BRAND_A]]);
  assert.equal(signals.some((signal: any) => signal.kind === "dag_run" || signal.kind === "task_failed"), false);
  assert.deepEqual(kinds(signals), ["brand_build", "brand_stale"]);
});

test("a not-granted Airflow reader says so and still reads BigQuery freshness", async () => {
  const staleMart = { ...DATASET_TABLES, zyg_layer: [{ tableId: "orders", lastModifiedTime: String(NOW.getTime() - 20 * 3_600_000), type: "TABLE" }] };
  for (const denial of [{ status: 403, body: { message: "forbidden" } }, new lib.NotGrantedError()]) {
    const h = engine({ airflow: () => denial as AirflowAnswer, tables: staleMart });
    const result = await h.invoke("databot.signals.snapshot", { hours: 24 });
    assert.equal(result.ok, true);
    assert.deepEqual(result.airflow, { refused: "not-granted" });
    const signals = JSON.parse(result.untrusted.text);
    assert.deepEqual(signals.map((signal: any) => signal.id), ["mart_stale/zyg_layer"], "the BigQuery part still ran, with no brand datasets to read");
    assert.equal(result.fingerprint, lib.fingerprintOf(["mart_stale/zyg_layer"]));
  }
  const granted = engine();
  assert.equal("airflow" in (await granted.invoke("databot.signals.snapshot", {})), false, "a granted login has no refusal note");
  const other = engine({ airflow: () => ({ status: 500, body: "boom" }) });
  const failed = await other.invoke("databot.signals.snapshot", {});
  assert.equal(failed.ok, false, "any other Airflow failure is still an error");
  assert.match(failed.error, /500/);
  const kpi = await engine({ airflow: () => ({ status: 403, body: "" }) }).invoke("databot.kpi.dagSuccessRate", { window: "24h" });
  assert.equal(kpi.value, null);
  assert.match(kpi.error, /Airflow grant/);
});

test("a table-metadata read that fails leaves its brand stale with the reason; a missing metadata grant is a note, not a failed snapshot", async () => {
  const broken = engine({ tableMetadata: () => Promise.reject(new Error("BigQuery HTTP 500")) });
  const result = await broken.invoke("databot.signals.snapshot", {});
  assert.equal(result.ok, true);
  const signals = JSON.parse(result.untrusted.text);
  assert.deepEqual(kinds(signals), ["brand_build", "brand_stale", "brand_stale", "dag_run", "mart_stale", "mart_stale"]);
  assert.match(signals.find((signal: any) => signal.kind === "brand_stale").note, /BigQuery HTTP 500/);

  const denied = engine({ tableMetadata: () => Promise.reject(new lib.NotGrantedError("no metadataViewer")) });
  const noted = JSON.parse((await denied.invoke("databot.signals.snapshot", {})).untrusted.text);
  assert.deepEqual(kinds(noted), ["brand_build", "dag_run", "note"]);
  assert.match(noted.find((signal: any) => signal.kind === "note").note, /freshness was not read/);
});

test("freshness covers every brand the newest dispatch asked for, not only those with new data; a check's versioned copy overrides the plain dataset", async () => {
  const withC = { ...DATASET_TABLES, [rawDataset(BRAND_C)]: [{ tableId: "orders", lastModifiedTime: String(NOW.getTime() - 30 * 3_600_000), type: "TABLE" }] };
  const h = engine({ fixture: { idleBrands: [BRAND_C], datasetOfA: supersededDataset(BRAND_A) }, tables: withC });
  const signals = JSON.parse((await h.invoke("databot.signals.snapshot", {})).untrusted.text);
  const stale = signals.filter((signal: any) => signal.kind === "brand_stale").map((signal: any) => [signal.brandId, signal.dataset]).sort();
  assert.deepEqual(stale, [[BRAND_A, supersededDataset(BRAND_A)], [BRAND_B, rawDataset(BRAND_B)], [BRAND_C, rawDataset(BRAND_C)]].sort(), "brand C was dispatched, not checked, and stopped syncing 30 hours ago");
  const fresh = await h.invoke("databot.kpi.brandFreshnessOkShare", { window: "24h", asOf: NOW.toISOString() });
  assert.deepEqual([fresh.value, fresh.sampleSize], [0, 3]);
  assert.deepEqual([...fresh.detail.stale].sort(), [BRAND_A, BRAND_B, BRAND_C].sort());

  const none = engine({ fixture: { idleBrands: [BRAND_C] } });
  const noTables = JSON.parse((await none.invoke("databot.signals.snapshot", {})).untrusted.text).find((signal: any) => signal.brandId === BRAND_C);
  assert.deepEqual([noTables.kind, noTables.note], ["brand_stale", "the dataset has no tables"]);
});

test("freshness counts tables, not views, and never sends a dataset name that is not the raw family, a mart or a configured one", async () => {
  const onlyView = { ...DATASET_TABLES, [rawDataset(BRAND_A)]: [{ tableId: "orders", lastModifiedTime: String(NOW.getTime() - 9 * 3_600_000), type: "TABLE" }, { tableId: "v", lastModifiedTime: String(NOW.getTime() - 60_000), type: "VIEW" }] };
  const h = engine({ tables: onlyView });
  const signals = JSON.parse((await h.invoke("databot.signals.snapshot", {})).untrusted.text);
  assert.ok(signals.some((signal: any) => signal.kind === "brand_stale" && signal.brandId === BRAND_A), "a fresh view does not make a brand fresh");

  const hostile = engine({ fixture: { datasetOfA: "brand_x'; DROP TABLE t; --" } });
  const result = await hostile.invoke("databot.signals.snapshot", {});
  assert.equal(result.ok, true);
  assert.ok(hostile.meta.every((dataset) => /^[A-Za-z0-9_]+$/.test(dataset)), `sent: ${hostile.meta.join(", ")}`);
  assert.equal(hostile.bq.length, 0);
  const tables = await hostile.invoke("databot.bq.tables", { dataset: "brand_x'; DROP TABLE t; --" });
  assert.equal(tables.ok, false);
  assert.match(tables.refused, /not a dataset databot reads/);
  assert.equal((await hostile.invoke("databot.bq.tables", { dataset: "dbt_int_customers" })).ok, false, "a dataset no configuration names is never read");
  const listed = await hostile.invoke("databot.bq.tables", { dataset: rawDataset(BRAND_A) });
  assert.equal(listed.ok, true);
  assert.equal(listed.tables, 2);
  assert.deepEqual(JSON.parse(listed.untrusted.text).map((entry: any) => [entry.tableId, entry.type]), [["orders", "TABLE"], ["orders_v", "VIEW"]]);
});

test("a task list that fails for another reason than a missing grant is a note, not silence", async () => {
  const fixture = zygstinctAirflow();
  const h = engine({ airflow: ({ path: p }) => (p.includes("/dags/~/dagRuns/~/taskInstances") ? { status: 500, body: "boom" } : fixture.respond(p)) });
  const signals = JSON.parse((await h.invoke("databot.signals.snapshot", {})).untrusted.text);
  const note = signals.find((signal: any) => signal.id === "snapshot_note/tasks_unavailable");
  assert.match(note.note, /failed tasks were not read: .*500/);
});

test("every XCom read asks Airflow for the native value (stringify=false); a repr is never requested", async () => {
  const h = engine();
  const asOf = NOW.toISOString();
  await h.invoke("databot.signals.snapshot", {});
  for (const kpi of ["dbtTestedShare", "brandFreshnessOkShare", "brandPipelineCoverage"]) await h.invoke(`databot.kpi.${kpi}`, { window: "24h", asOf });
  await h.invoke("databot.airflow.xcom", { dagId: PIPELINE, runId: RUN_NEW, taskId: "brands_alone" });
  const xcoms = h.airflow.filter((call) => call.path.includes("/xcomEntries/"));
  assert.ok(xcoms.length >= 6, "the receipts and the check were read");
  for (const call of xcoms) assert.match(call.path, /\?stringify=false(&map_index=\d+)?$/);
  // The fixture answers a Python repr to a read without it, so these reads would find no receipt and no check state.
  const pipeline = JSON.parse((await h.invoke("databot.signals.snapshot", {})).pipeline.text);
  assert.deepEqual(pipeline.builds.map((entry: any) => entry.tested), [true, undefined]);
  assert.equal(pipeline.checked, 2);
});

test("every capability that reads a pipeline run shares one read per tick", async () => {
  const h = engine();
  const asOf = NOW.toISOString();
  for (const kpi of ["dbtTestedShare", "brandFreshnessOkShare", "brandPipelineCoverage"]) await h.invoke(`databot.kpi.${kpi}`, { window: "24h", asOf: new Date(Date.parse(asOf) + 7).toISOString() });
  const runLists = h.airflow.filter((call) => /\/dags\/shopify_brand_pipeline\/dagRuns\?start_date_gte=/.test(call.path));
  assert.equal(runLists.length, 1, "one list of the pipeline's runs, and one fan-out to their builds, for the three KPIs");
});

// ---- the KPIs ----------------------------------------------------------------------------------------------------

test("the KPI measures read the pipeline's receipts, freshness and dispatch coverage from the fixture runs", async () => {
  const h = engine();
  const asOf = NOW.toISOString();
  const dag = await h.invoke("databot.kpi.dagSuccessRate", { window: "24h", asOf });
  assert.deepEqual([dag.value, dag.sampleSize], [2 / 3, 3], "the pipeline's latest run failed; the daily tests and the dispatch passed");
  const tested = await h.invoke("databot.kpi.dbtTestedShare", { window: "24h", asOf });
  assert.deepEqual([tested.value, tested.sampleSize], [0.75, 4], "two shared builds tested, the brand's own build failed, the daily tests passed");
  const fresh = await h.invoke("databot.kpi.brandFreshnessOkShare", { window: "24h", asOf });
  assert.deepEqual([fresh.value, fresh.sampleSize], [0.5, 2]);
  assert.deepEqual(fresh.detail.stale, [BRAND_B]);
  const coverage = await h.invoke("databot.kpi.brandPipelineCoverage", { window: "24h", asOf });
  assert.deepEqual([coverage.value, coverage.sampleSize], [0.5, 2], "the newest run took up A (its shared build passed) and B (its own build failed)");
  assert.deepEqual(coverage.detail.notBuilt, [BRAND_B]);
  const none = await h.invoke("databot.kpi.brandPipelineCoverage", { window: "1h", asOf: "2026-12-03T00:00:00Z" });
  assert.match(none.detail.reason, /took up no brand/);
  assert.equal(none.value, null);
  assert.ok(h.airflow.every((call) => call.method === "GET"));
});

test("coverage counts the brands the pipeline took up (chosen by the check or failed its check, one-brand runs included), never the idle ones dispatched with no new data", async () => {
  const asOf = NOW.toISOString();
  const idle = engine({ fixture: { idleBrands: [BRAND_C] } });
  const base = await idle.invoke("databot.kpi.brandPipelineCoverage", { window: "24h", asOf });
  assert.deepEqual([base.value, base.sampleSize], [0.5, 2], "brand C was dispatched and not taken up: it is neither built nor missed");

  const failedCheck = engine({ fixture: { checkFailed: [BRAND_C] } });
  const missed = await failedCheck.invoke("databot.kpi.brandPipelineCoverage", { window: "24h", asOf });
  assert.deepEqual([missed.value, missed.sampleSize], [1 / 3, 3], "a brand whose check raised was taken up and not built");
  assert.deepEqual([...missed.detail.notBuilt].sort(), [BRAND_B, BRAND_C].sort());

  const single = engine({ fixture: { singleBrand: BRAND_C } });
  const counted = await single.invoke("databot.kpi.brandPipelineCoverage", { window: "24h", asOf });
  assert.deepEqual([counted.value, counted.sampleSize], [2 / 3, 3], "the one-brand run built C");
  const fresh = await single.invoke("databot.kpi.brandFreshnessOkShare", { window: "24h", asOf });
  assert.equal(fresh.sampleSize, 3, "a one-brand run's brand is watched too");
  assert.ok(single.airflow.some((call) => call.path.includes(`/dagRuns/${encodeURIComponent(RUN_SINGLE)}/taskInstances/check_new_data/xcomEntries`)));

  const running = engine({ fixture: { aloneState: "running" } });
  const inFlight = await running.invoke("databot.kpi.brandPipelineCoverage", { window: "24h", asOf });
  assert.deepEqual([inFlight.value, inFlight.sampleSize], [1, 2], "a run still running is skipped; the earlier ended run's builds answer");
});

test("a configured DAG that Airflow lacks is reported missing, not fatal; a paused one is skipped in the KPIs too", async () => {
  const h = engine({ watch: { dags: ["dbt_daily_tests", PIPELINE, "renamed_dag", "triple_whale_pull"] } });
  const asOf = NOW.toISOString();
  const rate = await h.invoke("databot.kpi.dagSuccessRate", { window: "24h", asOf });
  assert.equal(rate.error, undefined, JSON.stringify(rate));
  assert.deepEqual([rate.value, rate.sampleSize], [0.5, 2], "the daily tests passed, the pipeline's latest run failed; triple_whale_pull is paused");
  assert.deepEqual(rate.detail.missing, ["renamed_dag"]);
  const coverage = await h.invoke("databot.kpi.diagnosisCoverage", { window: "7d", asOf });
  assert.equal(coverage.error, undefined, JSON.stringify(coverage));
  const snapshot = await h.invoke("databot.signals.snapshot", {});
  assert.deepEqual(snapshot.watching.missing, ["renamed_dag"]);
  assert.ok(h.airflow.every((call) => !call.path.includes("renamed_dag") && !call.path.includes("triple_whale_pull")), "neither a missing nor a paused DAG is queried");
});

test("time to detect is the median of incident creation minus the failure's end, over the window", async () => {
  const h = engine();
  const incident = (id: string, since: string, createdAt: string) => h.state.store.set(`ext/incidents/${id}`, { value: { id, state: "closed", dagIds: [], runIds: [], tests: [], since, createdAt }, generation: 1 });
  incident("a", "2026-12-01T10:00:00Z", "2026-12-01T10:10:00Z");
  incident("b", "2026-12-01T09:00:00Z", "2026-12-01T09:40:00Z");
  incident("c", "2026-12-01T08:00:00Z", "2026-12-01T08:20:00Z");
  incident("d", "2026-10-01T08:00:00Z", "2026-10-01T09:00:00Z");
  h.state.store.set("ext/incidents/e", { value: { id: "e", state: "open", dagIds: [], runIds: [], tests: [], createdAt: "2026-12-01T08:00:00Z" }, generation: 1 });
  const result = await h.invoke("databot.kpi.timeToDetectP50", { window: "7d", asOf: NOW.toISOString() });
  assert.deepEqual([result.value, result.sampleSize], [20, 3], "10, 20 and 40 minutes; the old incident and the one with no failure time are out");
  const empty = await engine().invoke("databot.kpi.timeToDetectP50", { window: "7d", asOf: NOW.toISOString() });
  assert.equal(empty.value, null);
});

test("findings go to the sink and feed databot.kpi.diagnosisCoverage; the first-seen stamp is the sweep's", async () => {
  const h = engine();
  const asOf = "2026-12-01T13:00:00Z";
  const measure = () => h.invoke("databot.kpi.diagnosisCoverage", { bot: "databot", kpi: "diagnosis_coverage", window: "7d", asOf });
  assert.equal((await measure()).value, null, "no sweep yet");
  h.clock.now = new Date("2026-11-25T00:00:00Z");
  assert.deepEqual((await h.invoke("databot.incidents.sweep", {})).expired, []);
  assert.equal(h.state.store.get("meta/first-seen")!.value, "2026-11-25T00:00:00.000Z");
  h.clock.now = new Date("2026-12-01T12:30:00Z");
  await h.invoke("databot.incidents.sweep", {});
  assert.equal(h.state.store.get("meta/first-seen")!.value, "2026-11-25T00:00:00.000Z", "the stamp is written once");
  await h.invoke("databot.incidents.open", { incidentId: "i-1", dagIds: [PIPELINE], since: "2026-12-01T11:48:00Z" });
  assert.equal((await h.invoke("databot.incidents.close", { incidentId: "i-1", diagnosis: diagnosis([RUN_NEW]) })).ok, true);
  assert.equal(h.findings.length, 1);
  assert.deepEqual([h.findings[0].incidentId, h.findings[0].runIds, h.findings[0].at], ["i-1", [RUN_NEW], "2026-12-01T12:30:00.000Z"]);
  const after = await measure();
  assert.deepEqual([after.value, after.sampleSize, after.asOf], [1, 1, asOf], "the failed run of a watched DAG is covered by the finding");
});

// ---- the incident book and the state port ------------------------------------------------------------------------

test("the incident book lives behind the state port: write-through, with the event after the state", async () => {
  const h = engine();
  const opened = await h.invoke("databot.incidents.open", { incidentId: "20261201-pipeline", dagIds: [PIPELINE] });
  assert.deepEqual([opened.ok, opened.state], [true, "open"]);
  assert.equal(h.emitted.length, 1);
  assert.deepEqual([h.emitted[0]!.event, h.emitted[0]!.payload], ["bot.databot.incident", { incidentId: "20261201-pipeline" }]);
  assert.equal(h.emitted[0]!.stateAtEmit, "pending", "the incident was in the bucket, pending, when the event went out");
  assert.deepEqual((h.state.store.get("ext/incidents/20261201-pipeline")!.value as any).state, "open");
  assert.deepEqual(h.state.log, ["ext/incidents/20261201-pipeline", "ext/incidents/20261201-pipeline"], "each put went through at once");
  assert.deepEqual((await h.invoke("databot.incidents.list", { state: "open" })).incidents.map((incident: any) => incident.id), ["20261201-pipeline"]);
  assert.equal((await h.invoke("databot.incidents.open", { incidentId: "20261201-pipeline" })).ok, false);
  for (const id of ["b", "c"]) await h.invoke("databot.incidents.open", { incidentId: id });
  assert.equal((h.state.store.get("ext/incidents/c")!.value as any).state, "queued");
  assert.equal(h.emitted.length, 2, "two investigations at once");
  const closed = await h.invoke("databot.incidents.close", { incidentId: "20261201-pipeline", diagnosis: diagnosis(["r1"]) });
  assert.deepEqual([closed.ok, closed.started], [true, "c"]);
  assert.equal(h.emitted.length, 3);
});

test("a write that lost a race to another unit is a typed conflict the capability reports", async () => {
  const h = engine();
  h.state.interleave((key) => {
    if (key === "ext/incidents/raced") {
      h.state.interleave(() => undefined);
      h.state.store.set(key, { value: { id: "raced", state: "open", dagIds: [], runIds: [], tests: [], createdAt: "x" }, generation: 7 });
    }
  });
  const result = await h.invoke("databot.incidents.open", { incidentId: "raced" });
  assert.equal(result.ok, false);
  assert.match(result.error, /state conflict on ext\/incidents\/raced/);
  assert.equal(h.emitted.length, 0, "a lost race emits nothing");
  assert.equal((h.state.store.get("ext/incidents/raced")!.value as any).state, "open", "the other unit's row stands");
});

test("portStore reads then writes conditionally on the generation it saw, and create-only for an absent key", async () => {
  const memory = memoryPort();
  const store = lib.portStore(memory.port);
  assert.equal(await store.get("k"), undefined);
  await store.put("k", { a: 1 });
  assert.deepEqual(await store.get("k"), { a: 1 });
  await store.put("k", { a: 2 });
  const other = lib.portStore(memory.port);
  await other.get("k");
  await other.put("k", { a: 3 });
  await assert.rejects(store.put("k", { a: 4 }), (error: any) => error.code === "state-conflict", "this run's last generation is stale");
  assert.deepEqual((await memory.port.get("k"))!.value, { a: 3 });
  assert.deepEqual(await store.list("k"), ["k"]);
  const first = lib.portStore(memory.port);
  const second = lib.portStore(memory.port);
  await first.get("new");
  await second.get("new");
  await first.put("new", 1);
  await assert.rejects(second.put("new", 2), (error: any) => error.name === "StateConflictError", "two creators of one key: the second loses");
  await store.put("never-read", 1);
  await store.put("never-read", 2);
});

test("an unknown capability name is an error from call() and from the provider", async () => {
  const h = engine();
  assert.throws(() => h.instance.call("databot.nothing", {}), /Unknown capability "databot\.nothing"/);
  await assert.rejects(async () => h.instance.capabilityProviders[0].invoke("databot.nothing", {}), /Unknown capability/);
});

// ---- no outside reach --------------------------------------------------------------------------------------------

test("with engine deps the Coder build's http, gcloud and filesystem writes are never reached, and no folder is needed", async () => {
  const calls: string[] = [];
  const h = engine();
  const deps = {
    http: async () => (calls.push("http"), { status: 200, body: "{}" }),
    gcloud: async () => (calls.push("gcloud"), "token"),
    now: () => NOW,
  };
  const fixture = zygstinctAirflow();
  const storage = zygstinctBigQuery();
  const engineDeps = {
    bigquery: storage.bigquery,
    tableMetadata: zygstinctTables().tableMetadata,
    airflow: async (_method: "GET", p: string) => fixture.respond(p),
    state: h.state.port,
    findings: { append: () => undefined, read: () => [] },
    emit: async () => undefined,
  };
  const written: string[] = [];
  const fsModule = createRequire(import.meta.url)("node:fs") as typeof fs;
  const spied = ["writeFileSync", "appendFileSync", "mkdirSync", "renameSync", "rmSync", "unlinkSync", "createWriteStream", "cpSync"] as const;
  const originals = new Map<string, unknown>();
  for (const name of spied) {
    originals.set(name, (fsModule as any)[name]);
    (fsModule as any)[name] = (...args: unknown[]) => {
      written.push(`${name}:${String(args[0])}`);
      throw new Error(`databot (engine build) wrote ${name}`);
    };
  }
  try {
    const instance = createDatabot({}, deps, engineDeps);
    for (const name of engineBundle.CAPABILITY_NAMES) {
      const input =
        name === "databot.incidents.open" ? { incidentId: "x" }
        : name === "databot.incidents.close" ? { incidentId: "x", diagnosis: diagnosis(["r"]) }
        : name === "databot.bq.query" ? { sql: "SELECT 1 FROM t" }
        : name.includes("dagRuns") ? { dagId: PIPELINE }
        : name.includes("taskLog") ? { dagId: PIPELINE, runId: RUN_NEW, taskId: "t" }
        : name.includes("taskInstances") ? { dagId: PIPELINE, runId: RUN_NEW }
        : name === "databot.bq.tables" ? { dataset: rawDataset(BRAND_A) }
        : name.includes("xcom") ? { dagId: PIPELINE, runId: RUN_NEW, taskId: "dbt_build" }
        : {};
      await instance.call(name, input);
    }
  } finally {
    for (const name of spied) (fsModule as any)[name] = originals.get(name);
  }
  assert.deepEqual(calls, [], "no http or gcloud");
  assert.deepEqual(written, [], "no filesystem write");
  assert.throws(() => createDatabot({}, deps), /stateDir and outDir/, "without engine deps the Coder build still needs its folders");
});

// ---- the exports -------------------------------------------------------------------------------------------------

test("dist/engine.cjs loads with require, exports its parts and imports nothing but Node built-ins", () => {
  for (const name of ["createDatabot", "createEngineDatabot", "CAPABILITY_NAMES", "CAPABILITY_DESCRIPTORS", "STATE_WRITERS", "HOST_SURFACE", "CONSOLIDATOR", "ZYGSTINCT", "watchConfig", "BOT_MANIFEST", "PROMPTS", "TASKS", "ENGINE_NAMES", "lib"]) {
    assert.ok(name in engineBundle, `${name} is exported`);
  }
  assert.equal(typeof createEngineDatabot, "function");
  const text = fs.readFileSync(enginePath, "utf8");
  const required = [...text.matchAll(/\brequire\(\s*["']([^"']+)["']\s*\)/g)].map((match) => match[1]!.replace(/^node:/, ""));
  assert.deepEqual(required.filter((name) => !builtinModules.includes(name)), []);
  assert.ok(!required.includes("https") && !required.includes("child_process"), "the engine build never reaches the network or gcloud");
  for (const measure of ["dagSuccessRate", "dbtTestedShare", "brandFreshnessOkShare", "brandPipelineCoverage", "diagnosisCoverage", "timeToDetectP50"]) {
    assert.equal(typeof engineBundle.lib[measure], "function", `lib.${measure} is a measure function`);
  }
  assert.ok(engineBundle.lib.NotGrantedError && engineBundle.lib.StateConflictError && engineBundle.lib.portStore);
});

test("the descriptors list every capability with its risk, and the state writers are the medium ones", () => {
  const descriptors = engineBundle.CAPABILITY_DESCRIPTORS;
  assert.deepEqual(descriptors.map((descriptor: any) => descriptor.name).sort(), [...engineBundle.CAPABILITY_NAMES].sort());
  const medium = descriptors.filter((descriptor: any) => descriptor.risk === "medium").map((descriptor: any) => descriptor.name).sort();
  assert.deepEqual(medium, [...engineBundle.STATE_WRITERS].sort());
  for (const descriptor of descriptors) {
    assert.ok(descriptor.title && descriptor.description, descriptor.name);
    assert.equal(descriptor.outputSchema.additionalProperties, false, descriptor.name);
    assert.equal(descriptor.inputSchema.type, "object", descriptor.name);
  }
  const bq = descriptors.find((descriptor: any) => descriptor.name === "databot.bq.query");
  assert.match(bq.description, /zyg-ecom-zygstinct/);
  assert.match(bq.description, /TABLE_STORAGE/);
});

test("the manifest export carries the bot, its agents, its routines and the six KPIs, each measured by a capability", () => {
  const manifest = engineBundle.BOT_MANIFEST;
  assert.deepEqual(manifest.bots.map((bot: any) => bot.id), ["databot"]);
  assert.deepEqual(manifest.agents.map((agent: any) => agent.id).sort(), ["chat", "investigator", "watcher"]);
  assert.deepEqual(Object.keys(manifest.routines).sort(), ["routines/investigate.yaml", "routines/watch.yaml"]);
  assert.match(manifest.routines["routines/investigate.yaml"], /bot\.databot\.incident/);
  assert.deepEqual(Object.keys(engineBundle.PROMPTS).sort(), ["prompts/chat.md", "prompts/investigator.md", "prompts/watcher.md"]);
  assert.deepEqual(Object.keys(engineBundle.TASKS).sort(), ["tasks/chat.md", "tasks/investigator.md", "tasks/watcher.md"]);
  const kpis = manifest.bots[0].kpis;
  assert.deepEqual(kpis.map((kpi: any) => kpi.id), ["diagnosis_coverage", "dag_success_rate_24h", "dbt_tested_share", "brand_freshness_ok_share", "brand_pipeline_coverage_24h", "time_to_detect_p50"]);
  for (const kpi of kpis) assert.ok(engineBundle.CAPABILITY_NAMES.includes(kpi.measure.capability), kpi.id);
  assert.equal(kpis.filter((kpi: any) => kpi.primary).length, 1);
});

test("the consolidator's prompt and task ship as strings and call only the memory names the engine serves", () => {
  const { prompt, task } = engineBundle.CONSOLIDATOR;
  assert.equal(prompt, fs.readFileSync(path.join(extension, "..", "bot-kit", "prompts", "consolidator.md"), "utf8"));
  assert.equal(task, fs.readFileSync(path.join(extension, "..", "bot-kit", "tasks", "consolidator.md"), "utf8"));
  const names = new Set<string>(engineBundle.ENGINE_NAMES.sessions);
  for (const name of `${prompt}\n${task}`.match(NAME) ?? []) assert.ok(names.has(name), `the consolidator calls ${name}, which nothing serves`);
  assert.match(prompt, /marshal\.bots\.memory\.list/);
  assert.match(prompt, /marshal\.bots\.memory\.apply/);
});

const NAME = /(?<![A-Za-z0-9_.])(?:databot|marshal|knowledge|agents|runtime)\.[A-Za-z][A-Za-z0-9]*(?:\.[A-Za-z][A-Za-z0-9]*)*/g;

test("the engine's own readers are for EngineDeps only: no prompt, task or session name lists agents.bigquery.query or agents.airflow.read", () => {
  const { sessions, engineDeps, brainTools } = engineBundle.ENGINE_NAMES;
  assert.deepEqual([...engineDeps].sort(), ["agents.airflow.read", "agents.bigquery.query"]);
  assert.equal("bridge" in engineBundle.ENGINE_NAMES, false, "the one list that served both is gone");
  assert.ok(sessions.every((name: string) => name.startsWith("marshal.bots.")), "sessions are served marshal.bots.* names only");
  assert.deepEqual([...sessions].sort(), engineBundle.HOST_SURFACE.map((descriptor: any) => descriptor.name).sort(), "each served name has a descriptor, and no descriptor lacks a served name");
  assert.deepEqual(brainTools.filter((name: string) => engineDeps.includes(name)), []);
  const texts = [...Object.values(engineBundle.PROMPTS), ...Object.values(engineBundle.TASKS), engineBundle.CONSOLIDATOR.prompt, engineBundle.CONSOLIDATOR.task].join("\n");
  for (const name of engineDeps) assert.equal(texts.includes(name), false, `${name} is never named to a session`);
});

test("the engine prompts and tasks call only names the engine serves or typed Brain tools", () => {
  const served = new Set<string>([...engineBundle.CAPABILITY_NAMES, ...engineBundle.ENGINE_NAMES.sessions]);
  const brain = new Set<string>(engineBundle.ENGINE_NAMES.brainTools);
  assert.deepEqual([...brain].sort(), ["feedback", "impact", "path", "refine", "schema", "search", "traverse"]);
  const texts = { ...engineBundle.PROMPTS, ...engineBundle.TASKS } as Record<string, string>;
  for (const [file, text] of Object.entries(texts)) {
    assert.doesNotMatch(text, /marshal\.tool\./, `${file} has no desktop tool name`);
    assert.doesNotMatch(text, /knowledge\./, `${file} has no knowledge.* name`);
    for (const name of text.match(NAME) ?? []) assert.ok(served.has(name), `${file} calls ${name}, which nothing serves`);
    for (const tool of text.match(/`([a-z]+)`(?= tool| and `[a-z]+` tools)/g) ?? []) assert.ok(brain.has(tool.replaceAll("`", "")), `${file}: ${tool} is not a Brain tool`);
  }
  assert.ok(Object.values(texts).join("\n").includes("`search`"), "the Brain's search tool is named");
  for (const name of ["marshal.bots.memory.write", "marshal.bots.state.get", "marshal.bots.state.put", "marshal.bots.channel.post", "marshal.bots.slack.reply"]) assert.ok(served.has(name), name);
  assert.doesNotMatch(engineBundle.PROMPTS["prompts/chat.md"], /marshal\.bots\.memory/, "chat has no memory name: its memory is the opening block and the Brain's search");
  assert.doesNotMatch(engineBundle.PROMPTS["prompts/chat.md"], /marshal\.bots\.memory\.list/);
  assert.match(engineBundle.PROMPTS["prompts/chat.md"], /Brain's `search` tool for what you learned before/);
});

test("the source prompt files stay as the Coder host runs them, and the rewrite table fails on a file that drifted", async () => {
  const source = (file: string) => fs.readFileSync(path.join(extension, file), "utf8");
  for (const file of ["prompts/watcher.md", "prompts/investigator.md", "prompts/chat.md"]) {
    assert.notEqual(source(file), engineBundle.PROMPTS[file], `${file} is rewritten for the engine`);
  }
  assert.match(source("prompts/watcher.md"), /marshal\.tool\.remember/);
  assert.match(source("prompts/investigator.md"), /marshal\.tool\.askUser/);
  assert.match(source("prompts/chat.md"), /marshal\.tool\.recall/);
  const table: any = await import(pathToFileURL(path.join(extension, "engine-prompts.mjs")).href);
  assert.equal(table.engineText("prompts/chat.md", source("prompts/chat.md")), engineBundle.PROMPTS["prompts/chat.md"]);
  assert.throws(() => table.engineText("prompts/chat.md", "a chat prompt that was edited and no longer matches"), /0 matches/);
  assert.throws(() => table.engineText("prompts/other.md", ""), /no rewrite table/);
  assert.match(engineBundle.PROMPTS["prompts/investigator.md"], /marshal\.bots\.memory\.write \{fact, category: "context", links\}/);
  assert.match(engineBundle.PROMPTS["prompts/watcher.md"], /`decision` field/);
});

// ---- the host surface --------------------------------------------------------------------------------------------

/** The `{...}` of every example call of `name` in the prompts: an inline code span like `marshal.bots.state.put {key: "watch/last", value: {...}}`. */
function examplesOf(text: string, name: string): { key: string; value?: string }[][] {
  const out: { key: string; value?: string }[][] = [];
  for (let from = text.indexOf(`${name} {`); from >= 0; from = text.indexOf(`${name} {`, from + 1)) {
    const close = text.indexOf("`", from);
    const span = text.slice(from + name.length + 1, close < 0 ? undefined : close);
    const inner = span.slice(1, span.lastIndexOf("}"));
    const entries: string[] = [];
    let depth = 0;
    let quoted = false;
    let current = "";
    for (const char of inner) {
      if (char === '"') quoted = !quoted;
      if (!quoted && (char === "{" || char === "[")) depth += 1;
      if (!quoted && (char === "}" || char === "]")) depth -= 1;
      if (!quoted && depth === 0 && char === ",") {
        entries.push(current);
        current = "";
      } else current += char;
    }
    if (current.trim()) entries.push(current);
    out.push(
      entries.map((entry) => {
        const at = entry.indexOf(":");
        return at < 0 ? { key: entry.trim() } : { key: entry.slice(0, at).trim(), value: entry.slice(at + 1).trim() };
      }),
    );
  }
  return out;
}

/** What an example call can be checked against: its keys, and the literal string values that carry no placeholder. */
function problemsOf(example: { key: string; value?: string }[], schema: any): string[] {
  const problems: string[] = [];
  const properties = schema.properties ?? {};
  for (const { key, value } of example) {
    if (!(key in properties)) {
      problems.push(`${key} is not an input`);
      continue;
    }
    const literal = value && /^"[^"<>]*"$/.test(value) ? JSON.parse(value) : undefined;
    if (literal === undefined) continue;
    const property = properties[key];
    if (property.enum && !property.enum.includes(literal)) problems.push(`${key}: ${literal} is not one of ${property.enum.join(", ")}`);
    if (property.pattern && !new RegExp(property.pattern).test(literal)) problems.push(`${key}: ${literal} does not match ${property.pattern}`);
    if (property.maxLength && literal.length > property.maxLength) problems.push(`${key} is too long`);
  }
  for (const required of schema.required ?? []) if (!example.some((entry) => entry.key === required)) problems.push(`${required} is missing`);
  return problems;
}

test("HOST_SURFACE describes every host name the prompts call, and every example call in the prompts validates against it", () => {
  const surface: any[] = engineBundle.HOST_SURFACE;
  const byName = new Map(surface.map((descriptor) => [descriptor.name, descriptor]));
  const texts = { ...engineBundle.PROMPTS, ...engineBundle.TASKS } as Record<string, string>;
  const all = [...Object.values(texts), engineBundle.CONSOLIDATOR.prompt, engineBundle.CONSOLIDATOR.task].join("\n");
  const called = [...new Set(all.match(NAME) ?? [])].filter((name) => name.startsWith("marshal.bots."));
  assert.deepEqual(called.sort(), [...byName.keys()].sort(), "a descriptor for each host name the prompts call, and no other");
  for (const name of byName.keys()) assert.ok(engineBundle.ENGINE_NAMES.sessions.includes(name), `${name} is on the served list`);
  assert.deepEqual(byName.get("marshal.bots.memory.list").roles, ["consolidator"]);
  assert.deepEqual([byName.get("marshal.bots.memory.apply").roles, byName.get("marshal.bots.memory.apply").risk], [["consolidator"], "medium"]);
  assert.deepEqual(byName.get("marshal.bots.memory.apply").inputSchema.required, ["plan"]);
  for (const descriptor of surface) {
    assert.ok(descriptor.title && descriptor.description, descriptor.name);
    assert.ok(["low", "medium"].includes(descriptor.risk), descriptor.name);
    assert.ok(descriptor.roles.length >= 1 && descriptor.roles.every((role: string) => ["work", "chat", "consolidator"].includes(role)), descriptor.name);
    assert.equal(descriptor.inputSchema.type, "object");
    assert.equal(descriptor.inputSchema.additionalProperties, false, descriptor.name);
    assert.equal(descriptor.outputSchema.additionalProperties, false, descriptor.name);
  }
  const seen: Record<string, number> = {};
  for (const [file, text] of Object.entries(texts)) {
    for (const name of byName.keys()) {
      for (const example of examplesOf(text, name)) {
        seen[name] = (seen[name] ?? 0) + 1;
        assert.deepEqual(problemsOf(example, byName.get(name).inputSchema), [], `${file}: ${name} ${JSON.stringify(example)}`);
      }
    }
  }
  assert.deepEqual(Object.fromEntries(Object.entries(seen).sort()), { "marshal.bots.channel.post": 2, "marshal.bots.memory.write": 2, "marshal.bots.slack.reply": 1, "marshal.bots.state.get": 2, "marshal.bots.state.put": 1 }, "the extractor found every example");
  // The checker rejects what it should: the old category, an unknown key, a missing required key.
  const write = byName.get("marshal.bots.memory.write").inputSchema;
  assert.deepEqual(problemsOf([{ key: "fact" }, { key: "category", value: '"gotcha"' }, { key: "links" }], write), ["category: gotcha is not one of context, fact"]);
  assert.deepEqual(problemsOf([{ key: "fact" }, { key: "home", value: '"workspace"' }, { key: "links" }], write), ["home is not an input"]);
  assert.deepEqual(problemsOf([{ key: "fact" }], write), ["links is missing"]);
});

test("marshal.bots.memory.write is {fact, category, links 1..MAX_LINKS}, medium, work only; chat has no memory name", () => {
  const surface: any[] = engineBundle.HOST_SURFACE;
  const write = surface.find((descriptor) => descriptor.name === "marshal.bots.memory.write");
  assert.equal(write.risk, "medium");
  assert.deepEqual(write.roles, ["work"]);
  assert.equal(write.inputSchema.properties.fact.maxLength, MAX_FACT_CHARS, "the fact limit is the kit's");
  assert.equal(write.inputSchema.properties.links.maxItems, MAX_LINKS);
  assert.equal(write.inputSchema.properties.links.minItems, 1);
  assert.deepEqual(write.inputSchema.required, ["fact", "links"]);
  assert.deepEqual(write.inputSchema.properties.category.enum, ["context", "fact"], "categories the slice route accepts from a bot (src/memory.ts MEMORY_CATEGORIES minus preference and decision)");
  assert.deepEqual(write.outputSchema.properties.tier.enum, ["episode"]);
  for (const descriptor of surface) if (descriptor.roles.includes("chat")) assert.ok(!descriptor.name.startsWith("marshal.bots.memory"), descriptor.name);
  const reply = surface.find((descriptor) => descriptor.name === "marshal.bots.slack.reply");
  assert.deepEqual(reply.roles, ["chat"]);
  assert.deepEqual(surface.find((descriptor) => descriptor.name === "marshal.bots.channel.post").roles, ["work"]);
  assert.equal(surface.find((descriptor) => descriptor.name === "marshal.bots.state.put").description.includes("ext/"), true, "state.put says it refuses ext/ and kit/ keys");
});

// ---- zygstinct, as configuration ---------------------------------------------------------------------------------

test("the defaults are zygstinct's, checked against the DAG fixture; nothing in the build names zyg's project, dataset or DAGs", () => {
  const zs = engineBundle.ZYGSTINCT;
  assert.equal(zs.project, "zyg-ecom-zygstinct");
  assert.deepEqual(zs.composer, { environment: "zyg-ecom-zygstinct-airflow", location: "us-central1" });
  assert.deepEqual([...zs.dags].sort(), DAG_FIXTURE.dags.map((dag) => dag.dagId).sort(), `the DAG list is the fixture's (zygstinct main ${DAG_FIXTURE.commit})`);
  assert.equal(zs.dags.length, 14);
  assert.deepEqual(zs.datasets, [], "no row read by default: the service account has no dataViewer, so no dbt_int_customers or entities on any default list");
  assert.deepEqual(zs.families.marts, ["zyg_layer", "zyg_analytics"]);
  assert.ok(zs.dags.includes(zs.pipeline.dagId) && zs.dags.includes(zs.pipeline.testsDagId));
  const wrong = /zyg-ecom-prod|infra_pipeline_tables|dbt_hourly_test_results|_scheduled_prod|pipeline_e2e|zyg-ecom-prod-airflow/;
  const sources = fs.readdirSync(path.join(extension, "src")).map((file) => fs.readFileSync(path.join(extension, "src", file), "utf8"));
  for (const text of [...sources, fs.readFileSync(enginePath, "utf8"), JSON.stringify(engineBundle.BOT_MANIFEST), JSON.stringify(engineBundle.PROMPTS), JSON.stringify(engineBundle.TASKS)]) assert.doesNotMatch(text, wrong);
  assert.deepEqual(engineBundle.watchConfig(undefined), zs);
});

test("a bot's configuration replaces any part of the defaults, and a malformed part is refused", async () => {
  const other = engine({
    watch: { project: "acme-data", dags: ["orders_daily"], datasets: ["marts"], composer: { environment: "acme-airflow", location: "europe-west1" } },
    bigquery: (_sql, dryRun) => ({ rows: [{ n: 1 }], bytes: 5, referencedTables: [table("marts", "orders", "acme-data")], statementType: "SELECT" }),
  });
  assert.equal((await other.invoke("databot.bq.query", { sql: "SELECT 1 FROM t" })).ok, true, "the configured project and dataset are the allow-list");
  const refused = engine({ watch: { project: "acme-data", datasets: ["marts"] }, bigquery: () => ({ rows: [], bytes: 5, referencedTables: [table("zyg_layer", "orders")], statementType: "SELECT" }) });
  assert.match((await refused.invoke("databot.bq.query", { sql: "SELECT 1 FROM t" })).refused, /outside project acme-data/);
  const dags = engine({ watch: { dags: ["orders_daily"] } });
  const snapshot = await dags.invoke("databot.signals.snapshot", {});
  assert.equal(snapshot.watching.dags, 0, "none of the configured DAGs is unpaused in this Airflow");
  assert.throws(() => engineBundle.watchConfig({ dags: "all" }), /dags must be a list/);
  assert.throws(() => engineBundle.watchConfig({ cadence: { raw: 0 } }), /cadence\.raw/);
  assert.throws(() => engineBundle.watchConfig({ project: "bad project" }), /project must be a name/);
});
