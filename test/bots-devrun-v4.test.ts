import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";

import type { QueryFn } from "../src/agent-port.js";
import { createBotHost } from "../src/bots/host/bot-host.js";
import { parseBotsConfig } from "../src/bots/host/config.js";
import { FileBotStore } from "../src/bots/host/file-bot-store.js";
import { botToolsPlugin } from "../src/bots/host/bot-tools.js";
import { hostCommandPorts } from "../src/bots/host/slack/ports.js";
import { slackFrontPlugin, type SlackFrontPlugin } from "../src/bots/host/slack/front.js";
import { FakeSlack, FakeSocket, OWNER_EMAIL, settle, tmpDir, tokenFile } from "./slack-fakes.js";

// V4 dev run (DESIGN-v4 §13): a real bot host with a charter-only bot, a fake Slack front and a scripted model that calls the tools
// through the session's own marshal server. With V4_PROOF=<file> the transcript is written there as the proof.

const proof: string[] = [];
const note = (line: string) => proof.push(line);

/** The config needs one package; this one only provides a capability no session here calls. */
function filler(root: string): string {
  const dir = path.join(root, "filler-pkg");
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, "runtime-extension.json"), JSON.stringify({ schemaVersion: 1, identity: "@fixture/filler", version: "0.1.0", displayName: "Filler", entrypoint: "runtime.cjs", moduleFormat: "commonjs-bundle-v1", contributes: { capabilities: ["fx.kpi"] } }));
  fs.writeFileSync(path.join(dir, "package.json"), JSON.stringify({ name: "@fixture/filler", version: "0.1.0", private: true, type: "commonjs", main: "runtime.cjs" }));
  fs.writeFileSync(
    path.join(dir, "runtime.cjs"),
    `const OUT = { type: "object", additionalProperties: false, properties: { value: { type: ["number", "null"] }, sampleSize: { type: "number" }, asOf: { type: "string" } } };
const descriptor = { protocolVersion: "1.0.0", name: "fx.kpi", version: "0.1.0", title: "kpi", description: "kpi", inputSchema: { type: "object" }, outputSchema: OUT, permissions: [{ permission: "fx.kpi", risk: "low" }] };
module.exports = { activate() { return { capabilityProviders: [{ id: "@fixture/filler", version: "0.1.0", list: () => [descriptor], get: (name) => (name === descriptor.name ? descriptor : undefined), async invoke() { return { output: { value: 1, sampleSize: 1, asOf: "" } }; } }] }; } };
`,
  );
  return dir;
}

const ROUTINE = { title: "Morning look", why: "Orders are the job.", schedule: "0 9 * * *", tier: "tier2", task: "Check yesterday's orders and report anything odd." };
const stepsByTurn: Record<string, { steps: { target: string; input: Record<string, unknown> }[]; result?: string }> = {
  "watch the orders every morning": { steps: [{ target: "marshal.bots.routines.create", input: ROUTINE }] },
  "<routine_note": { steps: [], result: '<result flagged="true">Refunds doubled overnight.</result>' },
  "Refunds doubled overnight": { steps: [{ target: "marshal.bots.routines.create", input: { ...ROUTINE, title: "Refund watch", schedule: "0 */6 * * *", task: "Count refunds since the last run and flag a rise." } }] },
};

type Turn = { prompt: string; system: string; calls: { target: string; result: any }[] };
function scriptedModel(seen: { turns: Turn[] }): QueryFn {
  let count = 0;
  return (({ prompt, options }: any) =>
    (async function* () {
      let text = "";
      if (typeof prompt === "string") text = prompt;
      else for await (const message of prompt) text += JSON.stringify(message);
      const turn = { prompt: text, system: JSON.stringify(options.systemPrompt ?? ""), calls: [] as { target: string; result: any }[] };
      seen.turns.push(turn);
      yield { type: "system", subtype: "init", session_id: `native-${++count}` };
      const tools = (options.mcpServers as any).marshal.instance._registeredTools;
      const key = Object.keys(stepsByTurn).find((each) => text.includes(each));
      const script = key ? stepsByTurn[key]! : { steps: [] };
      for (const step of script.steps) {
        const result = await tools.runtime_exec.handler({ targetType: "operation", target: step.target, input: step.input }, {});
        turn.calls.push({ target: step.target, result: JSON.parse(result.content[0].text) });
      }
      yield { type: "result", subtype: "success", is_error: false, result: script.result ?? "done", usage: { input_tokens: 1, output_tokens: 1 }, total_cost_usd: 0.01 };
    })()) as unknown as QueryFn;
}

test("dev run: the owner's turn adds a routine live; on the bot's own initiative the same kind of ask becomes an Apply card the owner clicks", async () => {
  const root = fs.realpathSync(tmpDir("v4-devrun-"));
  const workspace = path.join(root, "workspace");
  fs.mkdirSync(workspace);
  const secrets = path.join(root, "secrets");
  fs.mkdirSync(secrets);
  const claudeToken = tokenFile(root, "claude-token", "token-one");
  fs.writeFileSync(`${claudeToken}.expires`, new Date(Date.now() + 3 * 3_600_000).toISOString());
  const seed = path.join(root, "seeds", "devbot");
  fs.mkdirSync(seed, { recursive: true });
  fs.writeFileSync(path.join(seed, "bot.json"), JSON.stringify({ id: "devbot", owner: OWNER_EMAIL, identity: { displayName: "Devbot", handle: "devbot", slack: { appId: "A0TESTAPP1" } }, purpose: "Watch orders.", kpis: [], profile: "p", senders: [], soul: "soul.md" }));
  fs.writeFileSync(path.join(seed, "soul.md"), "Dry.");
  const config = parseBotsConfig({
    packages: [filler(root)],
    charters: [seed],
    profiles: { p: { extensions: [] } },
    creators: [OWNER_EMAIL],
    workspace: { name: "fixture", root: workspace },
    stateRoot: path.join(root, "state"),
    outRoot: path.join(root, "out"),
    claude: { tokenFile: claudeToken, configDir: path.join(root, "claude-home") },
    slack: { devbot: { botTokenFile: tokenFile(secrets, "bot", "xoxb-test-bot"), appTokenFile: tokenFile(secrets, "app", "xapp-1-test") } },
    overrides: { scheduler: false },
  });
  const slack = new FakeSlack();
  const sockets: FakeSocket[] = [];
  const front: SlackFrontPlugin = slackFrontPlugin({ settingsOf: (bot) => config.slack?.[bot], memoryFilter: false, ports: hostCommandPorts, transport: slack.transport, connect: () => (sockets.push(new FakeSocket()), sockets.at(-1)!), watchMs: 20 });
  const seen = { turns: [] as Turn[] };
  const logs: string[] = [];
  const botHost = await createBotHost({ config, query: scriptedModel(seen), kit: false, startScheduler: false, env: {}, plugins: [front, botToolsPlugin({ config, slack: () => front })], log: (line) => logs.push(line) });
  const store = new FileBotStore(config.stateRoot!);
  const posts = () => slack.of("chat.postMessage").map((post) => String(post.body.text));
  try {
    note("# V4 dev run (fake Slack front, scripted model; no real Claude or Slack)");
    note("1. The owner writes in a DM; the bot's turn is live, so routines.create writes at once.");
    for (let index = 0; index < 100 && !sockets[0]; index += 1) await new Promise((resolve) => setTimeout(resolve, 50));
    assert.ok(sockets[0], "the front connected");
    await settle(10);
    sockets[0]!.push({ type: "events_api", envelope_id: "e1", payload: { event_id: "Ev1", event: { type: "message", channel_type: "im", channel: "D1", user: "UOWN", text: "watch the orders every morning", ts: "1.1" } } });
    for (let index = 0; index < 100 && store.readRoutines("devbot").length < 1; index += 1) await settle(5);
    assert.equal(store.readRoutines("devbot").length, 1);
    const live = store.readRoutines("devbot")[0]!;
    note(`   routine file: ${JSON.stringify(live)}`);
    await settle(20);
    const automation = botHost.host.automations.list().find((each) => each.labels?.botSource === "bot-routine:morning-look");
    assert.ok(automation, "reconciled into the scheduler");
    note(`   automation: ${JSON.stringify({ id: automation!.id, labels: automation!.labels })}`);
    assert.ok(posts().some((line) => line.includes("Routine added") && line.includes("Check yesterday")), "the full task is in the channel line");
    note(`   channel line: ${posts().find((line) => line.includes("Routine added"))}`);

    note("2. The routine fires; its result is flagged, so the channel composer wakes; that turn is not the owner's, so its routines.create becomes a proposal with an Apply card.");
    await botHost.host.automations.runNow(automation!.id);
    for (let index = 0; index < 200 && !slack.of("chat.postMessage").some((post) => (post.body.blocks as any[] | undefined)?.some((block) => block.type === "actions")); index += 1) await settle(5);
    const card = slack.of("chat.postMessage").find((post) => (post.body.blocks as any[] | undefined)?.some((block) => block.type === "actions"));
    assert.ok(card, "an Apply card was posted");
    assert.equal(store.readRoutines("devbot").length, 1, "nothing live yet");
    note(`   card: ${String(card!.body.text)}`);
    const ids = (card!.body.blocks as any[]).find((block) => block.type === "actions").elements.map((element: any) => element.action_id) as string[];
    note(`   action ids: ${ids.join(", ")}`);

    note("3. A colleague's click does nothing; the owner's click applies it in the host.");
    const click = (user: string, id: string) => (front.fronts.get("devbot") as any).onInteractive({ type: "block_actions", user: { id: user }, channel: { id: String(card!.body.channel) }, message: { ts: "9.9" }, actions: [{ action_id: id }] });
    await click("UCOL", ids[0]!);
    assert.equal(store.readRoutines("devbot").length, 1);
    await click("UOWN", ids[0]!);
    assert.equal(store.readRoutines("devbot").length, 2);
    note(`   routines now: ${store.readRoutines("devbot").map((routine) => routine.id).join(", ")}`);
    note(`   line: ${posts().at(-1)}`);
    note("No shell tool was offered to any session (roles hold marshal.bots.* only).");
  } finally {
    if (process.env.V4_PROOF) fs.writeFileSync(process.env.V4_PROOF, `${proof.join("\n")}\n\n## host log\n${logs.join("\n")}\n\n## model turns\n${seen.turns.map((turn) => `- calls: ${turn.calls.map((call) => `${call.target} -> ${JSON.stringify(call.result).slice(0, 200)}`).join(" | ") || "(none)"}`).join("\n")}\n`);
    await botHost.dispose();
  }
});

// ---- review of #224: host-level cases --------------------------------------------------------------------------

function charterRoot(prefix: string) {
  const root = fs.realpathSync(tmpDir(prefix));
  const workspace = path.join(root, "workspace");
  fs.mkdirSync(workspace);
  const secrets = path.join(root, "secrets");
  fs.mkdirSync(secrets);
  const claudeToken = tokenFile(root, "claude-token", "token-one");
  fs.writeFileSync(`${claudeToken}.expires`, new Date(Date.now() + 3 * 3_600_000).toISOString());
  const seed = path.join(root, "seeds", "devbot");
  fs.mkdirSync(seed, { recursive: true });
  fs.writeFileSync(path.join(seed, "bot.json"), JSON.stringify({ id: "devbot", owner: OWNER_EMAIL, identity: { displayName: "Devbot", handle: "devbot", slack: { appId: "A0TESTAPP1" } }, purpose: "Watch orders.", kpis: [], profile: "p", senders: [], soul: "soul.md" }));
  fs.writeFileSync(path.join(seed, "soul.md"), "Dry.");
  const config = parseBotsConfig({
    packages: [filler(root)],
    charters: [seed],
    profiles: { p: { extensions: [] } },
    creators: [OWNER_EMAIL],
    workspace: { name: "fixture", root: workspace },
    stateRoot: path.join(root, "state"),
    outRoot: path.join(root, "out"),
    claude: { tokenFile: claudeToken, configDir: path.join(root, "claude-home") },
    slack: { devbot: { botTokenFile: tokenFile(secrets, "bot", "xoxb-test-bot"), appTokenFile: tokenFile(secrets, "app", "xapp-1-test") } },
    overrides: { scheduler: false },
  });
  return { root, config };
}

async function slackHost(config: ReturnType<typeof charterRoot>["config"], extra: { breakerRecheckMs?: number } = {}) {
  const slack = new FakeSlack();
  const sockets: FakeSocket[] = [];
  const front: SlackFrontPlugin = slackFrontPlugin({ settingsOf: (bot) => config.slack?.[bot], memoryFilter: false, ports: hostCommandPorts, transport: slack.transport, connect: () => (sockets.push(new FakeSocket()), sockets.at(-1)!), watchMs: 20 });
  const seen = { turns: [] as Turn[] };
  const botHost = await createBotHost({ config, query: scriptedModel(seen), kit: false, startScheduler: false, env: {}, ...extra, plugins: [front, botToolsPlugin({ config, slack: () => front })] });
  for (let index = 0; index < 100 && !sockets[0]; index += 1) await new Promise((resolve) => setTimeout(resolve, 50));
  assert.ok(sockets[0], "the front connected");
  await settle(10);
  let counter = 0;
  const say = async (text: string, ts: string, extra: Record<string, unknown> = {}) => {
    sockets[0]!.push({ type: "events_api", envelope_id: `e${(counter += 1)}`, payload: { event_id: `Ev${counter}`, event: { type: "message", channel_type: "im", channel: "D1", user: "UOWN", text, ts, ...extra } } });
    await settle(30);
  };
  return { slack, front, seen, botHost, say };
}

test("SF5: after the owner raises the reply cap by click, a new session's prompt states the new cap", async () => {
  const { config } = charterRoot("v4-cap-");
  const { slack, front, seen, botHost, say } = await slackHost(config);
  stepsByTurn["raise the cap please"] = { steps: [{ target: "marshal.bots.replycap.propose", input: { chars: 1200, why: "Reports need room." }}] };
  try {
    await say("hello", "1.1");
    assert.match(seen.turns[0]!.system, /at most 700 characters/);
    for (let index = 0; index < 200 && !slack.of("chat.postMessage").some((post) => /couldn't answer/.test(String(post.body.text))); index += 1) await new Promise((resolve) => setTimeout(resolve, 25));
    await say("raise the cap please", "1.2");
    const cardOf = () => slack.of("chat.postMessage").find((post) => (post.body.blocks as any[] | undefined)?.some((block) => block.type === "actions"));
    for (let index = 0; index < 200 && !cardOf(); index += 1) await new Promise((resolve) => setTimeout(resolve, 25));
    assert.ok(cardOf(), JSON.stringify({ posts: slack.of("chat.postMessage").map((post) => post.body.text), turns: seen.turns.map((turn) => [turn.prompt.slice(0, 80), turn.calls.map((call) => JSON.stringify(call.result).slice(0, 300))]) }));
    const card = cardOf()!;
    const apply = (card.body.blocks as any[]).find((block) => block.type === "actions").elements[0].action_id as string;
    await (front.fronts.get("devbot") as any).onInteractive({ type: "block_actions", user: { id: "UOWN" }, channel: { id: String(card.body.channel) }, message: { ts: "9.9" }, actions: [{ action_id: apply }] });
    assert.equal(new FileBotStore(config.stateRoot).read("devbot")!.charter.replyMaxChars, 1200);
    const before = seen.turns.length;
    await say("<@UBOT> again", "2.1", { type: "app_mention", channel_type: "channel", channel: "CWORK" });
    for (let index = 0; index < 200 && seen.turns.length === before; index += 1) await new Promise((resolve) => setTimeout(resolve, 25));
    const last = seen.turns.at(-1)!;
    assert.match(last.system, /at most 1200 characters/);
  } finally {
    delete stepsByTurn["raise the cap please"];
    await botHost.dispose();
  }
});

test("MF2 at host level: tripped turns a bot's routines off, a restart while tripped keeps them off, clearing turns them on again, and the owner's pause still wins", async () => {
  const { root, config } = charterRoot("v4-held-");
  const startsFile = path.join(root, "state", "bots", "devbot", "host", "session-starts.json");
  fs.mkdirSync(path.dirname(startsFile), { recursive: true });
  const nowIso = new Date().toISOString();
  fs.writeFileSync(startsFile, JSON.stringify(Array.from({ length: 39 }, (_, index) => ({ id: `old-${index}`, at: nowIso }))));
  const enabledOf = (botHost: Awaited<ReturnType<typeof slackHost>>["botHost"], source: string) => (botHost.host.automations.list().find((each) => each.labels?.botSource === source) as { enabled?: boolean } | undefined)?.enabled;
  const waitFor = async (check: () => boolean) => {
    for (let index = 0; index < 200 && !check(); index += 1) await new Promise((resolve) => setTimeout(resolve, 25));
  };
  let first = await slackHost(config, { breakerRecheckMs: 40 });
  try {
    await first.say("watch the orders every morning", "1.1");
    await waitFor(() => enabledOf(first.botHost, "bot-routine:morning-look") !== undefined);
    assert.equal(enabledOf(first.botHost, "bot-routine:morning-look"), false, "tripped at the 40th start: the routine does not fire");
    // A second routine the owner paused: it must stay off after the clear.
    const store = new FileBotStore(config.stateRoot);
    store.writeRoutine("devbot", { id: "paused-one", title: "Paused one", task: "x", tier: "tier2", schedules: ["0 8 * * *"], paused: true, by: OWNER_EMAIL, at: nowIso, version: 1 } as never);
    await first.botHost.reconcile();
  } finally {
    await first.botHost.dispose();
  }
  // A restart while still tripped: the routines come up off, not on.
  const second = await slackHost(config, { breakerRecheckMs: 40 });
  try {
    await waitFor(() => enabledOf(second.botHost, "bot-routine:morning-look") !== undefined);
    assert.equal(enabledOf(second.botHost, "bot-routine:morning-look"), false, "a restart while tripped keeps it off");
    // The window clears (the starts age out): the recheck turns the routines back on without anyone writing to the bot.
    fs.writeFileSync(startsFile, "[]");
    await waitFor(() => enabledOf(second.botHost, "bot-routine:morning-look") === true);
    assert.equal(enabledOf(second.botHost, "bot-routine:morning-look"), true, "cleared: on again");
    assert.equal(enabledOf(second.botHost, "bot-routine:paused-one"), false, "the owner's pause still wins");
  } finally {
    await second.botHost.dispose();
  }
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


test("MF5 consolidator, end to end for a charter bot: it lists and applies its plan through the slice route as the consolidator; recall, remember, state and a direct memory write are refused; nothing lands outside the slice", async () => {
  const { config: base } = charterRoot("v4-consolidator-");
  const config = { ...base, slack: undefined } as typeof base;
  const slice = "workspace:fixture/bot=devbot";
  const brain = memoryBrainProvider(OWNER_EMAIL, [
    { id: "ep1", scope: `${slice}/tier=episode`, content: "run scheduled__2026-11-01T00:00:00+00:00 failed on load" },
    { id: "ep2", scope: `${slice}/tier=episode`, content: "incident INC-77 had the same load error" },
    { id: "pat1", scope: `${slice}/tier=pattern`, content: "loads fail on Mondays" },
    { id: "other", scope: "workspace:fixture/bot=someone-else/tier=episode", content: "another bot's row" },
  ]);
  const plan = { ops: [{ op: "merge", ids: ["ep1", "ep2"], fact: "Monday loads fail until the loader is rerun" }], page: { rules: [{ replaces: null, text: "Check the loader first on Mondays.", cites: ["pat1"] }] } };
  const calls: { target: string; result: any }[] = [];
  const query: QueryFn = (({ options }: any) =>
    (async function* () {
      yield { type: "system", subtype: "init", session_id: "native-c" };
      const tools = (options.mcpServers as any).marshal.instance._registeredTools;
      for (const [target, input] of [
        ["marshal.bots.memory.list", {}],
        ["marshal.tool.recall", { query: "x" }],
        ["marshal.tool.remember", { fact: "outside the slice", scope: "workspace:fixture/bot=someone-else" }],
        ["marshal.bots.state.get", { key: "k" }],
        ["memory.create", { content: "direct", scope: "workspace:fixture/bot=someone-else/tier=pattern" }],
        ["marshal.bots.memory.apply", { plan: { ops: [{ op: "retire", ids: ["other"], reason: "not mine" }], page: { rules: [] } } }],
        ["marshal.bots.memory.apply", { plan }],
      ] as [string, Record<string, unknown>][]) {
        const result = await tools.runtime_exec.handler({ targetType: "operation", target, input }, {});
        calls.push({ target, result: JSON.parse(result.content[0].text) });
      }
      yield { type: "result", subtype: "success", is_error: false, result: "done", usage: { input_tokens: 1, output_tokens: 1 }, total_cost_usd: 0.1 };
    })()) as unknown as QueryFn;
  const botHost = await createBotHost({ config, query, kit: false, startScheduler: false, env: {}, providerSources: [brain.factory] });
  try {
    assert.equal(botHost.bots.get("devbot")!.identity, "charter");
    await botHost.api.runNow("devbot", { job: "consolidate" });
    for (let index = 0; index < 200 && calls.length < 7; index += 1) await new Promise((resolve) => setTimeout(resolve, 25));
    assert.equal(calls.length, 7, JSON.stringify(calls.map((call) => [call.target, JSON.stringify(call.result).slice(0, 200)])));
    const session = [...botHost.host.sessions.list()].find((each) => each.labels.botRole === "consolidator")!;
    assert.ok(session, "a consolidator session was launched for the charter bot");
    assert.equal(session.labels.bot, "devbot");
    const [listed, recall, remember, state, direct, outside, applied] = calls.map((call) => call.result);
    assert.equal(listed.result.output.success, true, JSON.stringify(listed).slice(0, 600));
    assert.deepEqual(listed.result.output.episodes.map((row: any) => row.id), ["ep1", "ep2"], "only its own slice is listed");
    for (const [name, call] of [["recall", recall], ["remember", remember], ["state", state], ["a direct memory.create", direct]] as const) assert.notEqual(call.status, "success", `${name} is refused: ${JSON.stringify(call).slice(0, 300)}`);
    assert.ok(outside.result?.output?.success !== true || outside.result.output.applied === false, "a plan naming a row outside the listing is refused");
    assert.equal(brain.records.get("other")!.retiredAt, undefined, "another bot's row is untouched");
    assert.equal(applied.result.output.applied, true, JSON.stringify(applied).slice(0, 800));
    const created = [...brain.records.values()].filter((row) => row.id.startsWith("new"));
    assert.ok(created.length >= 2 && created.every((row) => String(row.scope).startsWith(slice)), "everything written is inside the slice");
    assert.ok(created.every((row) => (row.access as string[]).join() === `user:${OWNER_EMAIL}`), "private to the owner");
  } finally {
    await botHost.dispose();
  }
});
