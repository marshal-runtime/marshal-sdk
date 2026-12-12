// A host whose `store` factory builds new store objects on every call (a wrapper per resolve) must still read and show
// its memories: the prompt block's stores and the scopes it reads are derived from one resolve, not matched by object identity.
import assert from "node:assert/strict";
import { test } from "node:test";

import { HostMemory, type BrainMemory, type BrainMemoryRoute, type MemoryStore } from "../src/memory.js";
import type { SessionRecord, SessionStore } from "../src/session-store.js";

const session = { id: "s1" } as SessionRecord;
const sessions = { get: () => session } as unknown as SessionStore;

const memory = (id: string, content: string, scope: string, alwaysOn: boolean): BrainMemory => ({ id, content, category: "fact", scope, alwaysOn, createdAt: "2026-12-01T08:00:00.000Z", links: [] });

/** A route that answers `list` from what it holds and counts its calls. */
function route(id: string, held: BrainMemory[]) {
  const calls: string[] = [];
  const unsupported = async () => {
    throw new Error("not used");
  };
  const value = {
    id,
    list: async (input: { scope: string; alwaysOn?: boolean; limit: number }) => {
      calls.push(`list ${input.scope}`);
      return held.filter((record) => record.scope === input.scope && (input.alwaysOn === undefined || record.alwaysOn === input.alwaysOn));
    },
    search: unsupported,
    create: unsupported,
    update: unsupported,
    link: unsupported,
    delete: unsupported,
  } as unknown as BrainMemoryRoute;
  return { route: value, calls };
}

const brand = (id: string) => ({ id: "brand", key: { id } });
const texts = (host: HostMemory) => host.promptContext(session)?.entries.map((entry) => entry.fact).sort() ?? [];

test("a store factory that wraps its stores anew on every call still gets read and shown", async () => {
  const a = route("brand:a", [memory("a1", "A always", "brand:id=a", true), memory("a2", "A recent", "brand:id=a", false)]);
  let built = 0;
  const host = new HostMemory({ store: () => (built++, [{ route: a.route, scopes: [brand("a")] }]) }, sessions);
  await host.warm(session);
  assert.ok(built > 1, "the factory ran more than once");
  assert.deepEqual(texts(host), ["A always", "A recent"]);
});

test("two homes from a fresh factory: both are read and shown, personal first", async () => {
  const personal = route("zyg", [memory("p1", "person fact", "person:email=o@zyg.com", true)]);
  const workspace = route("ws", [memory("w1", "workspace fact", "workspace:zygstinct", true)]);
  const stores = (): MemoryStore[] => [
    { home: "workspace", route: workspace.route, scopes: [{ id: "workspace", key: {}, name: "zygstinct" }] },
    { home: "personal", route: personal.route, scopes: [{ id: "person", key: { email: "o@zyg.com" } }] },
  ];
  const host = new HostMemory({ store: () => stores() }, sessions);
  await host.warm(session);
  assert.deepEqual(host.promptContext(session)?.entries.map((entry) => entry.fact), ["person fact", "workspace fact"]);
});

test("brand isolation: a brand's session never shows or reads another brand's memories", async () => {
  const a = route("brand:a", [memory("a1", "A secret", "brand:id=a", true)]);
  const b = route("brand:b", [memory("b1", "B secret", "brand:id=b", true)]);
  const hostB = new HostMemory({ store: () => [{ route: b.route, scopes: [brand("b")] }] }, sessions);
  await hostB.warm(session);
  assert.deepEqual(texts(hostB), ["B secret"]);
  assert.deepEqual(a.calls, [], "brand A's route was never asked");
});

test("inPrompt:false: the store is not read for the prompt and shows nothing, with fresh stores per call", async () => {
  const shown = route("ws", [memory("w1", "shown", "workspace:z", true)]);
  const hidden = route("hidden", [memory("h1", "hidden", "brand:id=h", true)]);
  const host = new HostMemory(
    {
      store: () => [
        { home: "workspace", route: shown.route, scopes: [{ id: "workspace", key: {}, name: "z" }] },
        { home: "personal", route: hidden.route, scopes: [brand("h")], inPrompt: false },
      ],
    },
    sessions,
  );
  await host.warm(session);
  assert.deepEqual(texts(host), ["shown"]);
  assert.deepEqual(hidden.calls, [], "a store outside the prompt is not read by warm");
});
