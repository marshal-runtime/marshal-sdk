import assert from "node:assert/strict";
import { test } from "node:test";

import {
  BOT_FENCE_REFUSAL,
  BOT_LINK_REFUSAL,
  BOT_ROLE_REFUSAL,
  BOT_SLICE_REFUSAL,
  BOT_WRITE_REFUSAL,
  BOT_WRITE_REFUSED,
  botMemoryStore,
  botMemoryStores,
  botPageScope,
  botSliceScope,
  botTierScope,
  isBotScope,
  normalizeNodeId,
  ownerOnlyAccess,
} from "../src/bots/core/memory-slice.js";
import type { BotRole } from "../src/bots/types.js";
import { scopeString, type BrainCall, type BrainMemory } from "../src/memory.js";
import type { SessionRecord } from "../src/session-store.js";

const OWNER = "omer@zyg.com";
const MINE = [`user:${OWNER}`];
const SLICE = "workspace:zyg/bot=databot";
const EPISODE = `${SLICE}/tier=episode`;
const PATTERN = `${SLICE}/tier=pattern`;
const PAGE = `${SLICE}/page`;
const LINKED = [{ nodeId: "zyg:airflow_dag:daily" }];

const row = (id: string, scope: string, access: string[] | undefined = MINE, extra: Partial<BrainMemory> = {}): BrainMemory => ({
  id,
  content: `text of ${id}`,
  category: "context",
  scope,
  alwaysOn: false,
  createdAt: "2026-12-01T00:00:00.000Z",
  links: [],
  ...(access ? { access } : {}),
  ...extra,
});

/** A failed Brain call as `host.invoke` throws it: no `code` on the error, the runtime's response on `response`. */
const hostError = (code: string, message = `memory.create failed: ${code}`, status = "failed") => Object.assign(new Error(message), { response: { status, error: { code, message } } });

interface RigOptions {
  records?: BrainMemory[];
  createFields?: string[];
  kinds?: string[];
  schema?: unknown;
  nodes?: string[];
  memoryNodes?: string[];
  contextError?: Error;
  createError?: Error;
  updateError?: Error;
}

function rig(options: RigOptions = {}) {
  const records = new Map((options.records ?? []).map((record) => [record.id, record]));
  const calls: { capability: string; input: Record<string, unknown> }[] = [];
  let counter = 0;
  const nodes = new Set(options.nodes ?? ["zyg:airflow_dag:daily"]);
  const call: BrainCall = async (capability, input) => {
    calls.push({ capability, input });
    switch (capability) {
      case "memory.create": {
        if (options.createError) throw options.createError;
        const record = row(`new${++counter}`, String(input.scope), input.audience === "me" ? MINE : ["staff"], { content: String(input.content), category: input.category as BrainMemory["category"], links: input.links as never });
        records.set(record.id, record);
        return { memory: record };
      }
      case "memory.get": {
        const record = records.get(String(input.id)) ?? [...records.values()].find((each) => `cloud:${each.id}` === input.id);
        if (!record) throw hostError("cloud_brain_not_found", "memory.get failed: not found");
        return { memory: record };
      }
      case "memory.restore":
        return { memory: records.get(String(input.id)) ?? row(String(input.id), SLICE) };
      case "memory.update":
        if (options.updateError) throw options.updateError;
        return { memory: records.get(String(input.id)) ?? row(String(input.id), SLICE) };
      case "memory.link":
        return { memory: records.get(String(input.id)) ?? row(String(input.id), SLICE) };
      case "memory.delete":
        return { deleted: true };
      case "memory.search":
        return { memories: [...records.values()] };
      case "memory.list":
        return { memories: [...records.values()].filter((record) => !input.scope || record.scope === input.scope || record.scope.startsWith(`${input.scope}/`)) };
      case "knowledge.context": {
        if (options.contextError) throw options.contextError;
        const id = String((input.target as { id?: string }).id);
        if ((options.memoryNodes ?? []).includes(id)) return { node: { id, kind: "memory" }, nodes: [{ id, kind: "memory" }] };
        if (!nodes.has(id)) return { nodes: [] };
        return { node: { id }, nodes: [{ id }] };
      }
      case "knowledge.schema":
        return options.schema ?? { source: "cloud", cloud: { status: "ok", caller: "user:omer" }, truncated: false, result: { ok: true, status: "ok", kinds: (options.kinds ?? []).map((kind) => ({ kind, group: "entity", count: 1 })) } };
      default:
        throw new Error(`unexpected ${capability}`);
    }
  };
  const describe = async () => ({ inputSchema: { properties: Object.fromEntries((options.createFields ?? []).map((name) => [name, {}])) } });
  const store = (role: BotRole = "work") => {
    return botMemoryStore(call, { workspace: "zyg", bot: "databot", owner: OWNER, role, describe });
  };
  const writes = () => calls.filter((each) => ["memory.create", "memory.update", "memory.link", "memory.delete"].includes(each.capability));
  return { call, calls, store, writes, records };
}

const create = (extra: Record<string, unknown> = {}) => ({ content: "a fact", category: "fact" as const, scope: EPISODE, alwaysOn: false, links: LINKED, ...extra });

const refusal = (message: string) => (error: unknown) => {
  assert.equal((error as Error).message, message);
  assert.equal((error as { code?: string }).code, "invalid-request");
  return true;
};

// Sanity

test("scope strings: the slice nests under the workspace, tiers and the page under the slice", () => {
  assert.equal(scopeString(botSliceScope("zyg", "databot")), SLICE);
  assert.equal(scopeString(botTierScope("zyg", "databot", "episode")), EPISODE);
  assert.equal(scopeString(botTierScope("zyg", "databot", "pattern")), PATTERN);
  assert.equal(scopeString(botPageScope("zyg", "databot")), PAGE);
  assert.equal(scopeString({ id: "workspace", key: {}, name: "zyg" }), "workspace:zyg");
  assert.equal(scopeString({ id: "person", key: { email: "a@b.c" } }), "person:email=a@b.c");
});

test("the bot store: workspace home, slice and tier scopes without the page, writing the tier its role owns", () => {
  const { store } = rig();
  const work = store("work");
  assert.equal(work.home, "workspace");
  assert.deepEqual(work.scopes.map(scopeString), ["workspace:zyg", SLICE, EPISODE, PATTERN]);
  assert.equal(work.writeScope, "episode");
  assert.equal(store("consolidator").writeScope, "pattern");
  assert.equal(store("chat").writeScope, undefined);
});

test("a work write is an episode: category pinned, private to the owner, tier scope, session id kept", async () => {
  const { store, calls } = rig();
  const made = await store().route.create(create({ category: "fact", sessionId: "s1" }));
  assert.equal(made.scope, EPISODE);
  const sent = calls.find((each) => each.capability === "memory.create")!.input;
  assert.equal(sent.home, "workspace");
  assert.equal(sent.scope, EPISODE);
  assert.equal(sent.category, "context", "the category is overwritten with the tier's, not refused");
  assert.equal(sent.audience, "me");
  assert.equal(sent.alwaysOn, false);
  assert.equal(sent.sessionId, "s1");
});

test("the bare slice scope (appliesTo \"bot\") lands in the role's own tier", async () => {
  const { store, calls } = rig();
  await store("work").route.create(create({ scope: SLICE }));
  await store("consolidator").route.create(create({ scope: SLICE }));
  const scopes = calls.filter((each) => each.capability === "memory.create").map((each) => [each.input.scope, each.input.category]);
  assert.deepEqual(scopes, [
    [EPISODE, "context"],
    [PATTERN, "fact"],
  ]);
});

// Error handling

test("a preference, a decision, an always-on memory and a write outside the tiers are refused before any Brain call", async () => {
  const { store, calls } = rig();
  const route = store().route;
  for (const extra of [{ category: "preference" }, { category: "decision" }, { alwaysOn: true }]) await assert.rejects(() => route.create(create(extra)), refusal(BOT_SLICE_REFUSAL));
  for (const scope of ["workspace:zyg", "workspace:zyg/bot=otherbot", "workspace:zyg/bot=otherbot/tier=episode", PATTERN, PAGE, "person:email=omer@zyg.com"]) {
    await assert.rejects(() => route.create(create({ scope })), refusal(BOT_SLICE_REFUSAL), scope);
  }
  assert.equal(calls.length, 0);
});

test("a consolidator writes patterns and the page (the page needs no link); a chat session writes nothing", async () => {
  const { store, calls } = rig();
  const consolidator = store("consolidator").route;
  await consolidator.create(create({ scope: PATTERN }));
  await consolidator.create(create({ scope: PAGE, links: [] }));
  const made = calls.filter((each) => each.capability === "memory.create").map((each) => [each.input.scope, each.input.category]);
  assert.deepEqual(made, [
    [PATTERN, "fact"],
    [PAGE, "fact"],
  ]);
  await assert.rejects(() => store("chat").route.create(create()), refusal(BOT_ROLE_REFUSAL));
  await assert.rejects(() => store("chat").route.create(create({ scope: SLICE })), refusal(BOT_ROLE_REFUSAL));
});

test("an episode or pattern needs one nodeId link that resolves; the extension's hit prefix is dropped first", async () => {
  const { store, calls, writes } = rig();
  const route = store().route;
  await assert.rejects(() => route.create(create({ links: [] })), refusal(BOT_LINK_REFUSAL));
  await assert.rejects(() => route.create(create({ links: [{ path: "dags/daily.py" }, { sessionId: "s1" }] })), refusal(BOT_LINK_REFUSAL));
  await assert.rejects(() => route.create(create({ links: [{ nodeId: "zyg:airflow_dag:gone" }] })), refusal(BOT_LINK_REFUSAL));
  assert.equal(writes().length, 0);
  await route.create(create({ links: [{ nodeId: "cloud:zyg:airflow_dag:daily" }] }));
  const asked = calls.filter((each) => each.capability === "knowledge.context").map((each) => each.input.target);
  assert.deepEqual(asked.at(-1), { kind: "node", id: "zyg:airflow_dag:daily" });
  assert.equal(writes().length, 1);
  assert.equal(normalizeNodeId("cloud:[brain]zyg:table:x"), "zyg:table:x");
});

test("links are stored by the id the check resolved, so a search hit's cloud: form never leaves a dangling edge (E2E r10 P10)", async () => {
  const { store, writes } = rig();
  const route = store().route;
  const created = await route.create(create({ links: [{ nodeId: "cloud:zyg:airflow_dag:daily" }, { path: "dags/daily.py" }] }));
  assert.deepEqual(writes().at(-1)!.input.links, [{ nodeId: "zyg:airflow_dag:daily" }, { path: "dags/daily.py" }]);
  await route.update({ id: created.id, scopes: [], content: "better", links: [{ nodeId: "[brain]cloud:zyg:airflow_dag:daily" }] });
  assert.deepEqual(writes().at(-1)!.input.links, [{ nodeId: "zyg:airflow_dag:daily" }]);
  await route.link({ id: created.id, scopes: [], links: [{ nodeId: "cloud:zyg:airflow_dag:daily" }] });
  assert.deepEqual(writes().at(-1)!.input.links, [{ nodeId: "zyg:airflow_dag:daily" }]);
  await route.update({ id: created.id, scopes: [], content: "no links given" });
  assert.ok(!("links" in writes().at(-1)!.input), "an update without links must not replace the row's edges");
  await route.create(create({ links: [{ nodeId: "  " }, { nodeId: "cloud:zyg:airflow_dag:daily" }] }));
  assert.deepEqual(writes().at(-1)!.input.links, [{ nodeId: "zyg:airflow_dag:daily" }]);
  const before = writes().length;
  await assert.rejects(() => route.link({ id: created.id, scopes: [], links: [{ nodeId: "zyg:airflow_dag:gone" }] }), refusal(BOT_LINK_REFUSAL));
  assert.equal(writes().length, before);
});

test("edges the Brain sets on a bot's row (written_by_bot, bot_wrote, on_behalf_of) are never written back, and do not count as the link a row needs", async () => {
  const { store, writes } = rig({ nodes: ["zyg:airflow_dag:daily", "zyg:bot:databot"] });
  const route = store("consolidator").route;
  const serverSet = [
    { nodeId: "zyg:bot:databot", rel: "written_by_bot" },
    { nodeId: "zyg:bot:databot", rel: " Bot_Wrote " },
    { personId: OWNER, rel: "on_behalf_of" },
  ];
  const created = await route.create(create({ scope: PATTERN, links: [...serverSet, { nodeId: "zyg:airflow_dag:daily", rel: "about" }] }));
  assert.deepEqual(writes().at(-1)!.input.links, [{ nodeId: "zyg:airflow_dag:daily", rel: "about" }]);
  await route.update({ id: created.id, scopes: [], content: "better", links: [...serverSet, ...LINKED] });
  assert.deepEqual(writes().at(-1)!.input.links, LINKED);
  const before = writes().length;
  await assert.rejects(() => route.create(create({ scope: PATTERN, links: serverSet })), refusal(BOT_LINK_REFUSAL), "the bot's own node is not what a row is about");
  await assert.rejects(() => route.update({ id: created.id, scopes: [], links: serverSet }), refusal(BOT_LINK_REFUSAL));
  const linked = await route.link({ id: created.id, scopes: [], links: serverSet });
  assert.equal(linked.id, created.id, "a link call left with nothing to add writes nothing");
  assert.equal(writes().length, before);
});

test("a promotion carries the pattern's links to the team row without the edges the Brain set on the bot's row", async () => {
  const { store, writes } = rig({ nodes: ["zyg:airflow_dag:daily", "zyg:bot:databot"], records: [row("p1", PATTERN, MINE, { version: 1 })] });
  await store("consolidator").route.promote({
    patternId: "p1",
    expect: "v1",
    content: "c",
    links: [{ nodeId: "zyg:bot:databot", rel: "written_by_bot" }, { personId: OWNER, rel: "on_behalf_of" }, ...LINKED],
  });
  assert.deepEqual(writes().at(-1)!.input.links, LINKED);
});

test("normalizeNodeId drops the hit prefix and the route tag in any order, repeatedly, as the extension's reader does", () => {
  assert.equal(normalizeNodeId("[brain]cloud:zyg:table:x"), "zyg:table:x");
  assert.equal(normalizeNodeId("cloud:[a]cloud:[b]zyg:table:x"), "zyg:table:x");
  assert.equal(normalizeNodeId("  cloud:zyg:table:x "), "zyg:table:x");
  assert.equal(normalizeNodeId("zyg:table:x"), "zyg:table:x");
});

test("a link to a memory node is no link: the answer's node kind refuses it, and so does an id the Brain does not know", async () => {
  const { store, writes } = rig({ memoryNodes: ["mem_abc"], nodes: ["zyg:airflow_dag:daily"] });
  const route = store().route;
  await assert.rejects(() => route.create(create({ links: [{ nodeId: "mem_abc" }] })), refusal(BOT_LINK_REFUSAL));
  await assert.rejects(() => route.create(create({ links: [{ nodeId: "cloud:mem_abc" }, { nodeId: "zyg:airflow_dag:gone" }] })), refusal(BOT_LINK_REFUSAL));
  assert.equal(writes().length, 0);
  await route.create(create({ links: [{ nodeId: "mem_abc" }, { nodeId: "zyg:airflow_dag:daily" }] }));
  assert.equal(writes().length, 1);
});

test("a not-found knowledge.context in the host's real error shape is a missing link; any other failure is rethrown", async () => {
  const notFound = rig({ contextError: hostError("cloud_brain_not_found", "knowledge.context failed: not found") });
  await assert.rejects(() => notFound.store().route.create(create()), refusal(BOT_LINK_REFUSAL));
  // An older extension's codes keep working.
  for (const code of ["not_found", "not-found", "node_not_found"]) await assert.rejects(() => rig({ contextError: hostError(code) }).store().route.create(create()), refusal(BOT_LINK_REFUSAL), code);
  const down = rig({ contextError: hostError("operation-failed", "knowledge.context failed: the Brain is down") });
  await assert.rejects(() => down.store().route.create(create()), /the Brain is down/);
  assert.equal(notFound.writes().length + down.writes().length, 0);
});

test("a Brain rejection of the write (cloud_brain_rejected, in the host's real error shape) maps to a fixed code on create and update, with the cause kept", async () => {
  const refused = hostError("cloud_brain_rejected", "memory.create failed: this Brain does not keep that text");
  const { store } = rig({ createError: refused, updateError: refused, records: mixed() });
  // The message leads with the words the prompts quote: the tool error the model reads keeps the message, not the code.
  const mapped = (error: unknown) => (error as { code?: string }).code === BOT_WRITE_REFUSED && (error as { cause?: unknown }).cause === refused && (error as Error).message.startsWith(`${BOT_WRITE_REFUSAL}: `);
  await assert.rejects(() => store().route.create(create()), mapped);
  await assert.rejects(() => store().route.update({ id: "episode", scopes: [], content: "x" }), mapped);
  // An older extension's invalid-request, a plain `code` (an in-process route) and a memory_* code are the same; any other failure keeps its own error.
  await assert.rejects(() => rig({ createError: hostError("invalid-request") }).store().route.create(create()), (error: unknown) => (error as { code?: string }).code === BOT_WRITE_REFUSED);
  await assert.rejects(() => rig({ createError: Object.assign(new Error("screen"), { code: "memory_screen" }) }).store().route.create(create()), (error: unknown) => (error as { code?: string }).code === BOT_WRITE_REFUSED);
  const down = hostError("operation-failed", "memory.create failed: the Brain is down");
  await assert.rejects(() => rig({ createError: down }).store().route.create(create()), (error: unknown) => error === down);
});

test("the route's own refusals are not mapped to a screen refusal", async () => {
  const { store } = rig({ createError: hostError("cloud_brain_rejected") });
  await assert.rejects(() => store().route.create(create({ category: "preference" })), refusal(BOT_SLICE_REFUSAL));
});

// Authorship step

test("the memory card and actingAs go only when the extension's schema lists them (and the Brain lists the bot kind)", async () => {
  const sent = async (options: RigOptions) => {
    const { store, calls } = rig(options);
    const handle = store();
    await handle.route.create(create({ sessionId: "s1" }));
    return { input: calls.find((each) => each.capability === "memory.create")!.input, step: await handle.step() };
  };
  const a0 = await sent({});
  assert.equal(a0.step, "A0");
  assert.ok(!("statedBy" in a0.input) && !("statedSessionId" in a0.input) && !("actingAs" in a0.input));
  const a = await sent({ createFields: ["statedBy", "statedSessionId"] });
  assert.equal(a.step, "A");
  assert.equal(a.input.statedBy, "agent");
  assert.equal(a.input.statedSessionId, "s1");
  assert.ok(!("actingAs" in a.input));
  const noKind = await sent({ createFields: ["statedBy", "actingAs"], kinds: ["person"] });
  assert.equal(noKind.step, "A");
  assert.ok(!("actingAs" in noKind.input));
  const b = await sent({ createFields: ["statedBy", "actingAs"], kinds: ["person", "bot"] });
  assert.equal(b.step, "B");
  assert.equal(b.input.actingAs, "bot:zyg/databot");
  const lookalike = await sent({ createFields: ["statedBy", "actingAs"], schema: { kinds: ["person"], fields: [{ name: "bot" }], edges: [{ kind: "bot" }] } });
  assert.equal(lookalike.step, "A", "a field or an edge named bot is not the bot kind");
  const objects = await sent({ createFields: ["statedBy", "actingAs"], schema: { kinds: [{ kind: "bot" }] } });
  assert.equal(objects.step, "B");
  const nestedLookalike = await sent({ createFields: ["statedBy", "actingAs"], schema: { result: { kinds: [{ kind: "person" }], edges: [{ kind: "bot" }] } } });
  assert.equal(nestedLookalike.step, "A", "an edge named bot in the live answer is not the bot kind");
});

// The fence

const mixed = () => [
  row("team", "workspace:zyg", ["staff"]),
  row("ownws", "workspace:zyg", MINE),
  row("private", "person:email=omer@zyg.com", MINE),
  row("foreign", "workspace:zyg/bot=probe/tier=episode"),
  row("staffrow", EPISODE, ["staff"]),
  row("episode", EPISODE),
  row("pattern", PATTERN),
  row("page", PAGE),
];

test("update, link, delete and supersedes act only on the slice's own rows: team, private, foreign-slice and staff rows are refused with nothing written", async () => {
  const { store, writes } = rig({ records: mixed() });
  const route = store("consolidator").route;
  for (const id of ["team", "ownws", "private", "foreign", "staffrow"]) {
    await assert.rejects(() => route.update({ id, scopes: [], content: "x" }), refusal(BOT_FENCE_REFUSAL), id);
    await assert.rejects(() => route.link({ id, scopes: [], links: [] }), refusal(BOT_FENCE_REFUSAL), id);
    await assert.rejects(() => route.delete({ id, scopes: [] }), refusal(BOT_FENCE_REFUSAL), id);
    await assert.rejects(() => route.create(create({ supersedes: id })), refusal(BOT_FENCE_REFUSAL), id);
  }
  assert.equal(writes().length, 0);
});

test("a row of the slice is changed through its own id; a missing row is not found and a delete of it is false", async () => {
  const { store, calls } = rig({ records: mixed() });
  const route = store("work").route;
  await route.update({ id: "cloud:episode", scopes: ["workspace:zyg"], content: "better", category: "fact" });
  await route.link({ id: "cloud:episode", scopes: [], links: [] });
  assert.equal(await route.delete({ id: "cloud:episode", scopes: [] }), true);
  const written = calls.filter((each) => ["memory.update", "memory.link", "memory.delete"].includes(each.capability));
  assert.deepEqual(
    written.map((each) => [each.capability, each.input.id, each.input.scopes]),
    [
      ["memory.update", "episode", [SLICE]],
      ["memory.link", "episode", [SLICE]],
      ["memory.delete", "episode", [SLICE]],
    ],
  );
  assert.ok(!("category" in written[0]!.input), "an update never sets the category");
  assert.equal(await route.delete({ id: "nope", scopes: [] }), false);
  await assert.rejects(() => route.update({ id: "nope", scopes: [], content: "x" }), (error: unknown) => (error as { code?: string }).code === "not-found");
});

test("supersedes of an own episode is fenced and goes to the Brain by the record's id", async () => {
  const { store, calls } = rig({ records: mixed() });
  await store("work").route.create(create({ supersedes: "cloud:episode" }));
  assert.equal(calls.find((each) => each.capability === "memory.create")!.input.supersedes, "episode");
});

test("restore is fenced like a change: own slice, owner-only, a tier the role may change", async () => {
  const { store, calls } = rig({ records: mixed() });
  const restored = () => calls.filter((each) => each.capability === "memory.restore");
  const work = store("work").route;
  for (const id of ["team", "ownws", "private", "foreign", "staffrow", "pattern", "page"]) await assert.rejects(() => work.restore!({ id }), refusal(BOT_FENCE_REFUSAL), id);
  await assert.rejects(() => store("chat").route.restore!({ id: "episode" }), refusal(BOT_ROLE_REFUSAL));
  await assert.rejects(() => work.restore!({ id: "nope" }), (error: unknown) => (error as { code?: string }).code === "not-found");
  assert.equal(restored().length, 0);
  assert.equal((await work.restore!({ id: "cloud:episode" })).id, "episode");
  await store("consolidator").route.restore!({ id: "pattern" });
  assert.deepEqual(restored().map((each) => each.input.id), ["episode", "pattern"]);
});

test("role limits: work changes episodes only, the consolidator any tier, chat nothing", async () => {
  const { store, writes } = rig({ records: mixed() });
  await assert.rejects(() => store("work").route.update({ id: "pattern", scopes: [], content: "x" }), refusal(BOT_FENCE_REFUSAL));
  await assert.rejects(() => store("work").route.delete({ id: "page", scopes: [] }), refusal(BOT_FENCE_REFUSAL));
  await store("consolidator").route.update({ id: "pattern", scopes: [], content: "x" });
  await store("consolidator").route.delete({ id: "page", scopes: [] });
  await assert.rejects(() => store("chat").route.update({ id: "episode", scopes: [], content: "x" }), refusal(BOT_ROLE_REFUSAL));
  await assert.rejects(() => store("chat").route.delete({ id: "episode", scopes: [] }), refusal(BOT_ROLE_REFUSAL));
  assert.equal(writes().length, 2);
});

test("the fence fails closed: a record without a scope changes nothing", async () => {
  const noScope = rig({ records: [{ ...row("ledger", EPISODE), scope: undefined as never }] });
  await assert.rejects(() => noScope.store().route.update({ id: "ledger", scopes: [], content: "x" }), (error: unknown) => (error as { code?: string }).code === "invalid-request");
  assert.equal(noScope.writes().length, 0);
});

test("an update that replaces an episode's links still needs a resolved node", async () => {
  const { store, writes } = rig({ records: mixed() });
  await assert.rejects(() => store("work").route.update({ id: "episode", scopes: [], links: [] }), refusal(BOT_LINK_REFUSAL));
  assert.equal(writes().length, 0);
  await store("work").route.update({ id: "episode", scopes: [], links: LINKED });
  assert.equal(writes().length, 1);
});

test("an update may not make a memory always-on, a preference or a decision", async () => {
  const { store, calls } = rig({ records: mixed() });
  const route = store().route;
  for (const extra of [{ alwaysOn: true }, { category: "preference" as const }, { category: "decision" as const }]) {
    await assert.rejects(() => route.update({ id: "episode", scopes: [], ...extra }), refusal(BOT_SLICE_REFUSAL));
  }
  assert.equal(calls.length, 0);
});

// Reads

test("reads keep team rows and only the bot's own owner-private rows: staff, access-less, foreign-slice and page rows are dropped", async () => {
  const { store } = rig({ records: [...mixed(), { ...row("noaccess", EPISODE), access: undefined }, row("pat2", PATTERN)] });
  const handle = store("work");
  const ids = (records: BrainMemory[]) => records.map((record) => record.id).sort();
  const expected = ["episode", "pat2", "pattern", "team"];
  assert.deepEqual(ids(await handle.route.search({ query: "x", scopes: [], limit: 10 })), expected);
  assert.deepEqual(ids(await handle.route.list({ scope: "workspace:zyg", limit: 50 })), expected);
  assert.deepEqual(ids((await handle.route.listPage!({ scope: "workspace:zyg", limit: 50 })).memories), expected);
  assert.equal(handle.foreignRows() > 0, true);
  assert.equal(await handle.route.get!({ id: "staffrow" }), undefined);
  assert.equal((await handle.route.get!({ id: "episode" }))?.id, "episode");
  assert.equal((await handle.route.get!({ id: "team" }))?.id, "team");
});

test("outside the slice only team rows are read: the owner's own audience-me rows in the workspace or elsewhere are dropped, a row without access is a team row", async () => {
  const { store } = rig({ records: [row("team", "workspace:zyg", ["staff"]), row("ownws", "workspace:zyg", MINE), row("sub", "workspace:zyg/other", MINE), row("person", "person:email=omer@zyg.com", MINE), { ...row("bare", "workspace:zyg"), access: undefined }, row("mixedaccess", "workspace:zyg", [...MINE, "staff"])] });
  const route = store("chat").route;
  const ids = (records: BrainMemory[]) => records.map((record) => record.id).sort();
  assert.deepEqual(ids(await route.search({ query: "x", scopes: [], limit: 10 })), ["bare", "mixedaccess", "team"]);
  assert.deepEqual(ids(await route.list({ scope: "workspace:zyg", limit: 50 })), ["bare", "mixedaccess", "team"]);
  assert.equal(await route.get!({ id: "ownws" }), undefined);
  assert.equal(await route.get!({ id: "person" }), undefined);
  assert.equal((await route.get!({ id: "team" }))?.id, "team");
});

test("the page is readable by its own scope for the consolidator, and by no other read", async () => {
  const { store } = rig({ records: mixed() });
  const route = store("consolidator").route;
  assert.deepEqual((await route.list({ scope: PAGE, limit: 5 })).map((record) => record.id), ["page"]);
  assert.ok(!(await route.list({ scope: SLICE, limit: 50 })).some((record) => record.id === "page"));
  assert.ok(ownerOnlyAccess(MINE, "Omer@Zyg.com"));
  assert.ok(!ownerOnlyAccess(["staff"], OWNER) && !ownerOnlyAccess([...MINE, "staff"], OWNER) && !ownerOnlyAccess(undefined, OWNER));
});

// Edge cases

test("isBotScope: a /bot= segment at any depth, not a lookalike", () => {
  assert.ok(isBotScope("workspace:zyg/bot=x"));
  assert.ok(isBotScope("workspace:zyg/bot=x/tier=episode"));
  assert.ok(!isBotScope("workspace:zyg/robot=x"));
  assert.ok(!isBotScope("workspace:zyg"));
});

const session = (labels: Record<string, string> | undefined) => ({ id: "s", labels }) as unknown as SessionRecord;

test("a bot-labelled session gets only its slice store, by its role label; any other session gets the workspace home only", () => {
  const stores = botMemoryStores(rig().call, { workspace: "zyg", ownerOf: () => OWNER });
  const bot = stores(session({ bot: "databot" })) as ReturnType<typeof botMemoryStore>[];
  assert.equal(bot.length, 1);
  assert.deepEqual(bot[0]!.scopes.map(scopeString), ["workspace:zyg", SLICE, EPISODE, PATTERN]);
  assert.equal(bot[0]!.writeScope, "episode");
  assert.equal((stores(session({ bot: "databot", botRole: "consolidator" })) as ReturnType<typeof botMemoryStore>[])[0]!.writeScope, "pattern");
  assert.equal((stores(session({ bot: "databot", botRole: "chat" })) as ReturnType<typeof botMemoryStore>[])[0]!.writeScope, undefined);
  assert.equal((stores(session({ bot: "databot", botRole: "nonsense" })) as ReturnType<typeof botMemoryStore>[])[0]!.writeScope, undefined, "an unknown role label writes nothing: never the work or consolidator tier");
  for (const other of [session({}), session(undefined), undefined]) {
    const list = stores(other) as ReturnType<typeof botMemoryStore>[];
    assert.deepEqual(list.map((store) => store.home), ["workspace"]);
    assert.deepEqual(list[0]!.scopes.map(scopeString), ["workspace:zyg"]);
    assert.equal(list[0]!.writeScope, undefined);
  }
});

test("one store per bot and role is kept, so the route's caches live across calls; botOf can read the bot from elsewhere", () => {
  const stores = botMemoryStores(rig().call, { workspace: "zyg", ownerOf: () => OWNER, botOf: (value) => (value?.id === "s" ? "databot" : undefined) });
  const first = (stores(session({})) as unknown[])[0];
  assert.equal((stores(session({})) as unknown[])[0], first);
  assert.equal((stores(undefined) as ReturnType<typeof botMemoryStore>[])[0]!.writeScope, undefined);
});
