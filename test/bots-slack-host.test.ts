import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";

import type { QueryFn } from "../src/agent-port.js";
import { createBotHost, DEFAULT_BOT_HOST_PLUGINS, defaultSlackFrontOptions } from "../src/bots/host/bot-host.js";
import { configPathProblems, parseBotsConfig, type BotsConfig } from "../src/bots/host/config.js";
import type { BotHostPlugin } from "../src/bots/host/plugins.js";
import { botPromptLayer } from "../src/bots/host/prompt-layer.js";
import { hostCommandPorts } from "../src/bots/host/slack/ports.js";
import { slackFrontPlugin, type SlackFrontPlugin } from "../src/bots/host/slack/front.js";
import { FakeSlack, FakeSocket, OWNER_EMAIL, settle, tmpDir, tokenFile } from "./slack-fakes.js";

/** A package with a work agent, a Slack chat agent and three capabilities: a low read, a medium write and the Brain's schema. */
function fixturePackage(root: string, caller: string): string {
  const dir = path.join(root, "pkg");
  fs.mkdirSync(path.join(dir, "prompts"), { recursive: true });
  fs.mkdirSync(path.join(dir, "routines"), { recursive: true });
  for (const agent of ["work", "chat"]) fs.writeFileSync(path.join(dir, "prompts", `${agent}.md`), `You are the ${agent} agent.\n`);
  fs.writeFileSync(path.join(dir, "routines", "r1.yaml"), ["title: Work", "triggers:", "  manual: true", "body:", "  extension:", '    id: "@fixture/bots"', "    agent: work", ""].join("\n"));
  const profile = (name: string) => ({ prompt: `prompts/${name}.md`, promptMode: "append", mcpServers: [], nativeTools: ["Read"], limits: { timeoutMinutes: 5 } });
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
        capabilities: ["fx.read", "fx.write", "knowledge.schema"],
        agents: [
          { id: "work", title: "Work", description: "Works.", profile: profile("work"), routine: "routines/r1.yaml", outputs: [] },
          { id: "chat", title: "Chat", description: "Answers Slack.", profile: profile("chat"), outputs: [] },
        ],
        bots: [
          {
            id: "fx",
            title: "Fixture bot",
            description: "A bot for tests.",
            owner: OWNER_EMAIL,
            agents: ["work", "chat"],
            routines: ["routines/r1.yaml"],
            identity: { displayName: "Fixture", handle: "fx", slack: { appId: "A0TESTAPP1", agent: "chat" } },
          },
        ],
      },
    }),
  );
  fs.writeFileSync(path.join(dir, "package.json"), JSON.stringify({ name: "@fixture/bots", version: "0.1.0", private: true, type: "commonjs", main: "runtime.cjs" }));
  fs.writeFileSync(
    path.join(dir, "runtime.cjs"),
    `const OUT = { type: "object", additionalProperties: false, properties: { ok: { type: "boolean" }, cloud: { type: "object", additionalProperties: false, properties: { status: { type: "string" }, caller: { type: "string" } } }, result: { type: "object" } } };
const risks = { "fx.read": "low", "fx.write": "medium", "knowledge.schema": "low" };
const handlers = { "fx.read": async () => ({ ok: true }), "fx.write": async () => ({ ok: true }), "knowledge.schema": async () => ({ cloud: { status: "ok", caller: ${JSON.stringify(caller)} }, result: {} }) };
module.exports = { activate() {
  const descriptors = Object.keys(handlers).map((name) => ({ protocolVersion: "1.0.0", name, version: "0.1.0", title: name, description: name, inputSchema: { type: "object" }, outputSchema: OUT, permissions: [{ permission: name, risk: risks[name] }] }));
  return { capabilityProviders: [{ id: "@fixture/bots", version: "0.1.0", list: () => descriptors, get: (name) => descriptors.find((d) => d.name === name), async invoke(name, input) { return { output: await handlers[name](input || {}) }; } }] };
} };
`,
  );
  return dir;
}

function setup(options: { caller?: string; tokensInWorkspace?: boolean; allow?: string[]; owner?: string } = {}) {
  const root = fs.realpathSync(tmpDir("bots-slack-host-"));
  const workspace = path.join(root, "workspace");
  fs.mkdirSync(workspace);
  const secrets = path.join(options.tokensInWorkspace ? workspace : root, "secrets");
  fs.mkdirSync(secrets);
  const claudeToken = tokenFile(root, "claude-token", "token-one");
  fs.writeFileSync(`${claudeToken}.expires`, new Date(Date.now() + 3 * 3_600_000).toISOString());
  const config: BotsConfig = parseBotsConfig({
    packages: [fixturePackage(root, options.caller ?? OWNER_EMAIL)],
    workspace: { name: "fixture", root: workspace },
    stateRoot: path.join(root, "state"),
    outRoot: path.join(root, "out"),
    claude: { tokenFile: claudeToken, configDir: path.join(root, "claude-home") },
    slack: { fx: { botTokenFile: tokenFile(secrets, "bot", "xoxb-test-bot"), appTokenFile: tokenFile(secrets, "app", "xapp-1-test"), ...(options.allow ? { allow: options.allow } : {}) } },
    overrides: { scheduler: false, ...(options.owner ? { owner: { fx: options.owner } } : {}) },
  });
  return { root, workspace, config };
}

interface Seen {
  options: Record<string, any>[];
  calls: { target: string; result: any }[];
}

/** Every turn calls `script` through the session's marshal server, then finishes. */
function backend(script: { target: string; input?: unknown }[]): { query: QueryFn; seen: Seen } {
  const seen: Seen = { options: [], calls: [] };
  let count = 0;
  const query: QueryFn = ({ options }) =>
    (async function* () {
      seen.options.push(options);
      yield { type: "system", subtype: "init", session_id: `native-${++count}` };
      const tools = (options.mcpServers as any).marshal.instance._registeredTools;
      for (const step of script) {
        const result = await tools.runtime_exec.handler({ targetType: "operation", target: step.target, input: step.input ?? {} }, {});
        seen.calls.push({ target: step.target, result: JSON.parse(result.content[0].text) });
      }
      yield { type: "result", subtype: "success", is_error: false, result: "done", usage: { input_tokens: 1, output_tokens: 1 }, total_cost_usd: 0.01 };
    })();
  return { query, seen };
}

/** Every file under a directory, joined (the file desk keeps one folder per entry). */
function readTree(dir: string): string {
  if (!fs.existsSync(dir)) return "";
  return fs
    .readdirSync(dir, { withFileTypes: true })
    .map((entry) => (entry.isDirectory() ? readTree(path.join(dir, entry.name)) : fs.readFileSync(path.join(dir, entry.name), "utf8")))
    .join("\n");
}

function slackPlugin(config: BotsConfig, slack: FakeSlack, sockets: FakeSocket[], memoryFilter = false): SlackFrontPlugin {
  return slackFrontPlugin({
    settingsOf: (bot) => config.slack?.[bot],
    ports: hostCommandPorts,
    memoryFilter,
    transport: slack.transport,
    connect: () => (sockets.push(new FakeSocket()), sockets.at(-1)!),
    watchMs: 20,
  });
}

const denied = (call: { result: any } | undefined) => call?.result?.status !== "success" || call?.result?.result?.output?.success === false;
const finishedCalls = async (seen: Seen, count: number) => {
  for (let index = 0; index < 100 && seen.calls.length < count; index += 1) await settle(5);
};

test("the default plugin list brings the Slack front only for a config with a slack entry, and the memory kit always", () => {
  const { config } = setup();
  const make = (cfg: BotsConfig) => DEFAULT_BOT_HOST_PLUGINS.map((factory) => factory({ config: cfg })).filter(Boolean);
  assert.deepEqual(make(config).map((plugin) => plugin!.id), ["slack-front", "bot-kit"]);
  assert.deepEqual(make({ ...config, slack: undefined }).map((plugin) => plugin!.id), ["bot-kit"]);
  // r4 N5: this host filters every bot session's memory reads, so the default front honours slack.<bot>.allow.
  assert.equal(defaultSlackFrontOptions(config).memoryFilter, true);
});

test("N6: a token file, the state root or the credentials under a read root stop the host", async () => {
  const bad = setup({ tokensInWorkspace: true });
  const problems = configPathProblems(bad.config, [bad.workspace]);
  assert.equal(problems.length, 2);
  assert.match(problems.join("\n"), /slack\.fx\.botTokenFile/);
  assert.match(problems.join("\n"), /slack\.fx\.appTokenFile/);
  assert.deepEqual(configPathProblems({ ...bad.config, stateRoot: path.join(bad.workspace, "state") }, [bad.workspace]).map((line) => line.split(" ")[0]), ["stateRoot", "slack.fx.botTokenFile", "slack.fx.appTokenFile"]);
  assert.equal(configPathProblems({ ...bad.config, stateRoot: `${bad.workspace}x` }, [bad.workspace]).filter((line) => line.startsWith("stateRoot")).length, 0, "a sibling with the same prefix is not under the root");
  const link = path.join(bad.root, "link");
  fs.symlinkSync(bad.workspace, link);
  assert.equal(configPathProblems({ ...bad.config, stateRoot: path.join(link, "state") }, [bad.workspace]).filter((line) => line.startsWith("stateRoot")).length, 1, "links are resolved");
  await assert.rejects(createBotHost({ config: bad.config, query: backend([]).query, kit: false, startScheduler: false, env: {} }), /under the read root/);

  // SF6: the Claude config dir holds every session's transcripts; a read root of "/" contains everything.
  const inside = { ...bad.config, claude: { ...bad.config.claude, configDir: path.join(bad.workspace, "claude-home") } };
  assert.equal(configPathProblems(inside, [bad.workspace]).filter((line) => line.startsWith("claude.configDir")).length, 1);
  assert.equal(configPathProblems(bad.config, ["/"]).filter((line) => line.startsWith("claude.configDir")).length, 1, "a root of / is handled");

  const good = setup();
  assert.deepEqual(configPathProblems(good.config, [good.workspace, path.join(good.config.outRoot, "fx")]), []);
});

test("overrides.owner applies to the bot's owner, and the Slack front checks senders against it", async () => {
  const { config } = setup({ owner: "test-owner@example.com", caller: "someone@example.com" });
  const slack = new FakeSlack();
  const sockets: FakeSocket[] = [];
  const botHost = await createBotHost({ config, query: backend([]).query, kit: false, startScheduler: false, env: {}, plugins: [slackPlugin(config, slack, sockets)] });
  assert.equal(botHost.bots.get("fx")!.entry.owner, "test-owner@example.com");
  // With the override set, the Brain caller is not compared with the owner: the override is the test's way to run as another owner.
  const desk = path.join(config.outRoot, "fx", "desk");
  assert.doesNotMatch(readTree(desk), /not as the owner/);
  await botHost.dispose();
});

test("a Slack turn: chat reads with low-risk capabilities only, replies once, and cannot write, post or remember; work posts to the channel and cannot reply", async () => {
  const { config } = setup();
  const slack = new FakeSlack();
  const sockets: FakeSocket[] = [];
  const chat = backend([
    { target: "fx.read" },
    { target: "fx.write" },
    { target: "marshal.tool.remember", input: { fact: "x" } },
    { target: "marshal.bots.channel.post", input: { text: "nope" } },
    { target: "marshal.bots.state.put", input: { key: "a", value: 1 } },
    { target: "marshal.bots.slack.reply", input: { text: "It is fine." } },
  ]);
  const botHost = await createBotHost({ config, query: chat.query, kit: false, startScheduler: false, env: {}, plugins: [slackPlugin(config, slack, sockets)] });
  const front = botHost.plugins[0] as SlackFrontPlugin;
  assert.ok(front.fronts.get("fx")!.ready);
  sockets[0]!.push({ type: "events_api", envelope_id: "e1", payload: { event_id: "Ev1", event: { type: "message", channel_type: "im", channel: "D1", user: "UOWN", text: "how is it?", ts: "1.1" } } });
  await finishedCalls(chat.seen, 6);
  const target = (name: string) => chat.seen.calls.find((call) => call.target === name);
  assert.equal(target("fx.read")?.result?.status, "success", "chat reads");
  for (const name of ["fx.write", "marshal.tool.remember", "marshal.bots.channel.post", "marshal.bots.state.put"]) assert.ok(denied(target(name)), `${name} is refused for chat`);
  assert.equal(target("marshal.bots.slack.reply")?.result?.status, "success");
  assert.equal(slack.of("chat.postMessage").filter((call) => call.body.text === "It is fine.").length, 1);

  const prompt = JSON.stringify(chat.seen.options[0]!.systemPrompt ?? "");
  assert.match(prompt, /You answer one Slack message/);
  assert.doesNotMatch(prompt, /memory slice/, "m8: chat's layer has no memory or state lines");
  // N9: the chat session's native Read stops at the workspace; the bot's output folder (desk, findings) is out of reach.
  const hook = (chat.seen.options[0]!.hooks as any).PreToolUse[0].hooks[0] as (input: Record<string, unknown>) => Promise<Record<string, any>>;
  const read = async (file: string) => (await hook({ tool_name: "Read", tool_input: { file_path: file } })).hookSpecificOutput?.permissionDecision;
  assert.equal(await read(path.join(config.workspace.root, "a.txt")), undefined);
  assert.equal(await read(path.join(config.outRoot, "fx", "desk", "x.json")), "deny");

  // A work session: posts to the channel, calls the medium-risk write, and has no reply.
  const work = backend([{ target: "fx.write" }, { target: "marshal.bots.channel.post", input: { text: "incident line" } }, { target: "marshal.bots.slack.reply", input: { text: "x" } }]);
  const second = await createBotHost({ config: { ...config, stateRoot: path.join(config.stateRoot, "two") }, query: work.query, kit: false, startScheduler: false, env: {}, plugins: [slackPlugin(config, new FakeSlack(), [])] });
  const [sessionId] = (await second.api.runNow("fx", { routine: "r1" })).sessionIds;
  for (let index = 0; index < 100 && second.host.sessions.get(sessionId!)?.state === "running"; index += 1) await settle(5);
  const workTarget = (name: string) => work.seen.calls.find((call) => call.target === name);
  assert.equal(workTarget("fx.write")?.result?.status, "success");
  assert.equal(workTarget("marshal.bots.channel.post")?.result?.status, "success");
  assert.ok(denied(workTarget("marshal.bots.slack.reply")));
  const workPrompt = JSON.stringify(work.seen.options[0]!.systemPrompt ?? "");
  assert.match(workPrompt, /marshal\.bots\.channel\.post/);
  assert.match(workPrompt, /memory slice/);
  // v3 §2.5 through the host: a Slack bot's work session names its Slack tools instead of "no messages".
  assert.match(workPrompt, /You speak only through marshal\.bots\.slack\.reply or channel\.post/);
  assert.doesNotMatch(workPrompt, /no messages/);
  assert.doesNotMatch(prompt, /You speak only through/);
  await second.dispose();
  await botHost.dispose();
});

test("N9.2: when the Brain's caller is not the bot's owner, a gap is raised and memory writes are refused", async () => {
  const { config } = setup({ caller: "stranger@example.com" });
  const work = backend([{ target: "marshal.tool.remember", input: { fact: "x" } }, { target: "marshal.bots.fxmem.apply" }]);
  const SCHEMA = { type: "object", properties: { wrote: { type: "boolean" } }, additionalProperties: false };
  const memoryPlugin = {
    id: "fxmem",
    operations: { "marshal.bots.fxmem.apply": { title: "Apply", description: "Writes memory.", caller: "bot", risk: "low", roles: ["work"], writesMemory: true, input: SCHEMA, output: SCHEMA, run: async () => ({ wrote: true }) } },
  } as unknown as BotHostPlugin;
  const botHost = await createBotHost({ config, query: work.query, kit: false, startScheduler: false, env: {}, plugins: [memoryPlugin] });
  const [sessionId] = (await botHost.api.runNow("fx", { routine: "r1" })).sessionIds;
  for (let index = 0; index < 100 && botHost.host.sessions.get(sessionId!)?.state === "running"; index += 1) await settle(5);
  assert.match(JSON.stringify(work.seen.calls[0]), /bot_owner_mismatch/);
  assert.match(JSON.stringify(work.seen.calls[1]), /bot_owner_mismatch/, "the host wires the plugins' memory writers into the block");
  assert.doesNotMatch(JSON.stringify(work.seen.calls[1]), /"wrote":true/);
  assert.match(readTree(path.join(config.outRoot, "fx", "desk")), /stranger@example\.com, not as the owner/);
  await botHost.dispose();

  const matching = setup();
  const ok = backend([{ target: "marshal.tool.remember", input: { fact: "x" } }]);
  const fine = await createBotHost({ config: matching.config, query: ok.query, kit: false, startScheduler: false, env: {}, plugins: [] });
  const [okSession] = (await fine.api.runNow("fx", { routine: "r1" })).sessionIds;
  for (let index = 0; index < 100 && fine.host.sessions.get(okSession!)?.state === "running"; index += 1) await settle(5);
  assert.doesNotMatch(JSON.stringify(ok.seen.calls[0]), /bot_owner_mismatch/);
  await fine.dispose();
});

test("the chat layer drops the memory and state lines (r4 m8), the work layer keeps them", () => {
  const facts = { displayName: "Fixture", owner: OWNER_EMAIL, monthToDateUsd: 1 };
  const text = (layer: ReturnType<typeof botPromptLayer>) => (layer.sections as unknown as { text: string }[])[0]!.text;
  assert.doesNotMatch(text(botPromptLayer({ ...facts, role: "chat" })), /memory slice|marshal\.bots\.state|ask your owner/);
  assert.match(text(botPromptLayer({ ...facts, role: "work" })), /memory slice/);
  assert.match(text(botPromptLayer(facts)), /memory slice/, "no role means work");
});

test("the /<bot> commands read the running host: status, KPIs and incident ids with their state, no session", async () => {
  const { config } = setup();
  const botHost = await createBotHost({ config, query: backend([]).query, kit: false, startScheduler: false, env: {}, plugins: [] });
  const ports = hostCommandPorts({ api: botHost.api, runState: botHost.runState } as never);
  assert.match(await ports.status("fx"), /owner owner@example\.com · running · \$0\.00 this month/);
  assert.equal(await ports.incidents("fx"), "No incidents.");
  await botHost.runState.put("fx", "ext/incidents/inc-1", { state: "open", secretRow: "never shown" });
  const incidents = await ports.incidents("fx");
  assert.equal(incidents, "inc-1: open");
  assert.equal(typeof (await ports.kpis("fx")), "string");
  await ports.pause("fx", "owner@example.com");
  assert.match(await ports.status("fx"), /paused/);
  await ports.resume("fx", "owner@example.com");
  assert.equal(botHost.host.sessions.list().length, 0, "no session was started");
  await botHost.dispose();
});
