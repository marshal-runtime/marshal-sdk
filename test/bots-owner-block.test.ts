import assert from "node:assert/strict";
import { test } from "node:test";

import { botBroker } from "../src/bots/host/guards.js";
import { pluginMemoryWriters, type BotHostPlugin } from "../src/bots/host/plugins.js";

const info = { bot: "fx", role: "work" as const, ownCapabilities: new Set<string>(), readRoots: [] };
const decide = (broker: ReturnType<typeof botBroker>, name: string) =>
  (broker as unknown as { decide(check: unknown): { decision: string; code?: string } }).decide({ capability: { name }, context: { sessionId: "s-1" }, request: { input: {} } });

test("r4 N9.2: while the owner mismatches, plugin operations marked writesMemory are refused like remember and forget", () => {
  const plugin = {
    id: "memory",
    operations: {
      "marshal.bots.memory.apply": { roles: ["consolidator"], writesMemory: true },
      "marshal.bots.memory.read": { roles: ["work"] },
    },
  } as unknown as BotHostPlugin;
  const writers = pluginMemoryWriters([plugin]);
  assert.deepEqual([...writers], ["marshal.bots.memory.apply"]);
  const rules = { "marshal.bots.memory.apply": { roles: ["work" as const] }, "marshal.bots.memory.read": { roles: ["work" as const] } };
  let mismatched = true;
  const broker = botBroker(() => info, undefined, rules, () => mismatched, writers);
  assert.equal(decide(broker, "marshal.bots.memory.apply").code, "bot_owner_mismatch");
  assert.equal(decide(broker, "marshal.tool.remember").code, "bot_owner_mismatch");
  assert.equal(decide(broker, "marshal.bots.memory.read").decision, "allow", "a plugin read is not a memory write");
  mismatched = false;
  assert.equal(decide(broker, "marshal.bots.memory.apply").decision, "allow", "once the owner matches, the rule decides");
});
