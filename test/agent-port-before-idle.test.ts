import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

import { ClaudeAgentPort, type AgentPortOptions, type BeforeIdleTurn, type QueryFn } from "../src/agent-port.js";
import { FileSessionStore } from "../src/session-store.js";

type StopHook = (input: Record<string, unknown>, toolUseId: string | undefined, options: { signal: AbortSignal }) => Promise<Record<string, unknown>>;

/**
 * A Claude backend that runs its Stop hooks the way Claude Code does: when the model would stop, every Stop matcher's
 * hooks run; a `{decision: "block", reason}` makes the model go on (here: it answers the reason) inside the same turn,
 * and the turn's result comes only when no hook blocks.
 */
function claudeBackend(): { query: QueryFn; stops: number[] } {
  const stops: number[] = [];
  const query: QueryFn = ({ prompt, options }) =>
    (async function* () {
      yield { type: "system", subtype: "init", session_id: "native-claude" };
      let answer = `answer: ${String(prompt)}`;
      for (let round = 0; ; round++) {
        yield { type: "assistant", parent_tool_use_id: null, message: { content: [{ type: "text", text: answer }] } };
        const matchers = ((options.hooks as Record<string, unknown> | undefined)?.Stop ?? []) as { hooks: StopHook[] }[];
        let blocked: string | undefined;
        for (const matcher of matchers) {
          for (const hook of matcher.hooks) {
            const output = await hook({ hook_event_name: "Stop", stop_hook_active: round > 0 }, undefined, { signal: new AbortController().signal });
            if (output.decision === "block" && typeof output.reason === "string") blocked ??= output.reason;
          }
        }
        stops.push(round);
        if (blocked === undefined) break;
        answer = `continued: ${blocked}`;
      }
      yield { type: "result", subtype: "success", is_error: false, result: answer, total_cost_usd: 0.01, usage: { input_tokens: 1, output_tokens: 1 } };
    })();
  return { query, stops };
}

/** An engine-query backend (Codex, Antigravity): one result per prompt, and no hooks of its own. */
function engineBackend(): { query: QueryFn; prompts: unknown[]; hooks: unknown[] } {
  const prompts: unknown[] = [];
  const hooks: unknown[] = [];
  const query: QueryFn = ({ prompt, options }) => {
    prompts.push(prompt);
    hooks.push(options.hooks);
    return (async function* () {
      yield { type: "system", subtype: "init", session_id: "native-engine" };
      const answer = `answer: ${String(prompt)}`;
      yield { type: "assistant", parent_tool_use_id: null, message: { content: [{ type: "text", text: answer }] } };
      yield { type: "result", subtype: "success", is_error: false, result: answer, total_cost_usd: 0.01, usage: { input_tokens: 1, output_tokens: 1 } };
    })();
  };
  return { query, prompts, hooks };
}

function portWith(query: QueryFn, extra: Partial<AgentPortOptions>) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "marshal-sdk-before-idle-"));
  const store = new FileSessionStore(path.join(root, "sessions"), { runId: "run-1", host: { id: "test", kind: "local" } });
  const events: { type: string; payload: Record<string, unknown> }[] = [];
  const port = new ClaudeAgentPort({
    query,
    store,
    cwd: root,
    env: {},
    defaultModel: "test-model",
    systemPrompt: () => "You are a Marshal agent.",
    mcpServers: () => ({}),
    onSessionEvent: (type, payload) => events.push({ type, payload }),
    ...extra,
  });
  return { port, store, events };
}

test("Claude: beforeIdle continues the turn once through a Stop hook, then the session goes idle", async () => {
  const backend = claudeBackend();
  const asked: BeforeIdleTurn[] = [];
  let hostStops = 0;
  const { port, store, events } = portWith(backend.query, {
    beforeIdle: async (_session, turn) => {
      asked.push(turn);
      return turn.continuation === 0 ? { continueWith: "close the open operation" } : null;
    },
    // The host's own Stop hook still runs beside the port's.
    launchOptionsFor: () => ({ hooks: { Stop: [{ hooks: [async () => (hostStops++, {})] }] } }),
  });
  const agent = port.launch({ task: "do it", idempotencyKey: "claude-once" });
  const waited = await port.wait(agent.id);
  assert.equal(waited.result, "continued: close the open operation");
  assert.deepEqual(asked, [
    { outcome: { outcome: "completed" }, continuation: 0 },
    { outcome: { outcome: "completed" }, continuation: 1 },
  ]);
  assert.deepEqual(backend.stops, [0, 1], "one turn, the model stopped twice");
  assert.equal(hostStops, 2);
  assert.equal(store.get(agent.id)?.usage.turns, 1);
  assert.deepEqual(events.map((event) => [event.type, event.payload.beforeIdle]), [["session.idle", "continued"]]);
});

test("Claude: beforeIdle cannot continue past maxIdleContinuations; the session idles with beforeIdle ceiling", async () => {
  const backend = claudeBackend();
  const asked: number[] = [];
  const { port, events } = portWith(backend.query, {
    maxIdleContinuations: 2,
    beforeIdle: async (_session, turn) => {
      asked.push(turn.continuation);
      return { continueWith: `keep going ${turn.continuation}` };
    },
  });
  const agent = port.launch({ task: "do it", idempotencyKey: "claude-ceiling" });
  const waited = await port.wait(agent.id);
  assert.equal(waited.result, "continued: keep going 1");
  assert.deepEqual(asked, [0, 1, 2]);
  assert.deepEqual(backend.stops, [0, 1, 2]);
  assert.deepEqual(events.map((event) => [event.type, event.payload.beforeIdle]), [["session.idle", "ceiling"]]);

  // The count is per turn: the next message starts at 0 again.
  asked.length = 0;
  port.send(agent.id, "again");
  await port.wait(agent.id);
  assert.deepEqual(asked, [0, 1, 2]);
});

test("Claude: a beforeIdle that throws fails open; the session idles with beforeIdle failed", async () => {
  const backend = claudeBackend();
  let calls = 0;
  const { port, events } = portWith(backend.query, {
    beforeIdle: async () => {
      calls++;
      throw new Error("host store unavailable");
    },
  });
  const agent = port.launch({ task: "do it", idempotencyKey: "claude-throws" });
  const waited = await port.wait(agent.id);
  assert.equal(waited.result, "answer: do it");
  assert.equal(calls, 1);
  assert.equal(waited.agent.state, "idle");
  assert.deepEqual(events.map((event) => [event.type, event.payload.beforeIdle]), [["session.idle", "failed"]]);
});

test("Claude: a beforeIdle that does not answer within beforeIdleTimeoutMs fails open with beforeIdle timeout", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const backend = claudeBackend();
  let calls = 0;
  const { port, events } = portWith(backend.query, {
    beforeIdle: () => {
      calls++;
      // The port's timer is set when the callback is called: the default 2000 ms pass, and the answer never comes.
      t.mock.timers.tick(2000);
      return new Promise(() => {});
    },
  });
  const agent = port.launch({ task: "do it", idempotencyKey: "claude-timeout" });
  await port.wait(agent.id);
  assert.equal(calls, 1);
  assert.deepEqual(events.map((event) => [event.type, event.payload.beforeIdle]), [["session.idle", "timeout"]]);
});

test("beforeIdle answering null leaves session.idle without a beforeIdle field", async () => {
  const backend = claudeBackend();
  const { port, events } = portWith(backend.query, { beforeIdle: async () => null });
  const agent = port.launch({ task: "do it", idempotencyKey: "claude-null" });
  await port.wait(agent.id);
  assert.deepEqual(events.map((event) => [event.type, "beforeIdle" in event.payload]), [["session.idle", false]]);
});

test("other runtimes: a continuation is queued as the host's message, and the session idles only after it", async () => {
  const backend = engineBackend();
  const asked: BeforeIdleTurn[] = [];
  const { port, store, events } = portWith(backend.query, {
    runtimeId: "codex",
    beforeIdle: async (session, turn) => {
      // The session is still running while the host decides.
      assert.equal(session.state, "running");
      asked.push(turn);
      return turn.continuation === 0 ? { continueWith: "close the open operation" } : null;
    },
  });
  const agent = port.launch({ task: "do it", idempotencyKey: "engine-once" });
  const waited = await port.wait(agent.id);
  assert.equal(waited.result, "answer: close the open operation");
  assert.deepEqual(backend.prompts, ["do it", "close the open operation"]);
  assert.deepEqual(backend.hooks, [undefined, undefined], "no Stop hook is given to a backend that does not run hooks");
  assert.deepEqual(asked, [
    { outcome: { outcome: "completed", subtype: "success" }, continuation: 0 },
    { outcome: { outcome: "completed", subtype: "success" }, continuation: 1 },
  ]);
  const continued = store.messages(agent.id, 10).filter((message) => message.role === "user").at(-1);
  assert.equal(continued?.content, "close the open operation");
  assert.equal(continued?.from, undefined, "a host message carries no sender");
  assert.deepEqual(events.map((event) => [event.type, event.payload.beforeIdle]), [["session.idle", "continued"]]);
});

test("other runtimes: the ceiling holds across queued continuations", async () => {
  const backend = engineBackend();
  const { port, events } = portWith(backend.query, {
    runtimeId: "codex",
    maxIdleContinuations: 1,
    beforeIdle: async () => ({ continueWith: "more" }),
  });
  const agent = port.launch({ task: "do it", idempotencyKey: "engine-ceiling" });
  await port.wait(agent.id);
  assert.deepEqual(backend.prompts, ["do it", "more"]);
  assert.deepEqual(events.map((event) => [event.type, event.payload.beforeIdle]), [["session.idle", "ceiling"]]);
});

test("other runtimes: a cancel while the host decides drops the continuation", async () => {
  const backend = engineBackend();
  let cancel!: () => void;
  const { port } = portWith(backend.query, {
    runtimeId: "codex",
    beforeIdle: async () => {
      cancel();
      return { continueWith: "more" };
    },
  });
  const agent = port.launch({ task: "do it", idempotencyKey: "engine-cancel" });
  cancel = () => port.cancel(agent.id);
  const waited = await port.wait(agent.id);
  assert.equal(waited.agent.state, "idle");
  assert.deepEqual(backend.prompts, ["do it"]);
});
