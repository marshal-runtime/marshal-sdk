import assert from "node:assert/strict";
import { test } from "node:test";

import { BOT_SLICE_REFUSAL, botMemoryStore, botMemoryStores, botSliceScope } from "../src/bots/core/memory-slice.js";
import { scopeString, type BrainCall } from "../src/memory.js";
import type { SessionRecord } from "../src/session-store.js";

function rig() {
  const calls: { capability: string; input: Record<string, unknown> }[] = [];
  const call: BrainCall = async (capability, input) => {
    calls.push({ capability, input });
    return { memory: { id: "m1", content: String(input.content ?? ""), category: input.category ?? "fact", scope: input.scope, alwaysOn: Boolean(input.alwaysOn), createdAt: "2026-12-01T00:00:00.000Z", links: [] } };
  };
  return { calls, call };
}

const refusal = (error: unknown) => {
  assert.equal((error as Error).message, BOT_SLICE_REFUSAL);
  assert.equal((error as { code?: string }).code, "invalid-request");
  return true;
};

const create = (extra: Record<string, unknown> = {}) => ({ content: "a fact", category: "fact" as const, scope: "workspace:zyg/bot=databot", alwaysOn: false, links: [], ...extra });

test("scope strings: the slice nests under the workspace; scopes without `under` are unchanged", () => {
  assert.equal(scopeString(botSliceScope("zyg", "databot")), "workspace:zyg/bot=databot");
  assert.equal(scopeString({ id: "workspace", key: {}, name: "zyg" }), "workspace:zyg");
  assert.equal(scopeString({ id: "person", key: { email: "a@b.c" } }), "person:email=a@b.c");
  assert.equal(scopeString({ id: "brand", key: { brand: "x" } }), "brand:brand=x");
});

test("the bot store is the workspace home with the workspace and slice scopes, writing to the slice", () => {
  const store = botMemoryStore(rig().call, { workspace: "zyg", bot: "databot" });
  assert.equal(store.home, "workspace");
  assert.equal(store.writeScope, "bot");
  assert.deepEqual(store.scopes.map(scopeString), ["workspace:zyg", "workspace:zyg/bot=databot"]);
});

test("a fact goes through to the Brain, tagged with the workspace home", async () => {
  const { call, calls } = rig();
  const store = botMemoryStore(call, { workspace: "zyg", bot: "databot" });
  const made = await store.route.create(create());
  assert.equal(made.id, "m1");
  assert.equal(calls.length, 1);
  assert.equal(calls[0]!.capability, "memory.create");
  assert.equal(calls[0]!.input.home, "workspace");
  assert.equal(calls[0]!.input.scope, "workspace:zyg/bot=databot");
});

test("a preference, an always-on memory, a `supersedes` and a write outside the slice are refused before any Brain call", async () => {
  const { call, calls } = rig();
  const store = botMemoryStore(call, { workspace: "zyg", bot: "databot" });
  await assert.rejects(() => store.route.create(create({ category: "preference" })), refusal);
  await assert.rejects(() => store.route.create(create({ alwaysOn: true })), refusal);
  await assert.rejects(() => store.route.create(create({ supersedes: "old" })), refusal);
  await assert.rejects(() => store.route.create(create({ scope: "workspace:zyg" })), refusal);
  await assert.rejects(() => store.route.create(create({ scope: "workspace:zyg/bot=otherbot" })), refusal);
  assert.equal(calls.length, 0);
});

test("an update may not make a memory always-on or a preference, but may change its content", async () => {
  const { call, calls } = rig();
  const store = botMemoryStore(call, { workspace: "zyg", bot: "databot" });
  await assert.rejects(() => store.route.update({ id: "m1", scopes: [], alwaysOn: true }), refusal);
  await assert.rejects(() => store.route.update({ id: "m1", scopes: [], category: "preference" }), refusal);
  assert.equal(calls.length, 0);
  await store.route.update({ id: "m1", scopes: [], content: "better", alwaysOn: false });
  assert.equal(calls.length, 1);
  assert.equal(calls[0]!.capability, "memory.update");
});

test("update, link and delete look the memory up in the slice only, never the team scope", async () => {
  const { call, calls } = rig();
  const store = botMemoryStore(call, { workspace: "zyg", bot: "databot" });
  const wide = ["workspace:zyg", "workspace:zyg/bot=databot"];
  await store.route.update({ id: "m1", scopes: wide, content: "better" });
  await store.route.link({ id: "m1", scopes: wide, links: [] });
  await store.route.delete({ id: "m1", scopes: wide });
  assert.deepEqual(
    calls.map((each) => [each.capability, each.input.scopes]),
    [
      ["memory.update", ["workspace:zyg/bot=databot"]],
      ["memory.link", ["workspace:zyg/bot=databot"]],
      ["memory.delete", ["workspace:zyg/bot=databot"]],
    ],
  );
});

const session = (labels: Record<string, string> | undefined) => ({ id: "s", labels }) as unknown as SessionRecord;

test("a bot-labelled session gets only its slice store; any other session gets the workspace home only", () => {
  const stores = botMemoryStores(rig().call, { workspace: "zyg" });
  const bot = stores(session({ bot: "databot" })) as ReturnType<typeof botMemoryStore>[];
  assert.equal(bot.length, 1);
  assert.deepEqual(bot[0]!.scopes.map(scopeString), ["workspace:zyg", "workspace:zyg/bot=databot"]);
  for (const other of [session({}), session(undefined), undefined]) {
    const list = stores(other) as ReturnType<typeof botMemoryStore>[];
    assert.deepEqual(list.map((store) => store.home), ["workspace"]);
    assert.deepEqual(list[0]!.scopes.map(scopeString), ["workspace:zyg"]);
    assert.equal(list[0]!.writeScope, undefined);
  }
});

test("botOf can read the bot from elsewhere", () => {
  const stores = botMemoryStores(rig().call, { workspace: "zyg", botOf: (value) => (value?.id === "s" ? "databot" : undefined) });
  assert.equal((stores(session({})) as ReturnType<typeof botMemoryStore>[])[0]!.writeScope, "bot");
  assert.equal((stores(undefined) as ReturnType<typeof botMemoryStore>[])[0]!.writeScope, undefined);
});
