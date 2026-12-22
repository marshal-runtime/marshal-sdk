import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

import type { QueryFn } from "../src/agent-port.js";
import type { SessionRecord } from "../src/session-store.js";
import { createBotHost, type BotHost } from "../src/bots/host/bot-host.js";
import { acquireHostLock } from "../src/bots/host/host-lock.js";
import { claudeLaunchOptions, ClaudeTokenError } from "../src/bots/host/claude-launch.js";
import { parseBotsConfig, type BotsConfig } from "../src/bots/host/config.js";
import { createBotsProvider, stateKeyProblem } from "../src/bots/host/capabilities.js";
import { botBroker, botCanUseTool, botPreToolUseHook, decideBotCall, prepareBotEnvironment, type BotSessionInfo } from "../src/bots/host/guards.js";
import { botPromptLayer, BOT_LAYER_MAX_CHARS } from "../src/bots/host/prompt-layer.js";
import type { CostRow, KpiRow, RunRow } from "../src/bots/types.js";
import { pluginMemoryWriters, pluginToolRules, type BotHostPlugin } from "../src/bots/host/plugins.js";

const OWNER = "owner@example.com";
const START = Date.parse("2026-11-20T08:00:00.000Z");

function clock() {
  let now = START;
  return { now: () => new Date(now), advance: (ms: number) => (now += ms) };
}

/** A package with one bot `fx`: agent a1 on routine r1 (hourly and manual), capabilities fx.ping and fx.kpi, one KPI. */
function fixturePackage(root: string): string {
  const dir = path.join(root, "fixture-bots");
  fs.mkdirSync(path.join(dir, "prompts"), { recursive: true });
  fs.mkdirSync(path.join(dir, "routines"), { recursive: true });
  fs.writeFileSync(path.join(dir, "prompts", "a1.md"), "You are the fixture agent.\n");
  fs.writeFileSync(
    path.join(dir, "routines", "r1.yaml"),
    ["title: Fixture routine", "triggers:", '  schedules: ["0 * * * *"]', "  timezone: UTC", "  manual: true", "body:", "  extension:", '    id: "@fixture/bots"', "    agent: a1", ""].join("\n"),
  );
  fs.writeFileSync(
    path.join(dir, "runtime-extension.json"),
    JSON.stringify({
      schemaVersion: 1,
      identity: "@fixture/bots",
      version: "0.1.0",
      displayName: "Fixture bots",
      entrypoint: "runtime.cjs",
      moduleFormat: "commonjs-bundle-v1",
      contributes: {
        capabilities: ["fx.ping", "fx.kpi"],
        agents: [
          {
            id: "a1",
            title: "A1",
            description: "The fixture agent.",
            profile: { prompt: "prompts/a1.md", promptMode: "append", mcpServers: [], nativeTools: ["Read"], limits: { timeoutMinutes: 5 } },
            routine: "routines/r1.yaml",
            outputs: [],
          },
        ],
        bots: [
          {
            id: "fx",
            title: "Fixture bot",
            description: "A bot for tests.",
            owner: OWNER,
            agents: ["a1"],
            routines: ["routines/r1.yaml"],
            identity: { displayName: "Fixture" },
            budget: { monthlyUsd: 1 },
            kpis: [
              { id: "k1", title: "K1", unit: "ratio", better: "up", target: 0.8, role: "accountable", primary: true, measure: { capability: "fx.kpi" }, schedule: "0 6 * * *", window: "7d" },
            ],
          },
        ],
      },
    }),
  );
  fs.writeFileSync(path.join(dir, "package.json"), JSON.stringify({ name: "@fixture/bots", version: "0.1.0", private: true, type: "commonjs", main: "runtime.cjs" }));
  fs.writeFileSync(
    path.join(dir, "runtime.cjs"),
    `const OUT = { type: "object", additionalProperties: false, properties: { ok: { type: "boolean" }, value: { type: ["number", "null"] }, sampleSize: { type: "number" }, asOf: { type: "string" } } };
const handlers = {
  "fx.ping": async () => ({ ok: true }),
  "fx.kpi": async (input) => ({ value: 0.5, sampleSize: 3, asOf: String(input.asOf || "") }),
};
module.exports = { activate() {
  const descriptors = Object.keys(handlers).map((name) => ({ protocolVersion: "1.0.0", name, version: "0.1.0", title: name, description: name, inputSchema: { type: "object" }, outputSchema: OUT, permissions: [{ permission: name, risk: "low" }] }));
  return { capabilityProviders: [{ id: "@fixture/bots", version: "0.1.0", list: () => descriptors, get: (name) => descriptors.find((d) => d.name === name), async invoke(name, input) { return { output: await handlers[name](input || {}) }; } }] };
} };
`,
  );
  return dir;
}

/** A stand-in Brain for the host: `knowledge.context` answers as the Brain does, with the node and every memory the owner's credential reads. */
function knowledgeProvider(owner: string) {
  const memory = (id: string, scope: string, access: string[]) => ({ id, kind: "memory", name: id, props: { scope, access } });
  const answer = {
    node: { id: "zyg:table:orders", kind: "table" },
    nodes: [
      { id: "zyg:table:orders", kind: "table" },
      memory("mem_team", "workspace:fixture", ["staff"]),
      memory("mem_mine", "workspace:fixture/bot=fx/tier=episode", [`user:${owner}`]),
      memory("mem_ownws", "workspace:fixture", [`user:${owner}`]),
      memory("mem_private", `person:email=${owner}`, [`user:${owner}`]),
    ],
  };
  const descriptor = {
    protocolVersion: "1.0.0",
    name: "knowledge.context",
    version: "0.1.0",
    title: "context",
    description: "context",
    inputSchema: { type: "object" },
    outputSchema: { type: "object", additionalProperties: false, properties: { node: { type: "object" }, nodes: { type: "array" } } },
    permissions: [{ permission: "knowledge.context", risk: "low" }],
  };
  return () => ({ id: "fixture.knowledge", version: "0.1.0", list: () => [descriptor], get: (name: string) => (name === descriptor.name ? descriptor : undefined), invoke: async () => ({ output: answer }) }) as never;
}

/** A package with no bot that offers `knowledge.schema` in the Brain extension's real shape ({ cloud: { status, caller }, result }), naming the signed-in person (the host's owner check calls it). */
function schemaPackage(root: string, caller: string): string {
  const dir = path.join(root, "schema-fixture");
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, "runtime-extension.json"), JSON.stringify({ schemaVersion: 1, identity: "@fixture/schema", version: "0.1.0", displayName: "Fixture schema", entrypoint: "runtime.cjs", moduleFormat: "commonjs-bundle-v1", contributes: { capabilities: ["knowledge.schema"] } }));
  fs.writeFileSync(path.join(dir, "package.json"), JSON.stringify({ name: "@fixture/schema", version: "0.1.0", private: true, type: "commonjs", main: "runtime.cjs" }));
  fs.writeFileSync(
    path.join(dir, "runtime.cjs"),
    `const descriptor = { protocolVersion: "1.0.0", name: "knowledge.schema", version: "0.1.0", title: "schema", description: "schema", inputSchema: { type: "object" }, outputSchema: { type: "object", additionalProperties: false, properties: { cloud: { type: "object", additionalProperties: false, properties: { status: { type: "string" }, caller: { type: "string" } } }, result: { type: "object" } } }, permissions: [{ permission: "knowledge.schema", risk: "low" }] };
module.exports = { activate() { return { capabilityProviders: [{ id: "@fixture/schema", version: "0.1.0", list: () => [descriptor], get: (name) => (name === descriptor.name ? descriptor : undefined), async invoke() { return { output: { cloud: { status: "ok", caller: ${JSON.stringify(caller)} }, result: {} } }; } }] }; } };
`,
  );
  return dir;
}

function setup(extra: { owner?: string; caller?: string } = {}) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "marshal-sdk-bots-")));
  const workspace = path.join(root, "workspace");
  fs.mkdirSync(workspace);
  const tokenFile = path.join(root, "token");
  fs.writeFileSync(tokenFile, "token-one");
  fs.writeFileSync(`${tokenFile}.expires`, new Date(START + 3 * 3_600_000).toISOString());
  const config: BotsConfig = parseBotsConfig({
    packages: [fixturePackage(root), ...(extra.caller ? [schemaPackage(root, extra.caller)] : [])],
    workspace: { name: "fixture", root: workspace },
    stateRoot: path.join(root, "state"),
    outRoot: path.join(root, "out"),
    claude: { tokenFile, configDir: path.join(root, "claude-home") },
    overrides: { scheduler: false, ...(extra.owner ? { owner: { fx: extra.owner } } : {}) },
  });
  return { root, workspace, tokenFile, config };
}

interface Seen {
  prompts: string[];
  options: Record<string, any>[];
  calls: { target: string; result: any }[];
}

/** A backend whose turns call `script` capabilities through the session's own marshal server, then answer with a cost. */
function backend(script: { target: string; input?: unknown; source?: string }[] = [], costUsd = 0.6): { query: QueryFn; seen: Seen } {
  const seen: Seen = { prompts: [], options: [], calls: [] };
  let count = 0;
  const query: QueryFn = ({ prompt, options }) =>
    (async function* () {
      seen.prompts.push(String(prompt));
      seen.options.push(options);
      yield { type: "system", subtype: "init", session_id: (options.resume as string | undefined) ?? `native-${++count}` };
      const tools = (options.mcpServers as any).marshal.instance._registeredTools;
      for (const step of script) {
        const result = await tools.runtime_exec.handler(step.source ? { targetType: "inline_module", source: step.source, input: step.input ?? {} } : { targetType: "operation", target: step.target, input: step.input ?? {} }, {});
        seen.calls.push({ target: step.target, result: JSON.parse(result.content[0].text) });
      }
      yield { type: "result", subtype: "success", is_error: false, result: "done", usage: { input_tokens: 10, output_tokens: 5 }, total_cost_usd: costUsd };
    })();
  return { query, seen };
}

async function start(config: BotsConfig, query: QueryFn, time = clock()): Promise<BotHost> {
  return createBotHost({ config, query, now: time.now, kit: false, startScheduler: false, env: {} });
}

async function idle(botHost: BotHost, sessionId: string): Promise<SessionRecord> {
  for (let i = 0; i < 200; i += 1) {
    const session = botHost.host.sessions.get(sessionId);
    if (session && session.state !== "running") return session;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error(`session ${sessionId} did not finish`);
}

async function settle(ms = 200) {
  await new Promise((resolve) => setTimeout(resolve, ms));
}

const fxInfo = (root: string, role: BotSessionInfo["role"] = "work"): BotSessionInfo => ({ bot: "fx", role, ownCapabilities: new Set(["fx.ping"]), readRoots: [path.join(root, "workspace"), path.join(root, "out", "fx")] });

test("bots.json: unknown keys and relative paths fail", () => {
  const { config } = setup();
  assert.throws(() => parseBotsConfig({ ...config, extra: 1 }), /extra|Unrecognized/i);
  assert.throws(() => parseBotsConfig({ ...config, stateRoot: "relative/state" }), /absolute/);
});

test("environment: API key variables are removed by name; allowed builtins refuse to start", () => {
  const env: NodeJS.ProcessEnv = { CLAUDE_API_KEY: "x", ANTHROPIC_API_KEY: "y", PATH: "/bin" };
  assert.deepEqual(prepareBotEnvironment(env).sort(), ["ANTHROPIC_API_KEY", "CLAUDE_API_KEY"]);
  assert.equal(env.CLAUDE_API_KEY, undefined);
  assert.equal(env.PATH, "/bin");
  assert.throws(() => prepareBotEnvironment({ MARSHAL_RUNTIME_ALLOWED_BUILTINS: "fs" }), /MARSHAL_RUNTIME_ALLOWED_BUILTINS/);
});

test("broker: a bot calls only its own capabilities and the bot tools, within their rules", () => {
  const info = fxInfo("/tmp/x");
  const allowed = (name: string, input: Record<string, unknown> = {}) => decideBotCall(info, name, input).decision === "allow";
  assert.ok(allowed("fx.ping"));
  assert.ok(allowed("marshal.bots.state.put", { key: "a", value: 1 }));
  assert.ok(allowed("marshal.tool.recordDecision", { kind: "gap", text: "x" }));
  assert.ok(!allowed("marshal.tool.recordDecision", { kind: "gap", text: "x", to: ["file"] }));
  assert.ok(!allowed("marshal.tool.askUser", { question: "x", to: ["bot:other"] }));
  for (const name of ["marshal.agent.launch", "marshal.tool.startLane", "marshal.tool.runAutomationNow", "runtime.schedules.create", "memory.recall", "marshal.link.call", "knowledge.refine", "marshal.bots.pause", "other.capability"]) {
    assert.ok(!allowed(name), name);
  }
  assert.ok(!allowed("marshal.tool.remember", { fact: "x", category: "preference" }));
  assert.ok(!allowed("marshal.tool.remember", { fact: "x", alwaysOn: true }));
  assert.ok(allowed("marshal.tool.remember", { fact: "x", replaces: "mem-1" }), "replaces passes to the slice route, whose fence decides");
  assert.ok(!allowed("marshal.tool.forget", { id: "mem-1" }));
  assert.ok(allowed("marshal.tool.remember", { fact: "x", category: "fact" }));
  assert.ok(!allowed("knowledge.search", { query: "x" }));
  assert.ok(!allowed("knowledge.search", { query: "x", kinds: ["code", "memory"] }));
  assert.ok(allowed("knowledge.search", { query: "x", kinds: ["code", "entity"] }));
  assert.ok(!allowed("knowledge.context", { target: { kind: "node", id: "cloud:memory:mem-1" } }));
  assert.ok(allowed("knowledge.context", { target: { kind: "node", id: "zyg:code:dags/a.py" } }));
  assert.ok(!allowed("knowledge.path", { from: { kind: "node", id: "cloud:memory:m" }, to: { kind: "node", id: "zyg:code:x" } }));
  // knowledge.path takes id strings, with or without the cloud: prefix.
  assert.ok(!allowed("knowledge.path", { from: "cloud:memory:mem-1", to: "zyg:code:x" }));
  assert.ok(!allowed("knowledge.path", { from: "zyg:code:x", to: "memory:mem-1" }));
  assert.ok(allowed("knowledge.path", { from: "zyg:code:x", to: "zyg:entity:table/orders" }));
  assert.ok(!allowed("knowledge.context", { target: { kind: "node", id: "memory:mem-1" } }));
  assert.ok(!allowed("knowledge.impact", { target: { kind: "node", id: 42 } }), "an unreadable id is refused");
  assert.ok(allowed("knowledge.context", { target: { kind: "code", path: "dags/a.py" } }));
  assert.ok(!allowed("marshal.tool.remember", { fact: "x", appliesTo: "workspace" }));
  assert.ok(allowed("marshal.tool.remember", { fact: "x", appliesTo: "bot" }));
  // The bot's extension emits its own events as the host; a bot session emits nothing.
  for (const event of ["bot.fx.incident", "bot.other.x", "session.idle"]) assert.ok(!allowed("marshal.events.emit", { event }), event);
});

test("broker: each role has its own tools, and plugin rules add capabilities by role (v3 C9)", () => {
  const rules = { "marshal.bots.memory.apply": { roles: ["consolidator"] as const }, "marshal.bots.slack.reply": { roles: ["chat"] as const, check: (input: Record<string, unknown>) => (input.channel !== undefined ? { reason: "no channel", code: "bot_destination" } : undefined) } };
  const decide = (role: BotSessionInfo["role"], name: string, input: Record<string, unknown> = {}) => decideBotCall(fxInfo("/tmp/x", role), name, input, rules);
  const allowed = (role: BotSessionInfo["role"], name: string, input: Record<string, unknown> = {}) => decide(role, name, input).decision === "allow";
  // work: unchanged.
  assert.ok(allowed("work", "marshal.tool.remember", { fact: "x" }));
  assert.ok(allowed("work", "fx.ping"));
  assert.ok(!allowed("work", "marshal.bots.memory.apply"));
  assert.ok(!allowed("work", "marshal.bots.slack.reply", { text: "x" }));
  // chat: reads and its reply only.
  for (const name of ["marshal.tool.recall", "knowledge.schema", "marshal.bots.self", "fx.ping"]) assert.ok(allowed("chat", name), name);
  for (const name of ["marshal.tool.remember", "marshal.tool.forget", "marshal.bots.state.get", "marshal.bots.state.put", "marshal.tool.recordDecision", "marshal.tool.askUser"]) {
    assert.ok(!allowed("chat", name), name);
    assert.equal((decide("chat", name) as { code?: string }).code, name === "marshal.tool.forget" ? "bot_not_allowed" : "bot_role", name);
  }
  assert.ok(allowed("chat", "marshal.bots.slack.reply", { text: "x" }));
  assert.ok(!allowed("chat", "marshal.bots.slack.reply", { text: "x", channel: "C1" }), "a rule's check refuses");
  // consolidator: its plugin's capabilities only; no recall (r4 m9), no own capabilities.
  assert.ok(allowed("consolidator", "marshal.bots.memory.apply"));
  for (const name of ["marshal.tool.recall", "marshal.tool.remember", "fx.ping", "knowledge.search", "marshal.bots.state.get"]) assert.ok(!allowed("consolidator", name), name);
});

test("broker: knowledge.context, impact and path are refused inside a TypeScript block, where the host cannot filter their answer", () => {
  const info = fxInfo("/tmp/x");
  const input = { target: { kind: "node", id: "zyg:table:orders" }, from: "zyg:table:a", to: "zyg:table:b" };
  for (const name of ["knowledge.context", "knowledge.impact", "knowledge.path"]) {
    assert.equal(decideBotCall(info, name, input).decision, "allow", `${name} on its own`);
    const nested = decideBotCall(info, name, input, {}, { nested: true });
    assert.deepEqual([nested.decision, (nested as { code?: string }).code], ["deny", "bot_nested"], name);
  }
  // Everything else a TypeScript block calls is decided as before.
  for (const name of ["marshal.tool.recall", "knowledge.search", "knowledge.schema", "fx.ping"]) assert.equal(decideBotCall(info, name, { query: "x", kinds: ["code"] }, {}, { nested: true }).decision, "allow", name);
});

test("broker: a call is nested when the runtime's lineage or scope names a parent execution", () => {
  const sessions = new Map([["s1", fxInfo("/tmp/x")]]);
  const broker = botBroker((id) => (id ? sessions.get(id) : undefined));
  const decide = (context: Record<string, unknown>) => broker.decide({ capability: { name: "knowledge.context" }, request: { input: { target: { kind: "node", id: "zyg:table:orders" } } }, context: { scope: { sessionId: "s1" }, ...context } } as never) as { decision: string; code?: string };
  assert.equal(decide({}).decision, "allow");
  assert.equal(decide({ lineage: { rootExecutionId: "e1", depth: 0 } }).decision, "allow");
  assert.equal(decide({ lineage: { rootExecutionId: "e1", parentExecutionId: "e1", depth: 1 } }).code, "bot_nested");
  assert.equal(decide({ lineage: { rootExecutionId: "e1", depth: 2 } }).code, "bot_nested");
  assert.equal(decide({ scope: { sessionId: "s1", parentExecutionId: "e1" } }).code, "bot_nested");
});

test("bot host: a bot session cannot run a TypeScript block unless a plugin rule adds it", async () => {
  const { config } = setup();
  const { query, seen } = backend([{ target: "module", source: 'export default async (input, context) => context.runtime.invoke("fx.ping", {});' }]);
  const botHost = await start(config, query);
  const [sessionId] = (await botHost.api.runNow("fx", { routine: "r1" })).sessionIds;
  await idle(botHost, sessionId!);
  await settle();
  const module = seen.calls.find((call) => call.target === "module")?.result;
  assert.equal(module?.status, "denied", JSON.stringify(module));
  assert.equal(module.error.code, "bot_not_allowed");
  await botHost.dispose();
});

test("bot host: the plugin context's memoryWritesBlocked is true for a bot whose owner does not match the Brain's signed-in person, and false otherwise", async () => {
  const blockedFor = async (caller: string) => {
    const { config } = setup({ caller });
    let context: Parameters<NonNullable<BotHostPlugin["start"]>>[0] | undefined;
    const botHost = await createBotHost({ config, query: backend().query, now: clock().now, kit: false, startScheduler: false, env: {}, plugins: [{ id: "probe", start: async (given) => void (context = given) }] });
    try {
      return { fx: context!.memoryWritesBlocked!("fx"), other: context!.memoryWritesBlocked!("nobody") };
    } finally {
      await botHost.dispose();
    }
  };
  assert.deepEqual(await blockedFor("someone.else@example.com"), { fx: true, other: false });
  assert.deepEqual(await blockedFor(OWNER), { fx: false, other: false });
  assert.deepEqual(await blockedFor(`  ${OWNER.toUpperCase()} `), { fx: false, other: false });
  assert.deepEqual(await blockedFor("   "), { fx: true, other: false });
});

test("bot host: a bot session with an unknown role label gets chat, the narrowest role (the consolidator writes memory since M3)", async () => {
  const { config } = setup();
  let context: Parameters<NonNullable<BotHostPlugin["start"]>>[0] | undefined;
  const botHost = await createBotHost({ config, query: backend().query, now: clock().now, kit: false, startScheduler: false, env: {}, plugins: [{ id: "probe", start: async (given) => void (context = given) }] });
  try {
    const roleWith = (labels: Record<string, string>) =>
      context!.roleOfSession(botHost.host.sessions.create({ title: "t", runtime: "claude", native: { kind: "claude", cwd: config.workspace.root }, labels }).id);
    assert.equal(roleWith({ bot: "fx", botRole: "nonsense" }), "chat");
    assert.equal(roleWith({ bot: "fx", botRole: "consolidator" }), "consolidator");
    assert.equal(roleWith({ bot: "fx" }), "work");
    assert.equal(roleWith({ bot: "nobody", botRole: "nonsense" }), undefined);
  } finally {
    await botHost.dispose();
  }
});

test("bot host: the bot's own slice reads (marshal.bots.memory.*) skip the knowledge filter; a knowledge answer in the same session is still filtered", async () => {
  const boss = "boss@example.com";
  const { config } = setup({ owner: boss });
  const rows = [
    { id: "mem_slice_a", text: "pattern a", createdAt: "2026-12-01T00:00:00.000Z", links: [] },
    { id: "mem_slice_b", text: "pattern b", createdAt: "2026-12-01T00:00:00.000Z", links: [] },
  ];
  const plugin: BotHostPlugin = {
    id: "memlist",
    operations: {
      "marshal.bots.memory.list": {
        title: "List",
        description: "Lists the slice.",
        caller: "bot",
        risk: "low",
        roles: ["work"],
        input: { type: "object", additionalProperties: false, properties: {} },
        output: { type: "object", additionalProperties: false, properties: { success: { type: "boolean" }, rows: { type: "array" } } },
        run: async () => ({ rows }),
      },
    },
  };
  const { query, seen } = backend([{ target: "marshal.bots.memory.list" }, { target: "knowledge.context", input: { target: { kind: "node", id: "zyg:table:orders" } } }]);
  const botHost = await createBotHost({ config, query, now: clock().now, kit: false, startScheduler: false, env: {}, providerSources: [knowledgeProvider(boss)], plugins: [plugin] });
  try {
    const [sessionId] = (await botHost.api.runNow("fx", { routine: "r1" })).sessionIds;
    await idle(botHost, sessionId!);
    await settle();
    const listed = seen.calls.find((call) => call.target === "marshal.bots.memory.list")?.result;
    assert.equal(listed?.status, "success", JSON.stringify(listed));
    assert.deepEqual(listed.result.output.rows.map((row: { id: string }) => row.id), ["mem_slice_a", "mem_slice_b"], "slice rows carry no scope or access; the slice route filtered them already");
    const answer = seen.calls.find((call) => call.target === "knowledge.context")?.result;
    assert.deepEqual(answer?.result.output.nodes.map((node: { id: string }) => node.id), ["zyg:table:orders", "mem_team", "mem_mine"], "a knowledge answer is still filtered");
  } finally {
    await botHost.dispose();
  }
});

test("bot host: knowledge answers lose the memories a bot may not see (the owner's override applies), and the runtime really marks a TypeScript block's call as nested", async () => {
  const boss = "boss@example.com";
  const { config } = setup({ owner: boss });
  const nested = `export default async (input, context) => {
  const out: Record<string, string> = {};
  try { await context.runtime.invoke("knowledge.context", { target: { kind: "node", id: "zyg:table:orders" } }); out.context = "allowed"; } catch (error) { out.context = String(error.code) + ": " + String(error.message); }
  try { await context.runtime.invoke("fx.ping", {}); out.ping = "allowed"; } catch (error) { out.ping = "denied"; }
  return out;
};`;
  const { query, seen } = backend([{ target: "knowledge.context", input: { target: { kind: "node", id: "zyg:table:orders" } } }, { target: "module", source: nested }]);
  const botHost = await createBotHost({ config, query, now: clock().now, kit: false, startScheduler: false, env: {}, providerSources: [knowledgeProvider(boss)], plugins: [{ id: "tsblocks", toolRules: { "runtime.inline_module.execute": { roles: ["work"] } } }] });
  try {
  const [sessionId] = (await botHost.api.runNow("fx", { routine: "r1" })).sessionIds;
  await idle(botHost, sessionId!);
  await settle();
  const answer = seen.calls.find((call) => call.target === "knowledge.context")?.result;
  assert.equal(answer?.status, "success", JSON.stringify(answer));
  assert.deepEqual(
    answer.result.output.nodes.map((node: { id: string }) => node.id),
    ["zyg:table:orders", "mem_team", "mem_mine"],
    "the bot's own owner-private row (the override owner's) and the team row stay; the owner's workspace row, a person-scope row are gone",
  );
  const module = seen.calls.find((call) => call.target === "module")?.result;
  assert.equal(module?.status, "success", JSON.stringify(module));
  const value = module.result.output.value as { ping?: string; context?: string };
  assert.equal(value.ping, "allowed", JSON.stringify(module).slice(0, 1500));
  assert.match(String(value.context), /^bot_nested: /, "the runtime's lineage reaches the broker for a call made inside a TypeScript block");
  assert.match(String(value.context), /not inside TypeScript/);
  // A caller that is not a bot session sees the whole answer.
  const whole = (await botHost.host.invoke("knowledge.context", { target: { kind: "node", id: "zyg:table:orders" } })) as { nodes: { id: string }[] };
  assert.equal(whole.nodes.length, 5);
  } finally {
    await botHost.dispose();
  }
});

test("state keys: a plugin's reserved prefixes are out of reach for read, write and listing", () => {
  const reserved = ["host/", "slack"];
  for (const use of ["read", "write", "prefix"] as const) {
    assert.match(stateKeyProblem("host/slack/channel.json".replace(".json", ""), use, reserved) ?? "", /bot host/, use);
    assert.match(stateKeyProblem("slack/channel", use, reserved) ?? "", /bot host/, use);
    assert.match(stateKeyProblem(use === "prefix" ? "slack/" : "slack", use, reserved) ?? "", /bot host/, use);
  }
  assert.equal(stateKeyProblem("slackers/x", "read", reserved), undefined);
  assert.equal(stateKeyProblem("", "prefix", reserved), undefined);
});

test("state keys: no empty, '.' or '..' segment, and ext/ is read-only for bot sessions", () => {
  assert.equal(stateKeyProblem("watch/last", "write"), undefined);
  assert.equal(stateKeyProblem("ext/incidents/a", "read"), undefined);
  assert.match(stateKeyProblem("ext/incidents/a", "write") ?? "", /extension/);
  assert.match(stateKeyProblem("ext", "write") ?? "", /extension/);
  assert.equal(stateKeyProblem("extra/x", "write"), undefined);
  for (const key of ["x/../../host/automations/automations", "a//b", "a/./b", "..", "Bad"]) assert.ok(stateKeyProblem(key, "read"), key);
  assert.equal(stateKeyProblem("", "prefix"), undefined);
  assert.equal(stateKeyProblem("ext/incidents/", "prefix"), undefined);
  assert.ok(stateKeyProblem("../", "prefix"));
});

test("PreToolUse hook: the same path rule as the permission handler, as a deny decision", async () => {
  const { root } = setup();
  const hook = botPreToolUseHook(fxInfo(root), path.join(root, "workspace"));
  const denied = async (tool_name: string, tool_input: Record<string, unknown>) => Boolean(((await hook({ tool_name, tool_input })) as any).hookSpecificOutput);
  assert.equal(await denied("Read", { file_path: path.join(root, "workspace", "a.py") }), false);
  assert.equal(await denied("Read", { file_path: "/proc/self/environ" }), true);
  assert.equal(await denied("Read", { file_path: path.join(root, "token") }), true);
  assert.equal(await denied("Grep", { pattern: "x", path: "/etc" }), true);
  assert.equal(await denied("Glob", { pattern: "../**" }), true);
  assert.equal(await denied("Bash", { command: "echo hi" }), true);
  assert.equal(await denied("WebFetch", { url: "https://example.com" }), true);
  assert.equal(await denied("mcp__playwright__browser_navigate", {}), true);
  assert.equal(await denied("mcp__marshal__runtime_exec", {}), false);
});

test("canUseTool: marshal tools pass, reads and searches stay under the bot's roots, everything else is refused", async () => {
  const { root } = setup();
  const info = fxInfo(root);
  const handler = botCanUseTool((id) => (id === "bot-session" ? info : undefined), path.join(root, "workspace"));
  const decide = async (request: Record<string, unknown>, sessionId = "bot-session") => (await handler(request as never, { sessionId })).kind;
  assert.equal(await decide({ kind: "custom-tool", toolName: "runtime_exec", arguments: {} }), "approve-once");
  assert.equal(await decide({ kind: "read", toolName: "Read", path: path.join(root, "workspace", "a.py") }), "approve-once");
  assert.equal(await decide({ kind: "read", toolName: "Read", path: path.join(root, "out", "fx", "report.md") }), "approve-once");
  assert.equal(await decide({ kind: "read", toolName: "Read", path: "/proc/self/environ" }), "reject");
  assert.equal(await decide({ kind: "read", toolName: "Read", path: path.join(root, "workspace", "..", "token") }), "reject");
  assert.equal(await decide({ kind: "custom-tool", toolName: "Grep", arguments: { pattern: "x" } }), "approve-once");
  assert.equal(await decide({ kind: "custom-tool", toolName: "Grep", arguments: { pattern: "x", path: "/etc" } }), "reject");
  assert.equal(await decide({ kind: "custom-tool", toolName: "Glob", arguments: { pattern: "/etc/*" } }), "reject");
  assert.equal(await decide({ kind: "custom-tool", toolName: "Glob", arguments: { pattern: "../**" } }), "reject");
  assert.equal(await decide({ kind: "shell", toolName: "Bash", command: "echo hi" }), "reject");
  assert.equal(await decide({ kind: "write", toolName: "Write", path: path.join(root, "workspace", "a") }), "reject");
  assert.equal(await decide({ kind: "mcp", toolName: "browser_navigate", serverName: "playwright" }), "reject");
  assert.equal(await decide({ kind: "shell", toolName: "Bash", command: "echo hi" }, "not-a-bot"), "approve-once");
  const link = path.join(root, "workspace", "escape");
  fs.symlinkSync(root, link);
  assert.equal(await decide({ kind: "read", toolName: "Read", path: path.join(link, "token") }), "reject");
});

test("launch options: the token file is read on every turn, API keys are removed, no project settings, short tokens refuse", () => {
  const { root, tokenFile } = setup();
  let now = new Date(START);
  const problems: string[] = [];
  const session = { id: "s1", labels: { bot: "fx", agent: "a1" } } as unknown as SessionRecord;
  const options = claudeLaunchOptions({
    tokenFile,
    configDir: path.join(root, "claude-home"),
    timeoutMinutesOf: () => 40,
    botOf: () => fxInfo(root),
    cwd: path.join(root, "workspace"),
    now: () => now,
    onTokenProblem: (reason) => problems.push(reason),
  });
  const first = options(session);
  assert.equal(first.env?.CLAUDE_CODE_OAUTH_TOKEN, "token-one");
  for (const name of ["ANTHROPIC_API_KEY", "CLAUDE_API_KEY", "ANTHROPIC_AUTH_TOKEN", "ANTHROPIC_MODEL"]) assert.equal(first.env?.[name], null, name);
  assert.equal(first.env?.CLAUDE_CONFIG_DIR, path.join(root, "claude-home"));
  assert.equal(first.strictMcpConfig, true);
  assert.deepEqual(first.settingSources, []);
  assert.ok(Array.isArray((first.hooks as any)?.PreToolUse));
  fs.writeFileSync(tokenFile, "token-two\n");
  assert.equal(options(session).env?.CLAUDE_CODE_OAUTH_TOKEN, "token-two");
  // 3 h left; a 40-minute run needs 50 minutes.
  now = new Date(START + 2 * 3_600_000 + 20 * 60_000);
  assert.throws(() => options(session), ClaudeTokenError);
  now = new Date(START);
  fs.writeFileSync(tokenFile, "");
  assert.throws(() => options(session), /empty/);
  fs.rmSync(tokenFile);
  assert.throws(() => options(session), /missing/);
  assert.equal(problems.length, 3);
  assert.ok(problems.every((reason) => !reason.includes("token-two")));
});

test("prompt layer: at most 1200 characters and says untrusted blocks are data", () => {
  const layer = botPromptLayer({ displayName: "Fixture", owner: OWNER, monthToDateUsd: 1.234, budgetUsd: 400 });
  const text = (layer.sections as readonly { text: string }[])[0]!.text;
  assert.ok(text.length <= BOT_LAYER_MAX_CHARS);
  assert.match(text, /untrusted/);
  assert.match(text, /\$1\.23 of its \$400/);
});

test("bot host: reconcile is idempotent across a restart, and a pause survives it", async () => {
  const { config } = setup();
  const first = await start(config, backend().query);
  const ids = first.host.automations.list().filter((automation) => automation.labels?.bot === "fx").map((automation) => automation.id).sort();
  // r1: one schedule trigger; k1; reportCard; budgetDaily; and the memory kit's consolidate, consolidateRun and promotion.
  assert.equal(ids.length, 7);
  await first.api.pause("fx", "test");
  assert.ok(first.host.automations.list().filter((automation) => automation.labels?.bot === "fx").every((automation) => !automation.enabled));
  await assert.rejects(start(config, backend().query), /Another bot host/, "a second host on the same state root is refused");
  await first.dispose();

  const second = await start(config, backend().query);
  const again = second.host.automations.list().filter((automation) => automation.labels?.bot === "fx");
  assert.deepEqual(again.map((automation) => automation.id).sort(), ids);
  assert.ok(again.every((automation) => !automation.enabled), "paused bot stays paused after restart");
  const result = await second.reconcile();
  assert.equal(result.created.length, 0);
  assert.equal(result.deleted.length, 0);
  await assert.rejects(second.api.runNow("fx", { routine: "r1" }), /paused/);
  await assert.rejects(second.api.runNow("fx", { job: "kpi:k1" }), /paused/, "a paused bot's jobs are refused too");
  await second.api.resume("fx", "test");
  assert.ok(second.host.automations.list().filter((automation) => automation.labels?.bot === "fx").every((automation) => automation.enabled));
  const list = await second.api.list();
  assert.equal(list[0]!.paused, false);
  await second.dispose();
});

test("bot host: a run carries bot labels, the bot prompt and token env, is brokered, and writes run and cost rows", async () => {
  const { config, root } = setup();
  const { query, seen } = backend([
    { target: "fx.ping" },
    { target: "marshal.bots.state.put", input: { key: "watch/last", value: { n: 1 } } },
    { target: "marshal.agent.launch", input: { task: "x" } },
    { target: "marshal.events.emit", input: { event: "bot.other.x" } },
    { target: "marshal.bots.pause", input: { bot: "fx" } },
    { target: "marshal.bots.state.put", input: { key: "x/../../../host/escape", value: 1 } },
  ]);
  const botHost = await start(config, query);
  const [sessionId] = (await botHost.api.runNow("fx", { routine: "r1" })).sessionIds;
  const session = await idle(botHost, sessionId!);
  await settle();
  assert.equal(session.labels.bot, "fx");
  assert.equal(session.labels.botExtension, "@fixture/bots");
  const options = seen.options[0]!;
  assert.match(JSON.stringify(options.systemPrompt ?? ""), /## You are a bot/);
  assert.equal(options.env.CLAUDE_CODE_OAUTH_TOKEN, "token-one");
  assert.equal(options.env.ANTHROPIC_API_KEY, undefined);
  assert.equal(options.strictMcpConfig, true);
  assert.deepEqual(options.settingSources, []);
  const status = (target: string) => seen.calls.find((call) => call.target === target)?.result?.status;
  assert.equal(status("fx.ping"), "success");
  assert.equal(status("marshal.bots.state.put"), "success");
  assert.notEqual(status("marshal.agent.launch"), "success");
  assert.notEqual(status("marshal.events.emit"), "success");
  const pauseCall = seen.calls.find((call) => call.target === "marshal.bots.pause")?.result;
  assert.ok(pauseCall?.status !== "success" || pauseCall?.result?.output?.success === false, "a bot cannot pause itself");
  assert.deepEqual(await botHost.runState.get("fx", "watch/last"), { n: 1 });
  const escape = seen.calls.filter((call) => call.target === "marshal.bots.state.put").at(-1)?.result;
  assert.ok(escape?.status !== "success" || escape?.result?.output?.success === false, "a traversal key is refused");
  assert.equal(fs.existsSync(path.join(config.stateRoot, "host", "escape.json")), false);
  const rows = await botHost.ledger.query({ label: { key: "bot", value: "fx" } });
  const cost = rows.find((row): row is CostRow => row.kind === "cost" && row.id === sessionId);
  assert.ok(cost, "cost row");
  assert.equal(cost!.costUsd, 0.6);
  assert.equal(cost!.rootSessionId, sessionId);
  const run = rows.filter((row): row is RunRow => row.kind === "run").at(-1);
  assert.equal(run?.state, "finished");
  assert.equal(run?.outcome, "completed");
  // $0.60 of a $1 budget: one notice at the highest crossed threshold (0.5), on the bot's own desk.
  const outbox = path.join(root, "out", "fx", "desk", "outbox");
  await settle(300);
  const notices = fs.existsSync(outbox) ? fs.readdirSync(outbox) : [];
  assert.equal(notices.length, 1, `one budget notice, got ${notices.length}`);
  assert.equal(rows.filter((row) => row.kind === "budget").length + (await botHost.ledger.query({ kinds: ["budget"] })).length > 0, true);
  // Never held: the next run still launches.
  const [next] = (await botHost.api.runNow("fx", { routine: "r1" })).sessionIds;
  await idle(botHost, next!);
  await botHost.dispose();
});

test("bot host: a missing token fails the run and raises one gap on the bot's desk", async () => {
  const { config, root, tokenFile } = setup();
  const botHost = await start(config, backend().query);
  fs.writeFileSync(tokenFile, "");
  const [first] = (await botHost.api.runNow("fx", { routine: "r1" })).sessionIds;
  const failed = await idle(botHost, first!);
  assert.equal(failed.state, "failed");
  const [second] = (await botHost.api.runNow("fx", { routine: "r1" })).sessionIds;
  await idle(botHost, second!);
  await settle();
  const outbox = path.join(root, "out", "fx", "desk", "outbox");
  const gaps = fs.readdirSync(outbox).map((file) => JSON.parse(fs.readFileSync(path.join(outbox, file), "utf8")) as { text: string });
  assert.equal(gaps.filter((entry) => /token/i.test(entry.text)).length, 1, "one gap per hour");
  await botHost.dispose();
});

test("bot host: the KPI job writes a kpi row; self reports it", async () => {
  const { config } = setup();
  const botHost = await start(config, backend().query);
  assert.deepEqual(await botHost.api.runNow("fx", { job: "kpi:k1" }), { sessionIds: [], job: botHost.host.automations.list().find((automation) => automation.labels?.botSource === "kpi:k1")!.id });
  await assert.rejects(botHost.api.runNow("fx", { job: "routine:r1" }), /not a bot job/);
  await assert.rejects(botHost.api.runNow("fx", { job: "kpi:nope" }), /has no job kpi:nope/);
  const provider = createBotsProvider(botHost.api);
  const call = async (input: unknown) => ((await provider.invoke("marshal.bots.runNow", input, {} as never)) as { output: { success: boolean; error?: string } }).output;
  assert.match((await call({ bot: "fx", routine: "r1", job: "kpi:k1" })).error ?? "", /exactly one/);
  assert.match((await call({ bot: "fx" })).error ?? "", /exactly one/);
  await settle();
  const kpis = (await botHost.ledger.query({ kinds: ["kpi"] })) as KpiRow[];
  assert.equal(kpis.length, 1);
  assert.equal(kpis[0]!.value, 0.5);
  assert.equal(kpis[0]!.sampleSize, 3);
  const self = await botHost.api.self("fx");
  assert.deepEqual((self.accountableKpi as { value: number }).value, 0.5);
  await botHost.dispose();
});

const SCHEMA = { type: "object", additionalProperties: false, properties: { success: { type: "boolean" }, error: { type: "string" }, bot: { type: ["string", "null"] } } };

function fxPlugin(events: Record<string, number>, extra: Partial<BotHostPlugin> = {}): BotHostPlugin {
  return {
    id: "fxplugin",
    units: (bot) => [
      { source: "fxjob", triggerIndex: 0, signature: "s1", role: "consolidator", input: { name: `${bot.entry.id} fxjob`, job: { id: "fx.plugin.job", input: { bot: bot.entry.id } }, triggerType: "schedule", schedule: "30 2 * * *", timezone: "UTC" } as never },
    ],
    jobs: {
      "fx.plugin.job": async (_request, context) => {
        events.jobs = (events.jobs ?? 0) + 1;
        events.contextBots = context.bots.size;
      },
    },
    operations: {
      "marshal.bots.fxplugin.mine": { title: "Mine", description: "A consolidator-only operation.", caller: "bot", risk: "low", roles: ["consolidator"], input: SCHEMA, output: SCHEMA, run: async () => ({}) },
      "marshal.bots.fxplugin.owner": { title: "Owner", description: "An owner operation.", caller: "owner", risk: "low", input: SCHEMA, output: SCHEMA, run: async (call) => ({ bot: call.bot ?? null }) },
    },
    reservedStatePrefixes: ["host/"],
    promptLines: (_bot, role) => [`PLUGIN LINE for ${role}`],
    onSessionEvent: () => {
      events.sessionEvents = (events.sessionEvents ?? 0) + 1;
    },
    start: async () => {
      events.start = (events.start ?? 0) + 1;
    },
    stop: () => {
      events.stop = (events.stop ?? 0) + 1;
    },
    ...extra,
  };
}

test("bot host: a plugin brings units, jobs, operations, rules, reserved state, prompt lines and session events (v3 §6)", async () => {
  const { config } = setup();
  const events: Record<string, number> = {};
  const { query, seen } = backend([{ target: "marshal.bots.state.get", input: { key: "host/slack/channel" } }, { target: "marshal.bots.fxplugin.mine" }, { target: "marshal.bots.state.put", input: { key: "watch/last", value: 1 } }]);
  const botHost = await createBotHost({ config, query, now: clock().now, kit: false, startScheduler: false, env: {}, plugins: [fxPlugin(events)] });
  const unit = botHost.host.automations.list().find((automation) => automation.labels?.botSource === "fxjob");
  assert.equal(unit?.labels?.botRole, "consolidator");
  assert.equal(unit?.enabled, true);
  assert.equal(events.start, 1);

  await botHost.api.runNow("fx", { job: "fxjob" });
  assert.equal(events.jobs, 1);
  assert.equal(events.contextBots, 1, "a job gets the running host's context");

  const owner = (await botHost.host.invoke("marshal.bots.fxplugin.owner", { bot: "fx" })) as { success: boolean; bot?: string };
  assert.deepEqual(owner, { success: true, bot: "fx" });
  const unknownBot = (await botHost.host.invoke("marshal.bots.fxplugin.owner", { bot: "nope" })) as { success: boolean; error?: string };
  assert.equal(unknownBot.success, false);
  assert.match(unknownBot.error ?? "", /No bot nope/);

  const [sessionId] = (await botHost.api.runNow("fx", { routine: "r1" })).sessionIds;
  await idle(botHost, sessionId!);
  await settle();
  const result = (target: string) => seen.calls.find((call) => call.target === target)?.result;
  const reserved = result("marshal.bots.state.get");
  assert.ok(reserved?.status !== "success" || reserved?.result?.output?.success === false, "a reserved prefix is refused through the real invoke");
  assert.match(JSON.stringify(reserved), /bot host/);
  const mine = result("marshal.bots.fxplugin.mine");
  assert.ok(mine?.status !== "success" || mine?.result?.output?.success === false, "a work session cannot call a consolidator operation");
  assert.equal(result("marshal.bots.state.put")?.status, "success");
  assert.match(JSON.stringify(seen.options[0]!.systemPrompt ?? ""), /PLUGIN LINE for work/);
  assert.ok((events.sessionEvents ?? 0) >= 1, "the plugin hears the session's idle");

  await botHost.api.pause("fx", "test");
  await botHost.reconcile();
  assert.equal(botHost.host.automations.list().find((automation) => automation.labels?.botSource === "fxjob")?.enabled, false, "a paused bot's plugin unit stays off after reconcile");
  await botHost.dispose();
  assert.equal(events.stop, 1);
});

test("bot host: a plugin rule may only add a capability, and a plugin whose start fails is off", async () => {
  const { config, root } = setup();
  await assert.rejects(createBotHost({ config, query: backend().query, kit: false, startScheduler: false, env: {}, plugins: [fxPlugin({}, { toolRules: { "marshal.tool.remember": { roles: ["work"] } } })] }), /may only add a capability/);
  await assert.rejects(createBotHost({ config, query: backend().query, kit: false, startScheduler: false, env: {}, plugins: [fxPlugin({}, { toolRules: { "fx.ping": { roles: ["chat"] } } })] }), /may only add a capability/);
  const noRoles = fxPlugin({});
  noRoles.operations = { "marshal.bots.fxplugin.loose": { ...noRoles.operations!["marshal.bots.fxplugin.mine"]!, roles: undefined } };
  await assert.rejects(createBotHost({ config, query: backend().query, kit: false, startScheduler: false, env: {}, plugins: [noRoles] }), /must name its roles/);
  await assert.rejects(
    createBotHost({ config, query: backend().query, kit: false, startScheduler: false, env: {}, plugins: [fxPlugin({}, { units: () => [{ source: "reportCard", triggerIndex: 0, signature: "x", role: "work", input: { name: "x" } as never }] })] }),
    /one of the host's own/,
  );

  const botHost = await createBotHost({
    config,
    query: backend().query,
    kit: false,
    startScheduler: false,
    env: {},
    plugins: [
      fxPlugin({}, {
        start: async () => {
          throw new Error("socket refused");
        },
      }),
    ],
  });
  assert.equal(botHost.host.automations.list().some((automation) => automation.labels?.botSource === "fxjob"), false, "an off plugin's units are removed");
  const off = (await botHost.host.invoke("marshal.bots.fxplugin.owner", { bot: "fx" })) as { success: boolean; error?: string };
  assert.equal(off.success, false);
  assert.match(off.error ?? "", /did not start/);
  await settle();
  const outbox = path.join(root, "out", "fx", "desk", "outbox");
  const gaps = fs.readdirSync(outbox).map((file) => JSON.parse(fs.readFileSync(path.join(outbox, file), "utf8")) as { text: string });
  assert.equal(gaps.filter((entry) => /fxplugin part did not start/.test(entry.text)).length, 1);
  await botHost.dispose();
});

test("plugins: an operation or rule flagged writesMemory is listed for the owner-mismatch block, and its rule keeps the flag", () => {
  const run = async () => ({});
  const plugin: BotHostPlugin = {
    id: "mem",
    operations: {
      "marshal.bots.memory.apply": { title: "a", description: "a", caller: "bot", risk: "low", input: {}, output: {}, roles: ["consolidator"], writesMemory: true, run },
      "marshal.bots.memory.list": { title: "l", description: "l", caller: "bot", risk: "low", input: {}, output: {}, roles: ["consolidator"], run },
      "marshal.bots.memory.promote": { title: "p", description: "p", caller: "owner", risk: "medium", input: {}, output: {}, writesMemory: true, run },
    },
    toolRules: { "other.write": { roles: ["work"], writesMemory: true }, "other.read": { roles: ["work"] } },
  };
  assert.deepEqual([...pluginMemoryWriters([plugin])].sort(), ["marshal.bots.memory.apply", "marshal.bots.memory.promote", "other.write"]);
  const rules = pluginToolRules([plugin], new Set(), new Set());
  assert.equal(rules["marshal.bots.memory.apply"]!.writesMemory, true);
  assert.equal(rules["marshal.bots.memory.list"]!.writesMemory, undefined);
  assert.equal(pluginMemoryWriters([]).size, 0);
});

test("prompt layer: plugin lines are added whole while they fit", () => {
  const text = (lines: string[]) => (botPromptLayer({ displayName: "Fixture", owner: OWNER, monthToDateUsd: 1, budgetUsd: 400, lines }) as unknown as { sections: { text: string }[] }).sections[0]!.text;
  assert.match(text(["Your playbook opens your memory block."]), /Your playbook opens your memory block\.$/);
  const long = "x".repeat(BOT_LAYER_MAX_CHARS);
  const kept = text([long, "short line"]);
  assert.ok(!kept.includes(long) && kept.endsWith("short line"), "a line that does not fit is skipped, not cut");
  assert.ok(text([]).length <= BOT_LAYER_MAX_CHARS - 300, "the base layer leaves room for plugin lines");
});

test("host lock: a lock left by a dead host is taken over, and release removes only its own lock", () => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "marshal-sdk-bots-lock-")));
  const file = path.join(root, "bot-host", "host.lock");
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify({ pid: 2 ** 22 + 12345 }));
  const release = acquireHostLock(root);
  assert.equal((JSON.parse(fs.readFileSync(file, "utf8")) as { pid: number }).pid, process.pid);
  assert.throws(() => acquireHostLock(root), /Another bot host/);
  release();
  assert.equal(fs.existsSync(file), false);
  // An empty or unreadable lock file is no host's lock.
  fs.writeFileSync(file, "");
  const again = acquireHostLock(root);
  again();
  fs.writeFileSync(file, "{not json");
  acquireHostLock(root)();
  // A lock naming this pid but not held by this process was left by an earlier process with the same pid.
  fs.writeFileSync(file, JSON.stringify({ pid: process.pid }));
  acquireHostLock(root)();
  assert.equal(fs.readdirSync(path.dirname(file)).length, 0, "no temp or stale files are left behind");
});

test("host lock: a start that fails releases the lock", async () => {
  const { config } = setup();
  await assert.rejects(createBotHost({ config: { ...config, packages: [path.join(config.stateRoot, "missing-package")] }, query: backend().query, kit: false, startScheduler: false, env: {} }));
  assert.equal(fs.existsSync(path.join(config.stateRoot, "bot-host", "host.lock")), false);
  const botHost = await start(config, backend().query);
  await botHost.dispose();
});

/** A stand-in Brain extension for the kit's memory calls: scoped listing, create (private rows, keyed, supersede), soft delete, update. */
function memoryBrainProvider(owner: string, seed: { id: string; scope: string; content: string }[]) {
  const records = new Map<string, Record<string, any>>();
  const log: { name: string; input: Record<string, any> }[] = [];
  let counter = 0;
  let tick = 0;
  const stamp = () => new Date(Date.parse("2026-11-01T00:00:00.000Z") + ++tick * 1000).toISOString();
  for (const row of seed) records.set(row.id, { ...row, category: "context", alwaysOn: false, createdAt: stamp(), updatedAt: stamp(), version: 1, access: [`user:${owner}`], links: [{ nodeId: "zyg:table:orders" }] });
  const names = ["memory.list", "memory.get", "memory.create", "memory.update", "memory.delete", "knowledge.context"];
  const descriptor = (name: string) => ({
    protocolVersion: "1.0.0",
    name,
    version: "0.1.0",
    title: name,
    description: name,
    inputSchema: { type: "object" },
    outputSchema: { type: "object", additionalProperties: false, properties: { memory: { type: "object" }, memories: { type: "array" }, nextOffset: { type: "number" }, deleted: { type: "boolean" }, node: { type: "object" }, nodes: { type: "array" } } },
    permissions: [{ permission: name, risk: "low" }],
  });
  const invoke = async (name: string, input: Record<string, any>) => {
    log.push({ name, input });
    switch (name) {
      case "memory.list": {
        const prefix = typeof input.scopePrefix === "string" ? input.scopePrefix : undefined;
        const scope = typeof input.scope === "string" ? input.scope : undefined;
        return { memories: [...records.values()].filter((each) => !each.retiredAt && (prefix ? each.scope === prefix || each.scope.startsWith(`${prefix}/`) : scope ? each.scope === scope : true)) };
      }
      case "memory.get":
        return { memory: records.get(String(input.id)) };
      case "memory.create": {
        const keyed = input.key ? [...records.values()].find((each) => each.key === input.key) : undefined;
        if (keyed) return { memory: keyed };
        const id = `new${++counter}`;
        const record = { id, content: input.content, category: input.category, scope: input.scope, alwaysOn: false, createdAt: stamp(), updatedAt: stamp(), version: 1, access: input.audience === "me" ? [`user:${owner}`] : ["staff"], links: input.links ?? [], ...(input.key ? { key: input.key } : {}) };
        records.set(id, record);
        if (input.supersedes) records.get(String(input.supersedes))!.retiredAt = stamp();
        return { memory: record };
      }
      case "memory.update": {
        const record = records.get(String(input.id))!;
        record.content = input.content ?? record.content;
        record.version += 1;
        record.updatedAt = stamp();
        return { memory: record };
      }
      case "memory.delete": {
        const record = records.get(String(input.id));
        if (record) record.retiredAt = stamp();
        return { deleted: Boolean(record) };
      }
      default:
        return { node: { id: String(input.target?.id), kind: "table" }, nodes: [{ id: String(input.target?.id), kind: "table" }] };
    }
  };
  const factory = () => ({ id: "fixture.brain", version: "0.1.0", list: () => names.map(descriptor), get: (name: string) => (names.includes(name) ? descriptor(name) : undefined), invoke: async (name: string, input: Record<string, any>) => ({ output: await invoke(name, input ?? {}) }) }) as never;
  return { factory, records, log };
}

test("bot host: the nightly job launches the kit's consolidator as the bot's consolidator session; it calls only memory.list and memory.apply, and its plan is applied through the slice route", async () => {
  const { config } = setup();
  const slice = "workspace:fixture/bot=fx";
  const brain = memoryBrainProvider(OWNER, [
    { id: "ep1", scope: `${slice}/tier=episode`, content: "run scheduled__2026-11-01T00:00:00+00:00 failed on load" },
    { id: "ep2", scope: `${slice}/tier=episode`, content: "incident INC-77 had the same load error" },
    { id: "pat1", scope: `${slice}/tier=pattern`, content: "loads fail on Mondays" },
  ]);
  const plan = { ops: [{ op: "merge", ids: ["ep1", "ep2"], fact: "Monday loads fail until the loader is rerun" }], page: { rules: [{ replaces: null, text: "Check the loader first on Mondays.", cites: ["pat1"] }] } };
  const { query, seen } = backend([
    { target: "marshal.bots.memory.list" },
    { target: "marshal.tool.recall", input: { query: "x" } },
    { target: "marshal.bots.state.get", input: { key: "kit/consolidate" } },
    { target: "marshal.bots.memory.apply", input: { plan } },
  ]);
  const time = clock();
  const botHost = await createBotHost({ config, query, now: time.now, kit: false, startScheduler: false, env: {}, providerSources: [brain.factory] });
  try {
    const units = botHost.host.automations.list().filter((automation) => automation.labels?.bot === "fx" && ["consolidate", "consolidateRun", "promotion"].includes(automation.labels?.botSource ?? ""));
    assert.equal(units.length, 3, "the kit's units are reconciled with its extension loaded though the bot does not list it");
    assert.ok(units.every((unit) => unit.labels?.botRole === "consolidator"));
    assert.ok(botHost.host.extensions.some((extension) => extension.identity === "@marshal/bot-kit"));

    await botHost.api.runNow("fx", { job: "consolidate" });
    await settle();
    const session = [...botHost.host.sessions.list()].find((each) => each.labels.botRole === "consolidator")!;
    assert.ok(session, "a consolidator session was launched");
    assert.equal(session.labels.bot, "fx");
    assert.equal(session.labels.agent, "consolidator");
    assert.equal(session.state, "idle");
    assert.match(JSON.stringify(seen.options[0]!.systemPrompt ?? ""), /memory plan/);
    assert.match(String(seen.prompts[0]), /Consolidate the memory of bot fx/);

    const [listedCall, recallCall, stateCall, appliedCall] = seen.calls.map((call) => call.result);
    const listed = listedCall.result.output;
    assert.equal(listed.success, true, JSON.stringify(listedCall).slice(0, 800));
    assert.deepEqual(listed.episodes.map((row: any) => row.id), ["ep1", "ep2"]);
    assert.deepEqual(listed.patterns.map((row: any) => row.id), ["pat1"]);
    for (const [name, call] of [["recall", recallCall], ["state", stateCall]] as const) {
      assert.notEqual(call.status, "success", `${name} is not a consolidator tool: ${JSON.stringify(call).slice(0, 600)}`);
      assert.match(JSON.stringify(call), /bot_role/);
    }
    const applied = appliedCall.result?.output;
    assert.equal(applied?.success, true, JSON.stringify(appliedCall).slice(0, 1200));
    assert.equal(applied.applied, true);
    assert.equal(applied.pageWritten, true);

    const created = [...brain.records.values()].filter((row) => row.id.startsWith("new"));
    const pattern = created.find((row) => row.scope === `${slice}/tier=pattern`)!;
    assert.equal(pattern.content, "Monday loads fail until the loader is rerun");
    assert.deepEqual(pattern.access, [`user:${OWNER}`], "private to the owner");
    assert.ok(brain.records.get("ep1")!.retiredAt && brain.records.get("ep2")!.retiredAt);
    const page = created.find((row) => row.scope === `${slice}/page`)!;
    assert.equal(page.key, "bot-playbook:fixture/fx");
    assert.equal(JSON.parse(page.content).rules[0].cites[0], "pat1");

    const rows = await botHost.ledger.query({ label: { key: "bot", value: "fx" }, every: true });
    assert.ok(rows.some((row) => row.kind === "consolidation" && row.phase === "list"));
    assert.ok(rows.some((row) => row.kind === "consolidation" && row.phase === "apply"));
    assert.ok(rows.some((row) => row.kind === "cost" && row.labels?.botRole === "consolidator"), "its cost is a bot cost row, so pause and budget apply");
    assert.ok(rows.some((row) => row.kind === "run" && row.agent === "consolidator" && row.state === "finished"));

    // The next night: nothing changed since the page, which is young: no second session, a skipped run row.
    time.advance(86_400_000);
    await botHost.api.runNow("fx", { job: "consolidate" });
    assert.equal([...botHost.host.sessions.list()].filter((each) => each.labels.botRole === "consolidator").length, 1);
    const after = await botHost.ledger.query({ kinds: ["run"], label: { key: "bot", value: "fx" }, every: true });
    assert.ok(after.some((row) => row.kind === "run" && row.outcome === "skipped"));
    const card = await botHost.api.reportCard("fx", 3);
    assert.match(card.markdown, /Skipped/);
  } finally {
    await botHost.dispose();
  }
});

const kitUnits = (botHost: BotHost) => botHost.host.automations.list().filter((automation) => automation.labels?.bot === "fx" && ["consolidate", "consolidateRun", "promotion"].includes(automation.labels?.botSource ?? ""));

test("bot host: the playbook line reaches a work session; bots.json memory.<bot>.playbook false removes the consolidation units and the line, and wins over the manifest", async () => {
  const on = setup();
  const seenOn = backend();
  const hostOn = await createBotHost({ config: on.config, query: seenOn.query, now: clock().now, kit: false, startScheduler: false, env: {} });
  assert.equal(kitUnits(hostOn).length, 3);
  const [sessionOn] = (await hostOn.api.runNow("fx", { routine: "r1" })).sessionIds;
  await idle(hostOn, sessionOn!);
  assert.match(JSON.stringify(seenOn.seen.options[0]!.systemPrompt ?? ""), /Your playbook opens your memory block\. To correct a rule, save an episode that cites its id\./);
  await hostOn.dispose();

  const off = setup();
  const config = parseBotsConfig({ ...off.config, memory: { fx: { playbook: false } } });
  const seenOff = backend();
  const hostOff = await createBotHost({ config, query: seenOff.query, now: clock().now, kit: false, startScheduler: false, env: {} });
  assert.deepEqual(kitUnits(hostOff).map((automation) => automation.labels?.botSource), ["promotion"], "no consolidate or consolidator unit; the promotion poll stays");
  const [sessionOff] = (await hostOff.api.runNow("fx", { routine: "r1" })).sessionIds;
  await idle(hostOff, sessionOff!);
  assert.doesNotMatch(JSON.stringify(seenOff.seen.options[0]!.systemPrompt ?? ""), /Your playbook/);
  await hostOff.dispose();

  const explicitOn = parseBotsConfig({ ...off.config, memory: { fx: { playbook: true } } });
  const hostExplicit = await createBotHost({ config: explicitOn, query: backend().query, now: clock().now, kit: false, startScheduler: false, env: {} });
  assert.equal(kitUnits(hostExplicit).length, 3);
  await hostExplicit.dispose();
});

test("bot host: a memory.<bot> key for a bot the host does not run stops the start", async () => {
  const { config } = setup();
  await assert.rejects(createBotHost({ config: parseBotsConfig({ ...config, memory: { ghost: { playbook: false } } }), query: backend().query, kit: false, startScheduler: false, env: {} }), /memory\.ghost: no bot "ghost"/);
});

test("bot host: the owner's live playbook switch removes and restores the consolidation units at once, and a refused caller cannot use it", async () => {
  const { config } = setup();
  const botHost = await createBotHost({ config, query: backend().query, now: clock().now, kit: false, startScheduler: false, env: {} });
  assert.equal(kitUnits(botHost).length, 3);
  const off = (await botHost.host.invoke("marshal.bots.memory.playbook", { bot: "fx", enabled: false })) as { success: boolean; playbook?: boolean };
  assert.deepEqual(off, { success: true, bot: "fx", playbook: false });
  assert.deepEqual(kitUnits(botHost).map((automation) => automation.labels?.botSource), ["promotion"]);
  assert.equal(botHost.bots.get("fx")!.entry.memory?.playbook, false);
  const on = (await botHost.host.invoke("marshal.bots.memory.playbook", { bot: "fx", enabled: true })) as { success: boolean };
  assert.equal(on.success, true);
  assert.equal(kitUnits(botHost).length, 3);
  const unknown = (await botHost.host.invoke("marshal.bots.memory.playbook", { bot: "ghost", enabled: false })) as { success: boolean; error?: string };
  assert.equal(unknown.success, false);
  assert.match(unknown.error ?? "", /No bot ghost/);
  await botHost.dispose();
});

test("bot host: a plugin prompt line that does not fit the layer is logged once per bot, role and line at start", async () => {
  const { config } = setup();
  const logs: string[] = [];
  const long = "x".repeat(BOT_LAYER_MAX_CHARS);
  const botHost = await createBotHost({ config, query: backend().query, now: clock().now, kit: false, startScheduler: false, env: {}, log: (line) => void logs.push(line), plugins: [fxPlugin({}, { promptLines: (_bot, role) => (role === "work" ? [long] : []) })] });
  const told = logs.filter((line) => /did not fit/.test(line));
  assert.equal(told.length, 1);
  assert.match(told[0]!, /bot fx: a prompt line for its work sessions/);
  await botHost.dispose();
});
