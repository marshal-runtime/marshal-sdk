import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { mock, test } from "node:test";

import type { QueryFn } from "../src/agent-port.js";
import { createAutomationsProvider } from "../src/automations.js";
import type { LedgerQuery, LedgerRow, LedgerStore, RunRow } from "../src/bots/types.js";
import { createMarshalHost, type MarshalHost } from "../src/host.js";

/**
 * True run outcomes (DESIGN §5.1): a run cut off by its time limit, max turns, max budget, an API error or a backend
 * that throws is recorded as failed on an outcome-aware host, with its cost or `costKnown: false`; a host that does not
 * opt in keeps today's behaviour.
 */

const START = Date.parse("2026-11-16T08:00:00.000Z");
const IDENTITY = "@zyg/probe";

type Script = "ok" | "max-turns" | "max-budget" | "api-error" | "hang" | "late-result" | "throw" | "throw-early" | "no-result";

const usage = (input: number, output: number) => ({ input_tokens: input, output_tokens: output, cache_read_input_tokens: 100, cache_creation_input_tokens: 10 });

function probePackage(root: string): string {
  const packageRoot = path.join(root, "probe");
  const write = (relative: string, content: string) => {
    const target = path.join(packageRoot, ...relative.split("/"));
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, content);
  };
  write(
    "runtime-extension.json",
    JSON.stringify({
      schemaVersion: 1,
      identity: IDENTITY,
      version: "0.1.0",
      entrypoint: "dist/index.cjs",
      moduleFormat: "commonjs-bundle-v1",
      contributes: {
        agents: [{ id: "probe", title: "Probe", profile: { prompt: "profiles/probe.md", promptMode: "append", mcpServers: [], limits: { timeoutMinutes: 1 } } }],
      },
    }),
  );
  write("package.json", JSON.stringify({ name: IDENTITY, version: "0.1.0", type: "commonjs", main: "dist/index.cjs" }));
  write("dist/index.cjs", "module.exports = { activate() { return {}; } };");
  write("profiles/probe.md", "You probe.");
  return packageRoot;
}

class MemoryLedger implements LedgerStore {
  readonly rows: LedgerRow[] = [];
  async append(rows: readonly LedgerRow[]): Promise<void> {
    this.rows.push(...rows);
  }
  async query(_q: LedgerQuery): Promise<LedgerRow[]> {
    return [...this.rows];
  }
}

interface Rig {
  host: MarshalHost;
  ledger: MemoryLedger;
  script: { current: Script; hanging?: boolean };
}

async function rig(options: { outcomeAware?: boolean; ledger?: boolean } = {}): Promise<Rig> {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "marshal-sdk-bots-outcome-")));
  fs.mkdirSync(path.join(root, "workspace"));
  const packageRoot = probePackage(root);
  const script: Rig["script"] = { current: "ok" };
  const ledger = new MemoryLedger();
  const query: QueryFn = ({ options: sdk }) => {
    const mode = script.current;
    const abort = sdk.abortController as AbortController;
    return (async function* () {
      if (mode === "throw-early") throw new Error("the backend did not start");
      yield { type: "system", subtype: "init", session_id: `native-${Math.random()}` };
      // One message streams as two events with the same id and usage: it counts once.
      yield { type: "assistant", message: { id: "m1", content: [{ type: "text", text: "looking" }], usage: usage(1000, 50) } };
      yield { type: "assistant", message: { id: "m1", content: [{ type: "text", text: "looking" }], usage: usage(1000, 50) } };
      yield { type: "assistant", message: { id: "m2", content: [{ type: "text", text: "still looking" }], usage: usage(2000, 70) } };
      if (mode === "hang" || mode === "late-result") {
        script.hanging = true;
        if (!abort.signal.aborted) await new Promise<void>((resolve) => abort.signal.addEventListener("abort", () => resolve()));
        if (mode === "hang") throw Object.assign(new Error("aborted"), { name: "AbortError" });
        // The SDK's graceful close: after the abort the model still answers and sends its result.
        yield { type: "assistant", message: { id: "m3", content: [{ type: "text", text: "the tool call was interrupted; here is what I have" }], usage: usage(2500, 90) } };
        yield { type: "result", subtype: "success", is_error: false, result: "partial answer", num_turns: 3, usage: usage(3000, 120), total_cost_usd: 0.03 };
        return;
      }
      if (mode === "throw") throw new Error("the backend crashed");
      if (mode === "no-result") return;
      const base = { type: "result", num_turns: 3, usage: usage(3000, 120) };
      if (mode === "ok") yield { ...base, subtype: "success", is_error: false, result: "done", total_cost_usd: 0.02 };
      if (mode === "max-turns") yield { ...base, subtype: "error_max_turns", is_error: true, total_cost_usd: 0.05 };
      if (mode === "max-budget") yield { ...base, subtype: "error_max_budget_usd", is_error: true, total_cost_usd: 0.5 };
      if (mode === "api-error")
        yield { type: "result", subtype: "success", is_error: true, result: "Not logged in", terminal_reason: "api_error", api_error_status: 401, num_turns: 1, total_cost_usd: 0, usage: {} };
    })();
  };
  const host = await createMarshalHost({
    workspacePath: path.join(root, "workspace"),
    stateRoot: path.join(root, "state"),
    browser: false,
    query,
    automations: {
      now: () => new Date(START),
      start: false,
      extensions: { resolve: (id) => (id === IDENTITY ? { packageRoot } : undefined) },
      ...(options.ledger === false ? {} : { ledger }),
      ...(options.outcomeAware === false ? {} : { outcomeAware: true }),
    },
  });
  return { host, ledger, script };
}

const settle = () => new Promise((resolve) => setTimeout(resolve, 40));

async function runOnce(r: Rig, script: Script, labels: Record<string, string> = { bot: "probe-bot" }) {
  r.script.current = script;
  const automation = await r.host.automations.create({
    name: `Probe ${script}`,
    extension: { id: IDENTITY, agent: "probe" },
    triggerType: "event",
    event: "probe.never",
    labels,
  });
  const sessionId = await r.host.automations.runNow(automation.id);
  return { automation, sessionId };
}

async function finished(r: Rig, automationId: string, sessionId: string) {
  await r.host.agents.wait(sessionId).catch(() => undefined);
  await settle();
  await r.host.automations.ledgerFlushed();
  const automation = r.host.automations.get(automationId)!;
  const runRows = r.ledger.rows.filter((row): row is RunRow => row.kind === "run" && row.automationId === automationId);
  return { automation, run: automation.runs.at(-1)!, runRows, usage: r.host.sessions.get(sessionId)!.usage };
}

test("a completed run: fire go, run started then finished with outcome completed, its backend cost known", async () => {
  const r = await rig();
  try {
    const { automation, sessionId } = await runOnce(r, "ok");
    const out = await finished(r, automation.id, sessionId);
    assert.equal(out.run.outcome, "finished");
    assert.equal(out.run.turnOutcome, "completed");
    assert.equal(out.automation.lastError, undefined);
    const fires = r.ledger.rows.filter((row) => row.kind === "fire" && row.automationId === automation.id);
    assert.equal(fires.length, 1);
    assert.deepEqual({ trigger: (fires[0] as { trigger: string }).trigger, decision: (fires[0] as { decision: string }).decision }, { trigger: "manual", decision: "go" });
    assert.deepEqual(out.runRows.map((row) => row.state), ["started", "finished"]);
    const end = out.runRows[1]!;
    assert.equal(end.id, sessionId);
    assert.equal(end.outcome, "completed");
    assert.equal(end.subtype, "success");
    assert.equal(end.costKnown, true);
    assert.equal(end.agent, "probe");
    assert.equal(end.labels?.bot, "probe-bot", "rows carry the automation's labels");
    assert.equal(out.usage.costUsd, 0.02);
    assert.equal(out.usage.inputTokens, 3000, "a result's usage is authoritative; the streamed partials are not added");
    assert.equal(out.usage.costUnknownTurns, undefined);
  } finally {
    await r.host.dispose();
  }
});

for (const [script, subtype, cost] of [
  ["max-turns", "error_max_turns", 0.05],
  ["max-budget", "error_max_budget_usd", 0.5],
] as const) {
  test(`${script} reached: the run is failed with the result's subtype, and its cost is known`, async () => {
    const r = await rig();
    try {
      const { automation, sessionId } = await runOnce(r, script);
      const out = await finished(r, automation.id, sessionId);
      assert.equal(r.host.sessions.get(sessionId)!.state, "idle", "the session itself still goes idle");
      assert.equal(out.run.outcome, "failed");
      assert.equal(out.run.turnOutcome, "error");
      assert.equal(out.automation.lastError, subtype);
      const end = out.runRows.at(-1)!;
      assert.equal(end.state, "failed");
      assert.equal(end.outcome, "error");
      assert.equal(end.subtype, subtype);
      assert.equal(end.costKnown, true);
      assert.equal(out.usage.costUsd, cost);
    } finally {
      await r.host.dispose();
    }
  });
}

test("an API error (not logged in) is failed, keyed on terminal reason and status, never on text", async () => {
  const r = await rig();
  try {
    const { automation, sessionId } = await runOnce(r, "api-error");
    const out = await finished(r, automation.id, sessionId);
    assert.equal(out.run.outcome, "failed");
    const end = out.runRows.at(-1)!;
    assert.equal(end.terminalReason, "api_error");
    assert.equal(end.apiErrorStatus, 401);
    assert.equal(end.costKnown, true, "a result with zero tokens is a known $0");
    assert.equal(out.automation.lastError, "success, api_error, status 401");
  } finally {
    await r.host.dispose();
  }
});

test("time limit reached, and the model still answers in the SDK's close window: the run is cancelled (time limit), with the result's own cost", async () => {
  const r = await rig();
  try {
    r.script.current = "late-result";
    const automation = await r.host.automations.create({ name: "Late", extension: { id: IDENTITY, agent: "probe" }, triggerType: "event", event: "probe.never", labels: { bot: "probe-bot" } });
    mock.timers.enable({ apis: ["setTimeout"] });
    let sessionId: string;
    try {
      sessionId = await r.host.automations.runNow(automation.id);
      for (let spins = 0; !r.script.hanging && spins < 10_000; spins += 1) await new Promise((resolve) => setImmediate(resolve));
      assert.equal(r.script.hanging, true);
      mock.timers.tick(61_000);
    } finally {
      mock.timers.reset();
    }
    const out = await finished(r, automation.id, sessionId);
    assert.equal(out.run.outcome, "failed");
    assert.equal(out.run.turnOutcome, "cancelled");
    assert.equal(out.automation.lastError, "cancelled (time limit)");
    const end = out.runRows.at(-1)!;
    assert.equal(end.state, "failed");
    assert.equal(end.outcome, "cancelled");
    assert.equal(end.costKnown, true, "the late result reported its cost");
    assert.equal(out.usage.costUsd, 0.03);
    assert.equal(out.usage.costUnknownTurns ?? 0, 0);
  } finally {
    await r.host.dispose();
  }
});

test("time limit reached: the run is failed as cancelled (time limit), with its streamed tokens and the turn's cost unknown", async () => {
  const r = await rig();
  try {
    r.script.current = "hang";
    const automation = await r.host.automations.create({ name: "Slow", extension: { id: IDENTITY, agent: "probe" }, triggerType: "event", event: "probe.never", labels: { bot: "probe-bot" } });
    mock.timers.enable({ apis: ["setTimeout"] });
    let sessionId: string;
    try {
      sessionId = await r.host.automations.runNow(automation.id);
      // The backend must be mid-turn (its abort listener set) before the clock reaches the limit.
      for (let spins = 0; !r.script.hanging && spins < 10_000; spins += 1) await new Promise((resolve) => setImmediate(resolve));
      assert.equal(r.script.hanging, true);
      mock.timers.tick(61_000);
    } finally {
      mock.timers.reset();
    }
    const out = await finished(r, automation.id, sessionId);
    assert.equal(out.run.outcome, "failed");
    assert.equal(out.run.turnOutcome, "cancelled");
    assert.equal(out.automation.lastError, "cancelled (time limit)");
    const end = out.runRows.at(-1)!;
    assert.equal(end.state, "failed");
    assert.equal(end.outcome, "cancelled");
    assert.equal(end.costKnown, false);
    assert.equal(out.usage.inputTokens, 3000, "m1 counted once (1000) plus m2 (2000)");
    assert.equal(out.usage.outputTokens, 120);
    assert.equal(out.usage.costUsd, 0);
    assert.equal(out.usage.costUnknownTurns, 1);
  } finally {
    await r.host.dispose();
  }
});

test("a backend that throws: the session fails, the run is failed with outcome error, the turn's cost unknown", async () => {
  const r = await rig();
  try {
    const { automation, sessionId } = await runOnce(r, "throw");
    const out = await finished(r, automation.id, sessionId);
    assert.equal(r.host.sessions.get(sessionId)!.state, "failed");
    assert.equal(out.run.outcome, "failed");
    const end = out.runRows.at(-1)!;
    assert.equal(end.outcome, "error");
    assert.equal(end.subtype, "exception");
    assert.equal(end.costKnown, false);
    assert.equal(out.usage.costUnknownTurns, 1);
    assert.equal(out.usage.inputTokens, 3000);
  } finally {
    await r.host.dispose();
  }
});

test("a backend that fails before any event: the run is failed, and the turn cost nothing (not unknown)", async () => {
  const r = await rig();
  try {
    const { automation, sessionId } = await runOnce(r, "throw-early");
    const out = await finished(r, automation.id, sessionId);
    assert.equal(out.run.outcome, "failed");
    assert.equal(out.runRows.at(-1)!.subtype, "exception");
    assert.equal(out.runRows.at(-1)!.costKnown, true);
    assert.equal(out.usage.costUnknownTurns ?? 0, 0);
  } finally {
    await r.host.dispose();
  }
});

test("a turn cut short by an interrupting message is superseded: the run finishes, the cut turn's cost is unknown", async () => {
  const r = await rig();
  try {
    const { automation, sessionId } = await runOnce(r, "hang");
    for (let spins = 0; !r.script.hanging && spins < 10_000; spins += 1) await new Promise((resolve) => setImmediate(resolve));
    assert.equal(r.script.hanging, true);
    r.script.current = "ok";
    const delivered = await r.host.agents.deliver({
      messageId: "fork-report-1",
      from: { kind: "host", name: "a fork" },
      to: { sessionId },
      body: "the fork's report",
      deliveryMode: "interrupt",
      sentAt: new Date(START).toISOString(),
    });
    assert.equal(delivered.accepted, true);
    const out = await finished(r, automation.id, sessionId);
    assert.equal(out.run.outcome, "finished");
    assert.equal(out.run.turnOutcome, "completed");
    const end = out.runRows.at(-1)!;
    assert.equal(end.outcome, "completed");
    assert.equal(end.costKnown, false, "the superseded turn reported no cost");
    assert.equal(out.usage.costUnknownTurns, 1);
  } finally {
    await r.host.dispose();
  }
});

test("a stream that ends without a result is an error, not a success", async () => {
  const r = await rig();
  try {
    const { automation, sessionId } = await runOnce(r, "no-result");
    const out = await finished(r, automation.id, sessionId);
    assert.equal(out.run.outcome, "failed");
    assert.equal(out.runRows.at(-1)!.subtype, "no_result");
    assert.equal(out.usage.costUnknownTurns, 1);
  } finally {
    await r.host.dispose();
  }
});

test("session events carry the structured outcome", async () => {
  const seen: Record<string, unknown>[] = [];
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "marshal-sdk-bots-events-")));
  fs.mkdirSync(path.join(root, "workspace"));
  const query: QueryFn = () =>
    (async function* () {
      yield { type: "system", subtype: "init", session_id: "n" };
      yield { type: "result", subtype: "error_max_turns", is_error: true, num_turns: 9, total_cost_usd: 0.1, terminal_reason: "max_turns", usage: {} };
    })();
  const host = await createMarshalHost({
    workspacePath: path.join(root, "workspace"),
    stateRoot: path.join(root, "state"),
    browser: false,
    query,
    onSessionEvent: (type, payload) => seen.push({ type, ...payload }),
    automations: { start: false },
  });
  try {
    const id = host.agents.launch({ task: "go", idempotencyKey: "events-probe" }).id;
    await host.agents.wait(id);
    await settle();
    const idle = seen.find((event) => event.type === "session.idle" && event.sessionId === id)!;
    assert.equal(idle.outcome, "error");
    assert.equal(idle.subtype, "error_max_turns");
    assert.equal(idle.terminalReason, "max_turns");
  } finally {
    await host.dispose();
  }
});

test("back-compat: a host that does not opt in records every idle as finished and writes no ledger", async () => {
  const r = await rig({ outcomeAware: false, ledger: false });
  try {
    const { automation, sessionId } = await runOnce(r, "max-turns");
    const out = await finished(r, automation.id, sessionId);
    assert.equal(out.run.outcome, "finished");
    assert.equal(out.run.turnOutcome, undefined);
    assert.equal(out.automation.lastError, undefined);
    assert.equal(r.ledger.rows.length, 0);
  } finally {
    await r.host.dispose();
  }
});

test("a job run writes started, then finished or failed", async () => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "marshal-sdk-bots-jobs-")));
  fs.mkdirSync(path.join(root, "workspace"));
  const ledger = new MemoryLedger();
  const host = await createMarshalHost({
    workspacePath: path.join(root, "workspace"),
    stateRoot: path.join(root, "state"),
    browser: false,
    query: () => (async function* () {})(),
    automations: {
      now: () => new Date(START),
      start: false,
      ledger,
      jobs: {
        measure: async (request) => {
          if (request.input.fail) throw new Error("the measure failed");
        },
      },
    },
  });
  try {
    const good = await host.automations.create({ name: "kpi", job: { id: "measure" }, triggerType: "event", event: "never", labels: { bot: "b" } });
    const bad = await host.automations.create({ name: "kpi bad", job: { id: "measure", input: { fail: true } }, triggerType: "event", event: "never", labels: { bot: "b" } });
    await host.automations.runNow(good.id);
    await host.automations.runNow(bad.id);
    await host.automations.ledgerFlushed();
    const states = (id: string) => ledger.rows.filter((row): row is RunRow => row.kind === "run" && row.automationId === id).map((row) => [row.state, row.error]);
    assert.deepEqual(states(good.id), [["started", undefined], ["finished", undefined]]);
    assert.deepEqual(states(bad.id), [["started", undefined], ["failed", "the measure failed"]]);
    const ids = ledger.rows.filter((row) => row.kind === "run" && row.automationId === good.id).map((row) => row.id);
    assert.equal(new Set(ids).size, 1, "start and end share the job run's id");
    assert.match(ids[0]!, new RegExp(`^job:${good.id}:`));
  } finally {
    await host.dispose();
  }
});

test("a fire policy host writes a fire row only when the decision changes", async () => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "marshal-sdk-bots-fires-")));
  fs.mkdirSync(path.join(root, "workspace"));
  const ledger = new MemoryLedger();
  const policy = { decide: "hold" as "go" | "hold" | "skip" };
  let now = START;
  const host = await createMarshalHost({
    workspacePath: path.join(root, "workspace"),
    stateRoot: path.join(root, "state"),
    browser: false,
    query: () => (async function* () {})(),
    automations: { now: () => new Date(now), start: false, ledger, firePolicy: () => policy.decide, jobs: { watch: async () => undefined } },
  });
  try {
    const watch = await host.automations.create({ name: "watch", job: { id: "watch" }, schedule: "every 1 hours" });
    now += 3_600_000 + 1000;
    await host.automations.tick();
    await host.automations.tick();
    await host.automations.tick();
    policy.decide = "go";
    await host.automations.tick();
    // The next two slots both go: each slot gets its own row.
    now += 3_600_000;
    await host.automations.tick();
    now += 3_600_000;
    await host.automations.tick();
    await host.automations.ledgerFlushed();
    const fires = ledger.rows.filter((row) => row.kind === "fire" && row.automationId === watch.id);
    assert.deepEqual(fires.map((row) => (row as { decision: string }).decision), ["hold", "go", "go", "go"]);
    assert.equal(new Set(fires.map((row) => row.id)).size, 3, "one slot held then went, then two new slots");
  } finally {
    await host.dispose();
  }
});

test("marshal.events.emit cannot set labels, sessionId or parentId, cannot emit host events, and keeps the caller's tenant; the host still can", async () => {
  const r = await rig();
  try {
    const target = await r.host.automations.create({ name: "on probe", prompt: "react", triggerType: "event", event: "probe.x", eventMatch: { sessionId: "victim" } });
    const provider = createAutomationsProvider(r.host.automations);
    type Emitted = { output: { success: boolean; started?: unknown[]; error?: string } };
    const fromSession = (await provider.invoke("marshal.events.emit", { event: "probe.x", payload: { sessionId: "victim", labels: { automation: target.id } } }, { sessionId: "attacker" } as never)) as Emitted;
    assert.deepEqual(fromSession.output.started, [], "the spoofed sessionId was dropped, so the match fails");
    const noCaller = (await provider.invoke("marshal.events.emit", { event: "probe.x", payload: { sessionId: "victim" } }, {} as never)) as Emitted;
    assert.deepEqual(noCaller.output.started, [], "stripped even when no caller session is known");
    const reserved = (await provider.invoke("marshal.events.emit", { event: "session.idle", payload: {} }, { sessionId: "attacker" } as never)) as Emitted;
    assert.equal(reserved.output.success, false);
    assert.match(reserved.output.error ?? "", /only the host emits/);
    const fromHost = await r.host.automations.emit("probe.x", { sessionId: "victim" });
    assert.equal(fromHost.length, 1);

    const tenanted = await r.host.automations.create({ name: "acme probe", prompt: "react", triggerType: "event", event: "probe.t", tenant: "acme" });
    r.script.current = "ok";
    const caller = r.host.agents.launch({ task: "emit", idempotencyKey: "acme-caller", labels: { tenant: "acme" } }).id;
    await r.host.agents.wait(caller, 5_000);
    const acme = (await provider.invoke("marshal.events.emit", { event: "probe.t", payload: {} }, { sessionId: caller } as never)) as Emitted;
    assert.deepEqual((acme.output.started as { automationId: string }[]).map((item) => item.automationId), [tenanted.id], "the caller session's tenant label is the event's tenant");
    const untenanted = (await provider.invoke("marshal.events.emit", { event: "probe.t", payload: {} }, { sessionId: "attacker" } as never)) as Emitted;
    assert.deepEqual(untenanted.output.started, []);
  } finally {
    await r.host.dispose();
  }
});
