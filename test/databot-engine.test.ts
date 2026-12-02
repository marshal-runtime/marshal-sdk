import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import { builtinModules, createRequire } from "node:module";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

// The zyg-agents build of databot (`dist/engine.cjs`): every outside read and every write goes through EngineDeps, so
// these tests run it against fakes and show that http and gcloud are never touched.
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const extension = path.join(root, "extensions", "databot");
const enginePath = path.join(extension, "out", "package", "dist", "engine.cjs");
if (!fs.existsSync(enginePath)) execFileSync(process.execPath, [path.join(extension, "build.mjs")], { stdio: "inherit" });
const engineBundle: any = createRequire(import.meta.url)(enginePath);
const { createEngineDatabot, createDatabot, lib } = engineBundle;

const NOW = new Date("2026-12-01T12:00:00.000Z");
const table = (datasetId: string, tableId: string, projectId = "zyg-ecom-prod") => ({ projectId, datasetId, tableId });
const DBT = table("infra_pipeline_tables", "dbt_hourly_test_results");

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
  airflow: { method: string; path: string; body?: any; accept?: string }[];
  findings: any[];
  emitted: { event: string; payload: any; stateAtEmit?: string }[];
  clock: { now: Date };
}

function engine(options: { bigquery?: (sql: string, dryRun: boolean) => any; airflow?: (call: { method: string; path: string; body?: any }) => { status?: number; body?: unknown } | Error; state?: ReturnType<typeof memoryPort> } = {}): Harness {
  const state = options.state ?? memoryPort();
  const bq: Harness["bq"] = [];
  const airflow: Harness["airflow"] = [];
  const findings: any[] = [];
  const emitted: Harness["emitted"] = [];
  const clock = { now: NOW };
  const deps = {
    bigquery: async (sql: string, o: { dryRun: boolean }) => {
      bq.push({ sql, dryRun: o.dryRun });
      return (options.bigquery ?? ((_sql: string, dryRun: boolean) => (dryRun ? { rows: [], bytes: 1000, referencedTables: [DBT] } : { rows: [{ status: "pass", n: "9" }, { status: "fail", n: "1" }], bytes: 1000 })))(sql, o.dryRun);
    },
    airflow: async (method: "GET" | "POST", p: string, body?: any, o?: { accept?: string }) => {
      airflow.push({ method, path: p, ...(body !== undefined ? { body } : {}), ...(o?.accept ? { accept: o.accept } : {}) });
      const answer: { status?: number; body?: unknown } | Error = (options.airflow ?? (() => ({ body: { dag_runs: [], total_entries: 0 } })))({ method, path: p, body });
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
  const instance = createEngineDatabot(deps);
  const provider = instance.capabilityProviders[0];
  return { invoke: async (name, input = {}) => (await provider.invoke(name, input)).output, instance, state, bq, airflow, findings, emitted, clock };
}

const diagnosis = (runIds: string[]) => ({ summary: "load job failed", rootCause: "quota exceeded", evidence: [{ kind: "log", ref: "d/r/t/try1" }], fix: "raise the quota", confidence: "high", runIds });

test("databot.bq.query in the engine build maps the rows and keeps the table gate, dry run first", async () => {
  const h = engine();
  const result = await h.invoke("databot.bq.query", { sql: "SELECT status, COUNT(*) n FROM `zyg-ecom-prod.infra_pipeline_tables.dbt_hourly_test_results` GROUP BY status" });
  assert.equal(result.ok, true);
  assert.deepEqual([result.rowCount, result.bytesProcessed], [2, 1000]);
  assert.deepEqual(JSON.parse(result.untrusted.text), [{ status: "pass", n: "9" }, { status: "fail", n: "1" }]);
  assert.deepEqual(h.bq.map((call) => call.dryRun), [true, false], "the dry run, then the read");

  const outside = engine({ bigquery: (_sql, dryRun) => ({ rows: [], bytes: 10, referencedTables: [table("analytics", "orders")] }) });
  const refused = await outside.invoke("databot.bq.query", { sql: "SELECT 1 FROM x" });
  assert.equal(refused.ok, false);
  assert.match(refused.refused, /not on the allow-list/);
  assert.deepEqual(outside.bq.map((call) => call.dryRun), [true], "a refused dry run never reads");

  const empty = await engine({ bigquery: () => ({ rows: [], bytes: 1 }) }).invoke("databot.bq.query", { sql: "SELECT 1" });
  assert.match(empty.refused, /references no tables/);
  const over = await engine({ bigquery: () => ({ rows: [], bytes: lib.MAX_BYTES + 1, referencedTables: [DBT] }) }).invoke("databot.bq.query", { sql: "SELECT 1 FROM t" });
  assert.match(over.refused, /over the limit/);
  const external = await h.invoke("databot.bq.query", { sql: "SELECT * FROM EXTERNAL_QUERY('c', 'x')" });
  assert.match(external.refused, /EXTERNAL_QUERY/);
  assert.equal(h.bq.length, 2, "an early refusal calls nothing");
});

test("the engine build drops the region INFORMATION_SCHEMA views and keeps the dataset's own", async () => {
  const region = engine({ bigquery: () => ({ rows: [], bytes: 5, referencedTables: [table("region-us", "INFORMATION_SCHEMA.TABLES")] }) });
  assert.match((await region.invoke("databot.bq.query", { sql: "SELECT 1 FROM t" })).refused, /region-us|not allowed/);
  const own = engine({ bigquery: (_sql, dryRun) => ({ rows: dryRun ? [] : [{ column_name: "a" }], bytes: 5, referencedTables: [table("infra_pipeline_tables", "INFORMATION_SCHEMA.COLUMNS")] }) });
  assert.equal((await own.invoke("databot.bq.query", { sql: "SELECT 1 FROM t" })).ok, true);
  assert.equal(lib.gateDryRun({ statistics: { query: { statementType: "SELECT", referencedTables: [table("region-us", "INFORMATION_SCHEMA.TABLES")], totalBytesProcessed: "1" } } }).ok, true, "the host build still allows them");
});

test("a failing BigQuery reader is a refusal with the error text, not a crash", async () => {
  const h = engine({ bigquery: () => Promise.reject(new Error("dry run failed: BigQuery HTTP 403: Access Denied")) });
  const result = await h.invoke("databot.bq.query", { sql: "SELECT 1 FROM t" });
  assert.equal(result.ok, false);
  assert.match(result.refused, /403/);
});

test("Airflow reads pass through the engine reader: a GET, a list POST and the log with its Accept header", async () => {
  const h = engine({
    bigquery: (_sql, dryRun) => ({ rows: [], bytes: 10, ...(dryRun ? { referencedTables: [DBT] } : {}) }),
    airflow: ({ method, path: p }) => {
      if (p.includes("/logs/")) return { body: "log line 1\nTHE-END" };
      if (method === "GET") return { body: { dag_runs: [{ dag_run_id: "r1", state: "failed", start_date: "s", end_date: "e", run_type: "scheduled" }] } };
      return { body: { dag_runs: [], total_entries: 0 } };
    },
  });
  const runs = await h.invoke("databot.airflow.dagRuns", { dagId: "orders_scheduled_prod", limit: 5 });
  assert.equal(runs.ok, true);
  assert.deepEqual(h.airflow[0], { method: "GET", path: "/api/v1/dags/orders_scheduled_prod/dagRuns?limit=5&order_by=-start_date" });
  assert.equal(JSON.parse(runs.untrusted.text)[0].runId, "r1");

  const log = await h.invoke("databot.airflow.taskLog", { dagId: "d_scheduled_prod", runId: "scheduled__2026-12-01T00:00:00+00:00", taskId: "load", tryNumber: 2 });
  assert.equal(log.ok, true);
  assert.ok(log.untrusted.text.endsWith("THE-END"));
  assert.equal(h.airflow.at(-1)!.accept, "text/plain");
  assert.match(h.airflow.at(-1)!.path, /\/logs\/2$/);

  const wrapped = engine({ airflow: () => ({ body: { content: "from the JSON form", continuation_token: "x" } }) });
  assert.equal((await wrapped.invoke("databot.airflow.taskLog", { dagId: "d_scheduled_prod", runId: "r", taskId: "t" })).untrusted.text, "from the JSON form");

  const snapshot = await h.invoke("databot.signals.snapshot", { hours: 24 });
  assert.equal(snapshot.ok, true, JSON.stringify(snapshot));
  const posts = h.airflow.filter((call) => call.method === "POST").map((call) => call.path);
  assert.ok(posts.includes("/api/v1/dags/~/dagRuns/list"));
  assert.ok(posts.includes("/api/v1/dags/~/dagRuns/~/taskInstances/list"));
  assert.ok(h.airflow.some((call) => call.method === "GET" && call.path.startsWith("/api/v1/importErrors")));
  assert.equal(h.airflow.find((call) => call.method === "POST")!.body.states[0], "failed");
});

test("a not-granted Airflow reader keeps the dbt signals and says what it could not read", async () => {
  const dbtRows = (dryRun: boolean) => (dryRun ? { rows: [], bytes: 10, referencedTables: [DBT] } : { rows: [{ test_unique_id: "test.x", test_name: "x", tested_node: "m", pipeline: "p", status: "fail", failures: "3", message: "bad", run_hour_epoch: "1796119200" }], bytes: 10 });
  for (const denial of [{ status: 403, body: { message: "forbidden" } }, new lib.NotGrantedError()]) {
    const h = engine({ airflow: () => denial as any, bigquery: (_sql, dryRun) => dbtRows(dryRun) });
    const result = await h.invoke("databot.signals.snapshot", { hours: 24 });
    assert.equal(result.ok, true);
    assert.deepEqual(result.airflow, { refused: "not-granted" });
    const signals = JSON.parse(result.untrusted.text);
    assert.deepEqual(signals.map((signal: any) => signal.kind), ["dbt_test"], "the dbt part still ran");
    assert.equal(result.redCount, 1);
    assert.equal(result.fingerprint, lib.fingerprintOf(signals.map((signal: any) => signal.id)));
  }
  const granted = engine({ bigquery: (_sql, dryRun) => dbtRows(dryRun) });
  assert.equal("airflow" in (await granted.invoke("databot.signals.snapshot", {})), false, "a granted login has no refusal note");
  const other = engine({ airflow: () => ({ status: 500, body: "boom" }) });
  const failed = await other.invoke("databot.signals.snapshot", {});
  assert.equal(failed.ok, false, "any other Airflow failure is still an error");
  assert.match(failed.error, /500/);
  const kpi = await engine({ airflow: () => ({ status: 403, body: "" }) }).invoke("databot.kpi.e2eSuccess", { window: "7d" });
  assert.equal(kpi.value, null);
  assert.match(kpi.error, /Airflow grant/);
});

test("the incident book lives behind the state port: write-through, with the event after the state", async () => {
  const h = engine();
  const opened = await h.invoke("databot.incidents.open", { incidentId: "20261201-orders", dagIds: ["orders_scheduled_prod"] });
  assert.deepEqual([opened.ok, opened.state], [true, "open"]);
  assert.equal(h.emitted.length, 1);
  assert.deepEqual([h.emitted[0]!.event, h.emitted[0]!.payload], ["bot.databot.incident", { incidentId: "20261201-orders" }]);
  assert.equal(h.emitted[0]!.stateAtEmit, "pending", "the incident was in the bucket, pending, when the event went out");
  assert.deepEqual((h.state.store.get("ext/incidents/20261201-orders")!.value as any).state, "open");
  assert.deepEqual(h.state.log, ["ext/incidents/20261201-orders", "ext/incidents/20261201-orders"], "each put went through at once");
  assert.deepEqual((await h.invoke("databot.incidents.list", { state: "open" })).incidents.map((incident: any) => incident.id), ["20261201-orders"]);
  assert.equal((await h.invoke("databot.incidents.open", { incidentId: "20261201-orders" })).ok, false);
  for (const id of ["b", "c"]) await h.invoke("databot.incidents.open", { incidentId: id });
  assert.equal((h.state.store.get("ext/incidents/c")!.value as any).state, "queued");
  assert.equal(h.emitted.length, 2, "two investigations at once");
  const closed = await h.invoke("databot.incidents.close", { incidentId: "20261201-orders", diagnosis: diagnosis(["r1"]) });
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

test("findings go to the sink and feed databot.kpi.diagnosisCoverage; the first-seen stamp is the sweep's", async () => {
  const h = engine({
    airflow: () => ({ body: { dag_runs: [{ dag_id: "a_scheduled_prod", dag_run_id: "a1", state: "failed", end_date: "2026-11-30T01:00:00Z" }, { dag_id: "other_dag", dag_run_id: "o1", state: "failed", end_date: "2026-11-30T01:00:00Z" }], total_entries: 2 } }),
  });
  const asOf = "2026-12-01T00:00:00Z";
  const measure = () => h.invoke("databot.kpi.diagnosisCoverage", { bot: "databot", kpi: "diagnosis_coverage_7d", window: "7d", asOf });
  assert.equal((await measure()).value, null, "no sweep yet");
  h.clock.now = new Date("2026-11-25T00:00:00Z");
  assert.deepEqual((await h.invoke("databot.incidents.sweep", {})).expired, []);
  assert.equal(h.state.store.get("meta/first-seen")!.value, "2026-11-25T00:00:00.000Z");
  h.clock.now = new Date("2026-11-30T02:00:00Z");
  await h.invoke("databot.incidents.sweep", {});
  assert.equal(h.state.store.get("meta/first-seen")!.value, "2026-11-25T00:00:00.000Z", "the stamp is written once");
  await h.invoke("databot.incidents.open", { incidentId: "i-1", dagIds: ["a_scheduled_prod"] });
  assert.equal((await h.invoke("databot.incidents.close", { incidentId: "i-1", diagnosis: diagnosis(["a1"]) })).ok, true);
  assert.equal(h.findings.length, 1);
  assert.deepEqual([h.findings[0].incidentId, h.findings[0].runIds, h.findings[0].at], ["i-1", ["a1"], "2026-11-30T02:00:00.000Z"]);
  const after = await measure();
  assert.deepEqual([after.value, after.sampleSize, after.asOf], [1, 1, asOf]);
});

test("with engine deps the Coder build's http and gcloud are never called, and no folder is needed", async () => {
  const calls: string[] = [];
  const h = engine({ airflow: () => ({ body: { dag_runs: [], total_entries: 0, import_errors: [], dags: [] } }) });
  // The same capabilities through the low-level constructor, with fakes that record any use of http or gcloud.
  const deps = {
    http: async () => (calls.push("http"), { status: 200, body: "{}" }),
    gcloud: async () => (calls.push("gcloud"), "token"),
    now: () => NOW,
  };
  const engineDeps = { bigquery: async (_sql: string, o: { dryRun: boolean }) => ({ rows: [], bytes: 1, referencedTables: o.dryRun ? [DBT] : undefined }), airflow: async () => ({ status: 200, body: JSON.stringify({ dag_runs: [], total_entries: 0, import_errors: [], dags: [] }) }), state: h.state.port, findings: { append: () => undefined, read: () => [] }, emit: async () => undefined };
  const instance = createDatabot({}, deps, engineDeps);
  for (const name of engineBundle.CAPABILITY_NAMES) {
    const input = name === "databot.incidents.open" ? { incidentId: "x" } : name === "databot.incidents.close" ? { incidentId: "x", diagnosis: diagnosis(["r"]) } : name === "databot.bq.query" ? { sql: "SELECT 1 FROM t" } : name.includes("dagRuns") ? { dagId: "d" } : name.includes("taskLog") ? { dagId: "d", runId: "r", taskId: "t" } : {};
    await instance.call(name, input).catch(() => undefined);
  }
  assert.deepEqual(calls, []);
  const out = fs.readdirSync(path.join(root, "extensions", "databot", "out", "package", "dist"));
  assert.ok(out.includes("engine.cjs"));
  assert.throws(() => createDatabot({}, deps), /stateDir and outDir/, "without engine deps the Coder build still needs its folders");
});

test("dist/engine.cjs loads with require, exports its parts and imports nothing but Node built-ins", () => {
  for (const name of ["createDatabot", "createEngineDatabot", "CAPABILITY_NAMES", "CAPABILITY_DESCRIPTORS", "STATE_WRITERS", "BOT_MANIFEST", "PROMPTS", "TASKS", "ENGINE_NAMES", "lib"]) {
    assert.ok(name in engineBundle, `${name} is exported`);
  }
  assert.equal(typeof createEngineDatabot, "function");
  const text = fs.readFileSync(enginePath, "utf8");
  const required = [...text.matchAll(/\brequire\(\s*["']([^"']+)["']\s*\)/g)].map((match) => match[1]!.replace(/^node:/, ""));
  assert.deepEqual(required.filter((name) => !builtinModules.includes(name)), []);
  assert.ok(!required.includes("https") && !required.includes("child_process"), "the engine build never reaches the network or gcloud");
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
  assert.doesNotMatch(bq.description, /region/i);
});

test("the manifest export carries the bot, its agents and its routines", () => {
  const manifest = engineBundle.BOT_MANIFEST;
  assert.deepEqual(manifest.bots.map((bot: any) => bot.id), ["databot"]);
  assert.deepEqual(manifest.agents.map((agent: any) => agent.id).sort(), ["chat", "investigator", "watcher"]);
  assert.deepEqual(Object.keys(manifest.routines).sort(), ["routines/investigate.yaml", "routines/watch.yaml"]);
  assert.match(manifest.routines["routines/investigate.yaml"], /bot\.databot\.incident/);
  assert.deepEqual(Object.keys(engineBundle.PROMPTS).sort(), ["prompts/chat.md", "prompts/investigator.md", "prompts/watcher.md"]);
  assert.deepEqual(Object.keys(engineBundle.TASKS).sort(), ["tasks/chat.md", "tasks/investigator.md", "tasks/watcher.md"]);
});

const NAME = /(?<![A-Za-z0-9_.])(?:databot|marshal|knowledge|agents|runtime)\.[A-Za-z][A-Za-z0-9]*(?:\.[A-Za-z][A-Za-z0-9]*)*/g;

test("the engine prompts and tasks call only names the engine serves or typed Brain tools", () => {
  const served = new Set<string>([...engineBundle.CAPABILITY_NAMES, ...engineBundle.ENGINE_NAMES.bridge]);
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
  // Each served memory name the rewrite introduces is on the served list.
  for (const name of ["marshal.bots.memory.write", "marshal.bots.memory.list", "marshal.bots.state.get", "marshal.bots.state.put", "marshal.bots.channel.post", "marshal.bots.slack.reply"]) {
    assert.ok(served.has(name), name);
  }
  assert.doesNotMatch(engineBundle.PROMPTS["prompts/investigator.md"], /TABLE_STORAGE|SCHEMATA|region/i, "the region INFORMATION_SCHEMA views are dropped");
  assert.doesNotMatch(engineBundle.PROMPTS["prompts/chat.md"], /INFORMATION_SCHEMA/);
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
  assert.match(engineBundle.PROMPTS["prompts/investigator.md"], /marshal\.bots\.memory\.write \{fact, category: "gotcha", links\}/);
  assert.match(engineBundle.PROMPTS["prompts/watcher.md"], /`decision` field/);
});
