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

function scriptedModel(seen: { turns: { prompt: string; calls: { target: string; result: any }[] }[] }): QueryFn {
  let count = 0;
  return (({ prompt, options }: any) =>
    (async function* () {
      let text = "";
      if (typeof prompt === "string") text = prompt;
      else for await (const message of prompt) text += JSON.stringify(message);
      const turn = { prompt: text, calls: [] as { target: string; result: any }[] };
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
  const seen = { turns: [] as { prompt: string; calls: { target: string; result: any }[] }[] };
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
