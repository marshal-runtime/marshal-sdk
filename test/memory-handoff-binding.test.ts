// A turn's memory block travels from its own preparation to its own prompt render, through a real AgentPort turn (fake backend), the real
// prompt assembler and a real HostMemory over invented in-memory routes and an invented sign-in. No credentials, no host, no network.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

import { ClaudeAgentPort, type QueryFn } from "../src/agent-port.js";
import { HostMemory, type BrainMemory, type BrainMemoryRoute, type MemoryStore } from "../src/memory.js";
import { createHostPrompts, sdkBaseLayer } from "../src/prompt.js";
import { FileSessionStore, type SessionRecord } from "../src/session-store.js";

const A = "principal-a@synthetic.test";
const B = "principal-b@synthetic.test";
const memory = (id: string, content: string, scope: string): BrainMemory => ({ id, content, category: "preference", scope, alwaysOn: true, createdAt: "2026-11-20T08:00:00.000Z", links: [] });
const mineA = memory("a1", "OWN-A-ROW preference", `person:email=${A}`);
const team = memory("w1", "TEAM-ROW rule", "workspace:zygstinct");

function rig(mode: "newest" | "relevant", options: { start?: () => Promise<unknown>; personalRows?: BrainMemory[] } = {}) {
  const personalRows = options.personalRows ?? [mineA];
  const writes: string[] = [];
  // Every read of a route is logged with the sign-in live at that moment, so a test can say what was asked and under whom.
  const calls: { route: string; verb: string; live: string | undefined }[] = [];
  const route = (id: string, rows: BrainMemory[], start?: () => Promise<unknown>): BrainMemoryRoute => ({
    id,
    create: async () => { writes.push(`${id}:create`); throw new Error("no"); },
    update: async () => { writes.push(`${id}:update`); throw new Error("no"); },
    link: async () => { writes.push(`${id}:link`); throw new Error("no"); },
    delete: async () => { writes.push(`${id}:delete`); return false; },
    search: async () => { calls.push({ route: id, verb: "search", live }); return rows; },
    list: async (input) => { calls.push({ route: id, verb: "list", live }); return rows.filter((m) => m.alwaysOn === input.alwaysOn); },
    ...(start ? { start: async () => { calls.push({ route: id, verb: "start", live }); return start(); } } : {}),
  });
  let live: string | undefined = A;
  const stores: MemoryStore[] = [
    { home: "workspace", route: route("zygstinct", [team]), scopes: [{ id: "workspace", key: {}, name: "zygstinct" }] },
    { home: "personal", route: route("zyg", personalRows, options.start), scopes: [{ id: "person", key: { email: A } }] },
  ];
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "marshal-sdk-handoff-"));
  const store = new FileSessionStore(path.join(root, "sessions"), { runId: "run-1", host: { id: "test", kind: "local" } });
  const logs: string[] = [];
  const hostMemory = new HostMemory({
    store: () => stores,
    promptMemories: mode,
    relevance: async ({ memories }) => new Set(memories.map((m) => m.id)),
    queries: async () => ({ queries: ["x"], task: "x" }),
    signedIn: async () => live,
    ...(options.start ? { memoryStart: true } : {}),
  }, store);
  const prompts = createHostPrompts(sdkBaseLayer({ browser: false, extensionGuidance: [], sections: [] }), undefined, (line) => logs.push(line), undefined, (session) => hostMemory.promptContext(session));
  const sent: string[] = [];
  const query: QueryFn = ({ options: backend }) => {
    const prompt = backend.systemPrompt as { prompt?: string } | undefined;
    sent.push(prompt?.prompt ?? "");
    return (async function* () {
      yield { type: "system", subtype: "init", session_id: `native-${sent.length}` };
      yield { type: "result", subtype: "success", is_error: false, result: "ok", usage: {} };
    })();
  };
  // The same wiring createMarshalHost makes: preparation hands its block to the same turn's prompt render.
  const port = new ClaudeAgentPort({
    query, store, cwd: root, env: {}, defaultModel: "test-model",
    systemPrompt: (session, prepared) => prompts.forSession(session, prepared as never),
    prepareTurn: (session, message) => hostMemory.warm(session, (line) => logs.push(line), message),
    mcpServers: () => ({}),
  });
  const preview = (id: string) => prompts.forSession(store.get(id) as SessionRecord) ?? "";
  const turn = async (id: string | undefined, text: string) => {
    const agent = id ? port.send(id, text) : port.launch({ task: text, idempotencyKey: text });
    await port.wait(agent.id);
    return { id: agent.id, prompt: sent[sent.length - 1]! };
  };
  return { calls, hostMemory, port, sent, logs, preview, turn, personalRows, writes, session: (id: string) => store.get(id) as SessionRecord, signIn: (who: string | undefined) => { live = who; } };
}

for (const mode of ["newest", "relevant"] as const) {
  test(`${mode}: a stable user gets their own rows in the real turn, even after a separate preview`, async () => {
    const r = rig(mode);
    const first = await r.turn(undefined, "first task");
    assert.match(first.prompt, /OWN-A-ROW/);
    assert.doesNotMatch(r.preview(first.id), /OWN-A-ROW/, "a preview cannot confirm the viewer");
    assert.match(r.preview(first.id), /TEAM-ROW/, "the workspace rows stay in the preview");
    const second = await r.turn(first.id, "second task");
    assert.match(second.prompt, /OWN-A-ROW/, "the preview took nothing from the next turn");
  });

  test(`${mode}: a preview between preparation and render, and a preview before the turn, cannot take or clear what the turn is given`, async () => {
    const r = rig(mode);
    const first = await r.turn(undefined, "first task");
    r.preview(first.id);
    r.preview(first.id);
    const second = await r.turn(first.id, "second task");
    assert.match(second.prompt, /OWN-A-ROW/);
    assert.equal(r.sent.length, 2);
  });

  test(`${mode}: a different user, or none, gets nothing of the prior user's rows, and the stable user's rows return afterwards`, async () => {
    const r = rig(mode);
    const first = await r.turn(undefined, "first task");
    assert.match(first.prompt, /OWN-A-ROW/);
    for (const who of [B, undefined]) {
      r.signIn(who);
      const other = await r.turn(first.id, `task as ${who}`);
      assert.doesNotMatch(other.prompt, /OWN-A-ROW/, String(who));
      assert.match(other.prompt, /TEAM-ROW/, `the workspace's separately authorized rows stay for ${String(who)}`);
    }
    r.signIn(A);
    const back = await r.turn(first.id, "task as A again");
    assert.match(back.prompt, /OWN-A-ROW/, "future legitimate turns are usable again");
    assert.match(back.prompt, /TEAM-ROW/);
  });
}

for (const mode of ["newest", "relevant"] as const) {
  test(`${mode}: a session that starts under someone else's sign-in never asks the personal store, shows only team rows, and the host person's own rows come only from a fresh confirmed read`, async () => {
    const r = rig(mode);
    r.signIn(B);
    const first = await r.turn(undefined, "first task as B");
    assert.deepEqual(r.calls.filter((c) => c.route === "zyg"), [], "the personal store was not queried before confirmation");
    assert.doesNotMatch(first.prompt, /OWN-A-ROW/);
    assert.match(first.prompt, /TEAM-ROW/, "team-only startup is kept");
    // A second unconfirmed identity and a sign-out change nothing either.
    for (const who of [undefined, "principal-c@synthetic.test"]) {
      r.signIn(who);
      const other = await r.turn(first.id, `task as ${who}`);
      assert.doesNotMatch(other.prompt, /OWN-A-ROW/);
      assert.match(other.prompt, /TEAM-ROW/);
    }
    assert.deepEqual(r.calls.filter((c) => c.route === "zyg"), [], "still never asked while unconfirmed");
    r.signIn(A);
    const back = await r.turn(first.id, "task as A");
    const personal = r.calls.filter((c) => c.route === "zyg");
    assert.ok(personal.length > 0, "a fresh read of the personal store happened after confirmation");
    assert.ok(personal.every((c) => c.live === A), "every personal read ran under the confirmed person");
    assert.match(back.prompt, /OWN-A-ROW/, "the fresh confirmed read returns the right person's positive control");
    assert.match(back.prompt, /TEAM-ROW/);
    // And an identity switch afterwards drops it again with no new personal read.
    const before = personal.length;
    r.signIn(B);
    const gone = await r.turn(first.id, "task as B again");
    assert.doesNotMatch(gone.prompt, /OWN-A-ROW/);
    assert.equal(r.calls.filter((c) => c.route === "zyg").length, before, "no personal read under B");
  });
}

test("memoryStart: a viewer change withholds the whole prior start answer, its team part included, and the next legitimate turn asks again", async () => {
  let asked = 0;
  const answer = () => { asked++; return { workspace: "zygstinct", caller: A, rules: [{ id: "r1", text: "START-TEAM-RULE" }], page: { rules: [{ id: "p1", text: "START-PAGE-RULE" }] } }; };
  const r = rig("newest", { start: async () => answer() });
  const first = await r.turn(undefined, "first task");
  assert.match(first.prompt, /START-TEAM-RULE/);
  assert.doesNotMatch(r.preview(first.id), /START-TEAM-RULE|START-PAGE-RULE/, "a preview shows no part of the start answer");
  r.signIn(B);
  const other = await r.turn(first.id, "task as B");
  assert.doesNotMatch(other.prompt, /START-TEAM-RULE|START-PAGE-RULE|OWN-A-ROW/);
  r.signIn(A);
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(asked, 1);
});

test("a prepared block is carried by its turn alone: two turns of different sessions each get their own", async () => {
  const r = rig("newest");
  const one = await r.turn(undefined, "task one");
  r.signIn(B);
  const two = await r.turn(undefined, "task two");
  assert.match(one.prompt, /OWN-A-ROW/);
  assert.doesNotMatch(two.prompt, /OWN-A-ROW/);
});

test("relevant: a selection that held only team rows is chosen afresh once the viewer is confirmed again, and the team rows stay usable meanwhile", async () => {
  const r = rig("relevant", { personalRows: [] });
  const first = await r.turn(undefined, "first task");
  assert.match(first.prompt, /TEAM-ROW/);
  assert.doesNotMatch(first.prompt, /OWN-A-ROW/);
  r.signIn(B);
  const other = await r.turn(first.id, "task as B");
  assert.match(other.prompt, /TEAM-ROW/, "workspace-only results stay useful for an unconfirmed viewer");
  assert.doesNotMatch(other.prompt, /OWN-A-ROW/);
  r.personalRows.push(mineA);
  r.signIn(A);
  const back = await r.turn(first.id, "task as A again");
  assert.match(back.prompt, /OWN-A-ROW/, "the old team-only selection was not reused for the confirmed viewer");
  assert.match(back.prompt, /TEAM-ROW/);
});

for (const mode of ["newest", "relevant"] as const) {
  test(`${mode}: a recall asks the personal home only for the confirmed person, and the workspace answer still comes back`, async () => {
    const r = rig(mode);
    const first = await r.turn(undefined, "first task");
    const mine = await r.hostMemory.recallWithStatus(r.session(first.id), { query: "x" });
    assert.ok(mine.memories.some((m) => m.id === "a1"));
    r.signIn(B);
    const other = await r.hostMemory.recallWithStatus(r.session(first.id), { query: "x" });
    assert.deepEqual(other.memories.map((m) => m.id), ["w1"]);
    assert.deepEqual(other.degraded, ["personal"]);
    const since = await r.hostMemory.recallWithStatus(r.session(first.id), { since: "2026-01-01T00:00:00.000Z" });
    assert.deepEqual(since.degraded, ["personal"], "the dated read is authorized the same way");
  });
}

test("a write, update, link or delete in the personal home needs the confirmed person: nothing is sent for another viewer, and the workspace home is unaffected", async () => {
  const r = rig("newest");
  const first = await r.turn(undefined, "first task");
  const session = r.session(first.id);
  r.signIn(B);
  const attempts: Array<() => Promise<unknown>> = [
    () => r.hostMemory.remember(session, { fact: "FORGED-FACT", category: "preference", home: "personal" }),
    () => r.hostMemory.update(session, { id: "a1", fact: "FORGED-EDIT" }),
    () => r.hostMemory.link(session, { id: "a1", links: [] }),
    () => r.hostMemory.forget(session, "a1"),
  ];
  for (const attempt of attempts) await assert.rejects(attempt, (error: { code?: string }) => error.code === "identity-uncertain");
  assert.ok(!r.writes.some((call) => call.startsWith("zyg:")), `no personal write reached the route: ${r.writes.join(", ")}`);
  r.signIn(undefined);
  await assert.rejects(() => r.hostMemory.forget(session, "a1"));
  assert.ok(!r.writes.some((call) => call.startsWith("zyg:delete")), "no sign-in is not a confirmed viewer either");
});
