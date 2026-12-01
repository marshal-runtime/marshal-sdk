import assert from "node:assert/strict";
import { test } from "node:test";

import { brainCapabilityRoute, errorCodeOf, listAll, type BrainCall, type BrainMemory, type BrainMemoryRoute } from "../src/memory.js";

const row = (id: string, scope = "workspace:zyg"): BrainMemory => ({ id, content: id, category: "fact", scope, alwaysOn: false, createdAt: "2026-12-01T00:00:00.000Z", links: [] });

function recorder(answer: (capability: string, input: Record<string, unknown>) => unknown) {
  const calls: { capability: string; input: Record<string, unknown> }[] = [];
  const call: BrainCall = async (capability, input) => {
    calls.push({ capability, input });
    const out = answer(capability, input);
    if (out instanceof Error) throw out;
    return out;
  };
  return { call, calls };
}

// Sanity

test("existing callers stay byte-identical: create, update, link and delete send their input and the home, nothing else", async () => {
  const { call, calls } = recorder(() => ({ memory: row("m1"), deleted: true }));
  const route = brainCapabilityRoute("brain:workspace", call, { home: "workspace" });
  await route.create({ content: "a", category: "fact", scope: "workspace:zyg", alwaysOn: false, links: [] });
  await route.update({ id: "m1", scopes: ["workspace:zyg"], content: "b" });
  await route.link({ id: "m1", scopes: ["workspace:zyg"], links: [] });
  await route.delete({ id: "m1", scopes: ["workspace:zyg"] });
  assert.deepEqual(
    calls.map((each) => [each.capability, Object.keys(each.input).sort()]),
    [
      ["memory.create", ["alwaysOn", "category", "content", "home", "links", "scope"]],
      ["memory.update", ["content", "home", "id", "scopes"]],
      ["memory.link", ["home", "id", "links", "scopes"]],
      ["memory.delete", ["home", "id", "scopes"]],
    ],
  );
});

test("get returns the record with its scope and access; restore returns the restored row", async () => {
  const { call, calls } = recorder((capability) => (capability === "memory.get" ? { memory: { ...row("m1", "workspace:zyg/bot=a"), access: ["user:a@b.c"] } } : { memory: row("m1") }));
  const route = brainCapabilityRoute("brain:workspace", call, { home: "workspace" });
  const got = await route.get!({ id: "m1" });
  assert.deepEqual([got?.scope, got?.access], ["workspace:zyg/bot=a", ["user:a@b.c"]]);
  assert.equal((await route.restore!({ id: "m1" })).id, "m1");
  assert.deepEqual(calls.map((each) => [each.capability, each.input]), [["memory.get", { id: "m1", home: "workspace" }], ["memory.restore", { id: "m1", home: "workspace" }]]);
});

test("listPage keeps the cursor", async () => {
  const { call } = recorder(() => ({ memories: [row("a")], nextOffset: 162 }));
  const page = await brainCapabilityRoute("r", call).listPage!({ scopePrefix: "workspace:zyg", limit: 200 });
  assert.deepEqual([page.memories.length, page.nextOffset], [1, 162]);
  const last = await brainCapabilityRoute("r", recorder(() => ({ memories: [] })).call).listPage!({ limit: 5 });
  assert.equal(last.nextOffset, undefined);
});

test("createFields reads the extension's schema once an hour", async () => {
  let reads = 0;
  let now = 0;
  const route = brainCapabilityRoute("r", recorder(() => ({})).call, {
    describe: async (name) => {
      reads += 1;
      assert.equal(name, "memory.create");
      return { inputSchema: { properties: { content: {}, statedBy: {} } } };
    },
    now: () => now,
  });
  assert.deepEqual([...(await route.createFields!())].sort(), ["content", "statedBy"]);
  now = 59 * 60 * 1000;
  await route.createFields!();
  assert.equal(reads, 1);
  now = 61 * 60 * 1000;
  await route.createFields!();
  assert.equal(reads, 2);
});

// Error handling

test("get answers undefined when the Brain has no such memory, and refuses an answer without a scope", async () => {
  const notFound = (code: string) => Object.assign(new Error("memory.get failed"), { response: { status: "failed", error: { code, message: "no such memory" } } });
  assert.equal(await brainCapabilityRoute("r", recorder(() => notFound("cloud_brain_not_found")).call).get!({ id: "x" }), undefined);
  // An older extension's codes, bare or in the response, give the same answer.
  assert.equal(await brainCapabilityRoute("r", recorder(() => notFound("not_found")).call).get!({ id: "x" }), undefined);
  const gone = brainCapabilityRoute("r", recorder(() => Object.assign(new Error("gone"), { code: "not_found" })).call);
  assert.equal(await gone.get!({ id: "x" }), undefined);
  const noScope = brainCapabilityRoute("r", recorder(() => ({ memory: { id: "x", content: "ledger entry" } })).call);
  await assert.rejects(() => noScope.get!({ id: "x" }), (error: unknown) => (error as { code?: string }).code === "invalid-request");
  const broken = brainCapabilityRoute("r", recorder(() => new Error("the Brain is down")).call);
  await assert.rejects(() => broken.get!({ id: "x" }), /the Brain is down/);
});

test("errorCodeOf reads the code wherever the failure keeps it: on the error, in the host's response, or the response's status", async () => {
  assert.equal(errorCodeOf(Object.assign(new Error("x"), { code: "not_found" })), "not_found");
  assert.equal(errorCodeOf(Object.assign(new Error("x"), { response: { status: "failed", error: { code: "cloud_brain_rejected" } } })), "cloud_brain_rejected");
  assert.equal(errorCodeOf(Object.assign(new Error("x"), { response: { status: "denied" } })), "denied");
  assert.equal(errorCodeOf(new Error("x")), "");
  assert.equal(errorCodeOf(undefined), "");
  // get answers undefined for a not-found in the host's real shape, which sets no `code`.
  const gone = brainCapabilityRoute("r", recorder(() => Object.assign(new Error("memory.get failed"), { response: { status: "failed", error: { code: "not_found" } } })).call);
  assert.equal(await gone.get!({ id: "x" }), undefined);
});

test("createFields is empty without a describe function or a descriptor", async () => {
  assert.equal((await brainCapabilityRoute("r", recorder(() => ({})).call).createFields!()).size, 0);
  assert.equal((await brainCapabilityRoute("r", recorder(() => ({})).call, { describe: async () => undefined }).createFields!()).size, 0);
});

// Edge cases

function pagedRoute(total: number, perPage: number): BrainMemoryRoute {
  const { call } = recorder((_capability, input) => {
    const offset = Number(input.offset ?? 0);
    const memories = Array.from({ length: Math.min(perPage, total - offset) }, (_, index) => row(`r${offset + index}`));
    return { memories, ...(offset + perPage < total ? { nextOffset: offset + perPage } : {}) };
  });
  return brainCapabilityRoute("r", call);
}

test("listAll follows the cursor to its end, and an empty page in the middle is not the end", async () => {
  const route = pagedRoute(5, 2);
  const all = await listAll(route, { scopePrefix: "workspace:zyg/bot=a" });
  assert.deepEqual(all.memories.map((record) => record.id), ["r0", "r1", "r2", "r3", "r4"]);
  assert.equal(all.complete, true);
  const thin = brainCapabilityRoute("r", recorder((_capability, input) => (input.offset === undefined ? { memories: [], nextOffset: 162 } : { memories: [row("late")] })).call);
  assert.deepEqual(await listAll(thin, { scopePrefix: "workspace:zyg" }), { memories: [row("late")], complete: true });
});

test("listAll reports an incomplete listing when the page cap is reached first", async () => {
  const all = await listAll(pagedRoute(100, 2), { scopePrefix: "workspace:zyg" }, { maxPages: 3 });
  assert.equal(all.memories.length, 6);
  assert.equal(all.complete, false);
});

test("listAll over a route without a cursor lists one scope and is complete only when the page was not full", async () => {
  const route = { ...brainCapabilityRoute("r", recorder(() => ({ memories: [row("a"), row("b")] })).call), listPage: undefined } as BrainMemoryRoute;
  assert.equal((await listAll(route, { scope: "workspace:zyg", limit: 5 })).complete, true);
  assert.equal((await listAll(route, { scope: "workspace:zyg", limit: 2 })).complete, false);
  await assert.rejects(() => listAll(route, { scopePrefix: "workspace:zyg" }), /no cursor/);
});
