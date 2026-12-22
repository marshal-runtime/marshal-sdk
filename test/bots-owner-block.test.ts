import assert from "node:assert/strict";
import { test } from "node:test";

import { createBotsProvider, type BotsApi } from "../src/bots/host/capabilities.js";
import { BASE_BOT_TOOLS, botBroker } from "../src/bots/host/guards.js";
import { pluginMemoryWriters, pluginToolRules, type BotHostContext, type BotHostPlugin, type BotOperation } from "../src/bots/host/plugins.js";

const SCHEMA = { type: "object", additionalProperties: true };
const ran: string[] = [];
const op = (caller: "bot" | "owner", writesMemory: boolean): BotOperation => ({
  title: "t",
  description: "d",
  caller,
  risk: "low",
  input: SCHEMA,
  output: SCHEMA,
  ...(caller === "bot" ? { roles: ["consolidator" as const] } : {}),
  ...(writesMemory ? { writesMemory: true as const } : {}),
  run: async (call) => (ran.push(`${caller}:${call.bot ?? "-"}`), {}),
});
const plugin: BotHostPlugin = {
  id: "memory",
  operations: {
    "marshal.bots.memory.apply": op("bot", true),
    "marshal.bots.memory.read": op("bot", false),
    "marshal.bots.memory.promote": op("owner", true),
  },
} as BotHostPlugin;

const decide = (broker: ReturnType<typeof botBroker>, name: string) =>
  (broker as unknown as { decide(check: unknown): { decision: string; code?: string } }).decide({ capability: { name }, context: { sessionId: "s-1" }, request: { input: {} } });

test("r4 N9.2: while the owner mismatches, the broker refuses a bot session's writesMemory operation like remember", () => {
  const writers = pluginMemoryWriters([plugin]);
  const rules = pluginToolRules([plugin], BASE_BOT_TOOLS, new Set());
  const info = { bot: "fx", role: "consolidator" as const, ownCapabilities: new Set<string>(), readRoots: [] };
  let mismatched = true;
  const broker = botBroker(() => info, undefined, rules, () => mismatched, writers);
  assert.equal(decide(broker, "marshal.bots.memory.apply").code, "bot_owner_mismatch");
  assert.equal(decide(broker, "marshal.bots.memory.read").decision, "allow", "a plugin read is not a memory write");
  mismatched = false;
  assert.equal(decide(broker, "marshal.bots.memory.apply").decision, "allow", "once the owner matches, the rule decides");
});

test("r4 N9.2: the provider refuses a writesMemory operation whoever calls it, owner and host included", async () => {
  const blocked = new Set(["fx"]);
  const api = { botOfSession: (id: string | undefined) => (id === "bot-session" ? "fx" : undefined) } as unknown as BotsApi;
  const provider = createBotsProvider(api, plugin.operations!, {
    context: async () => ({}) as BotHostContext,
    hasBot: (bot) => bot === "fx" || bot === "ok",
    roleOf: () => "consolidator",
    memoryBlocked: (bot) => (bot === undefined ? blocked.size > 0 : blocked.has(bot)),
  });
  const call = async (name: string, input: Record<string, unknown>, sessionId?: string) => ((await provider.invoke(name, input, (sessionId ? { sessionId } : {}) as never)) as { output: Record<string, unknown> }).output;
  ran.length = 0;
  assert.equal((await call("marshal.bots.memory.promote", { bot: "fx" })).code, "bot_owner_mismatch", "an owner call for a mismatched bot");
  assert.equal((await call("marshal.bots.memory.promote", {})).code, "bot_owner_mismatch", "an owner call with no bot, while any bot mismatches");
  assert.equal((await call("marshal.bots.memory.apply", {}, "bot-session")).code, "bot_owner_mismatch", "a bot session's call");
  assert.equal((await call("marshal.bots.memory.read", {}, "bot-session")).success, true);
  assert.equal((await call("marshal.bots.memory.promote", { bot: "ok" })).success, true, "another bot's owner check passed");
  assert.deepEqual(ran, ["bot:fx", "owner:ok"]);
});
