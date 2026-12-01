import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

import { BotEntryError } from "../src/bots/types.js";
import { readExtensionBots } from "../src/bots/core/bot-entries.js";

const IDENTITY = "@zyg/databot";

const agent = (id: string, profile: Record<string, unknown> = {}, extra: Record<string, unknown> = {}) => ({
  id,
  title: id,
  profile: { prompt: `profiles/${id}.prompt.md`, promptMode: "append", mcpServers: [], ...profile },
  outputs: [{ kind: "file" }],
  ports: [],
  ...extra,
});

const routine = (agentId: string, extra = "") => `title: ${agentId}\ntriggers:\n  schedules: ["0 * * * *"]\nbody:\n  extension: { id: "${IDENTITY}", agent: ${agentId} }\n${extra}`;

const bot = (extra: Record<string, unknown> = {}) => ({
  id: "databot",
  title: "Databot",
  description: "Owns the data pipelines.",
  owner: "omer@example.com",
  agents: ["watcher", "investigator"],
  routines: ["routines/watch.yaml", "routines/investigate.yaml"],
  identity: { displayName: "Databot", handle: "databot" },
  budget: { monthlyUsd: 400, alertAt: [0.5, 0.8, 1] },
  kpis: [
    { id: "coverage", title: "Coverage", unit: "ratio", better: "up", target: 0.8, role: "accountable", primary: true, measure: { capability: "databot.kpi.coverage" }, schedule: "0 6 * * *", window: "7d" },
    { id: "success", title: "Success", unit: "ratio", better: "up", role: "context", measure: { capability: "databot.kpi.success", input: { limit: 5 } }, schedule: "5 * * * *", window: "24h" },
  ],
  ...extra,
});

interface Options {
  bots?: unknown;
  agents?: unknown[];
  files?: Record<string, string>;
  capabilities?: string[];
}

function pkg(options: Options = {}): string {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "marshal-sdk-bots-")));
  const write = (relative: string, content: string) => {
    const target = path.join(root, ...relative.split("/"));
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, content);
  };
  write(
    "runtime-extension.json",
    JSON.stringify({
      schemaVersion: 1,
      identity: IDENTITY,
      version: "0.1.0",
      entrypoint: "dist/index.cjs",
      moduleFormat: "commonjs-bundle-v1",
      contributes: {
        capabilities: options.capabilities ?? ["databot.kpi.coverage", "databot.kpi.success"],
        agents: options.agents ?? [agent("watcher", {}, { routine: "routines/watch.yaml" }), agent("investigator")],
        ...(options.bots === null ? {} : { bots: options.bots ?? [bot()] }),
      },
    }),
  );
  write("dist/index.cjs", "module.exports = { activate() { return {}; } };");
  write("profiles/watcher.prompt.md", "Watch.");
  write("profiles/investigator.prompt.md", "Investigate.");
  write("routines/watch.yaml", routine("watcher"));
  write("routines/investigate.yaml", routine("investigator"));
  for (const [relative, content] of Object.entries(options.files ?? {})) write(relative, content);
  return root;
}

const refused = (options: Options, pattern: RegExp) =>
  assert.throws(
    () => readExtensionBots(pkg(options)),
    (error) => {
      assert.ok(error instanceof BotEntryError, `expected a BotEntryError, got ${String(error)}`);
      assert.equal((error as BotEntryError).code, "invalid-request");
      assert.match((error as Error).message, pattern);
      return true;
    },
  );

test("a valid package reads into its bots", () => {
  const read = readExtensionBots(pkg());
  assert.equal(read.identity, IDENTITY);
  assert.equal(read.bots.length, 1);
  const [one] = read.bots;
  assert.equal(one!.id, "databot");
  assert.deepEqual(one!.agents, ["watcher", "investigator"]);
  assert.deepEqual(one!.routines, ["routines/watch.yaml", "routines/investigate.yaml"]);
  assert.deepEqual(one!.budget, { monthlyUsd: 400, alertAt: [0.5, 0.8, 1] });
  assert.equal(one!.identity?.displayName, "Databot");
  assert.equal(one!.kpis?.length, 2);
  assert.equal(one!.kpis?.find((kpi) => kpi.role === "accountable")?.primary, true);
});

test("a package without bots returns none", () => {
  assert.deepEqual(readExtensionBots(pkg({ bots: null })).bots, []);
});

test("bots must be a list of 1 to 8 with unique ids", () => {
  refused({ bots: {} }, /must be a list/);
  refused({ bots: [] }, /1 to 8 bots/);
  refused({ bots: Array.from({ length: 9 }, (_, index) => bot({ id: `bot${index}` })) }, /1 to 8 bots/);
  refused({ bots: [bot({ id: "Bad Id" })] }, /bot id/);
  refused({ bots: [bot({ agents: ["watcher"], routines: ["routines/watch.yaml"] }), bot({ agents: ["investigator"], routines: ["routines/investigate.yaml"] })] }, /bot "databot" repeats/);
});

test("only known keys are allowed on a bot, a KPI, the budget, the identity and the memory", () => {
  refused({ bots: [bot({ outputs: [] })] }, /unknown key "outputs"/);
  refused({ bots: [bot({ budget: { monthlyUsd: 5, hardCap: true } })] }, /unknown key "hardCap"/);
  refused({ bots: [bot({ identity: { displayName: "D", avatar: "x" } })] }, /unknown key "avatar"/);
  refused({ bots: [bot({ memory: { slice: true, home: "personal" } })] }, /unknown key "home"/);
  const kpi = { ...bot().kpis![0]!, extra: 1 };
  refused({ bots: [bot({ kpis: [kpi] })] }, /unknown key "extra"/);
});

test("the owner must be an email address", () => {
  refused({ bots: [bot({ owner: "omer" })] }, /owner must be an email/);
  refused({ bots: [bot({ owner: undefined })] }, /owner must be an email/);
});

test("agents: 1 to 16, declared by the package, in one bot only, append mode with explicit mcpServers", () => {
  refused({ bots: [bot({ agents: [] })] }, /1 to 16 agents/);
  refused({ bots: [bot({ agents: ["watcher", "ghost"] })] }, /agent "ghost" is not declared/);
  refused({ bots: [bot({ agents: ["watcher"], routines: ["routines/watch.yaml"] }), bot({ id: "other", agents: ["watcher"], routines: [] })] }, /already belongs to bot "databot"/);
  refused({ agents: [agent("watcher", { promptMode: "replace" }, { routine: "routines/watch.yaml" }), agent("investigator")] }, /promptMode "append"/);
  refused({ agents: [agent("watcher", { promptMode: undefined }, { routine: "routines/watch.yaml" }), agent("investigator")] }, /promptMode "append"/);
  refused({ agents: [agent("watcher", { mcpServers: undefined }, { routine: "routines/watch.yaml" }), agent("investigator")] }, /must set mcpServers/);
});

test("routines: portable files in the package whose body starts this package's own bot agent", () => {
  refused({ bots: [bot({ routines: ["../outside.yaml"] })] }, /portable path/);
  refused({ bots: [bot({ routines: ["routines/watch.yaml", "routines/missing.yaml"] })] }, /missing/);
  refused({ bots: [bot({ routines: ["routines/watch.txt"] })] }, /\.yaml or \.yml/);
  refused({ files: { "routines/watch.yaml": "title: broken\nbody: {}\n" } }, /routine "routines\/watch.yaml"/);
  refused({ files: { "routines/watch.yaml": routine("watcher").replace(IDENTITY, "@other/pkg") } }, /starts extension @other\/pkg/);
  refused({ files: { "routines/watch.yaml": `title: t\nbody:\n  agent: { prompt: "do it" }\n` } }, /extension body/);
  refused({ bots: [bot({ agents: ["watcher"], routines: ["routines/watch.yaml", "routines/investigate.yaml"] })] }, /not one of this bot's agents/);
  refused({ files: { "routines/watch.yaml": routine("watcher", "outputs:\n  channels: [\"#data\"]\n") } }, /outputs\.channels/);
  refused({ files: { "routines/watch.yaml": routine("watcher", "outputs:\n  people: [\"a@b.c\"]\n") } }, /outputs\.channels or outputs\.people/);
  refused({ bots: [bot({ routines: ["routines/watch.yaml", "routines/watch.yml"] })], files: { "routines/watch.yml": routine("investigator") } }, /already used in this bot/);
});

test("an agent's default routine must be one of the bot's routines", () => {
  refused({ agents: [agent("watcher", {}, { routine: "routines/other.yaml" }), agent("investigator")], files: { "routines/other.yaml": routine("watcher") } }, /default routine "routines\/other.yaml"/);
});

test("budget: above 0 and at most 100000; alertAt sorted, unique and within (0, 10]", () => {
  refused({ bots: [bot({ budget: { monthlyUsd: 0 } })] }, /monthlyUsd must be above 0/);
  refused({ bots: [bot({ budget: { monthlyUsd: 100_001 } })] }, /monthlyUsd must be above 0/);
  refused({ bots: [bot({ budget: { monthlyUsd: 10, alertAt: [0.8, 0.5] } })] }, /sorted ascending/);
  refused({ bots: [bot({ budget: { monthlyUsd: 10, alertAt: [0.5, 0.5] } })] }, /sorted ascending/);
  refused({ bots: [bot({ budget: { monthlyUsd: 10, alertAt: [0] } })] }, /above 0 and at most 10/);
  refused({ bots: [bot({ budget: { monthlyUsd: 10, alertAt: [11] } })] }, /above 0 and at most 10/);
});

test("kpis: at most 8, unique, one accountable and primary, capabilities of the package, cron and window", () => {
  const [accountable, context] = bot().kpis! as Record<string, any>[];
  const kpis = (...list: Record<string, unknown>[]) => ({ bots: [bot({ kpis: list })] });
  refused(kpis(...Array.from({ length: 9 }, (_, index) => ({ ...context, id: `k${index}` }))), /more than 8/);
  refused(kpis(accountable!, { ...context, id: "coverage" }), /KPI "coverage" repeats/);
  refused(kpis(context!), /exactly one KPI must be accountable/);
  refused(kpis(accountable!, { ...context, id: "second", role: "accountable", primary: true }), /exactly one KPI must be accountable/);
  refused(kpis({ ...accountable, primary: undefined }), /must also set primary: true/);
  refused(kpis(accountable!, { ...context, primary: true }), /context KPI cannot be primary/);
  refused(kpis({ ...accountable, measure: { capability: "databot.nope" } }), /not in this package's contributes\.capabilities/);
  refused(kpis({ ...accountable, schedule: "every day" }), /five-field cron/);
  refused(kpis({ ...accountable, window: "7 days" }), /window must look like/);
  refused(kpis({ ...accountable, window: "0d" }), /above zero/);
  refused(kpis({ ...accountable, unit: "apples" }), /unit must be one of/);
  refused(kpis({ ...accountable, better: "sideways" }), /better must be/);
});

test("identity and memory: name length, handle grammar, slice only true", () => {
  refused({ bots: [bot({ identity: { displayName: "" } })] }, /displayName/);
  refused({ bots: [bot({ identity: { displayName: "x".repeat(65) } })] }, /displayName/);
  refused({ bots: [bot({ identity: { displayName: "Databot", handle: "Data Bot" } })] }, /identity\.handle/);
  refused({ bots: [bot({ memory: { slice: "yes" } })] }, /memory\.slice/);
  refused({ bots: [bot({ memory: { slice: false } })] }, /memory\.slice can only be true/);
  const read = readExtensionBots(pkg({ bots: [bot({ memory: { slice: true } })] }));
  assert.deepEqual(read.bots[0]!.memory, { slice: true });
});

test("v3 C7: identity.slack, memory.playbook and watches", () => {
  const chatAgents = [agent("watcher", {}, { routine: "routines/watch.yaml" }), agent("investigator"), agent("chat")];
  const withChat = (extra: Record<string, unknown>) => bot({ agents: ["watcher", "investigator", "chat"], ...extra });
  const slack = (appId: string, agentId = "chat") => ({ displayName: "Databot", slack: { appId, agent: agentId } });
  const read = readExtensionBots(
    pkg({ agents: chatAgents, files: { "profiles/chat.prompt.md": "Chat." }, bots: [withChat({ identity: slack("A0CNE9ZPBNW"), memory: { playbook: false }, watches: [{ kind: "airflow_dag", id: "airflow_dag:dbt_hourly_tests" }] })] }),
  );
  const one = read.bots[0]!;
  assert.deepEqual(one.identity?.slack, { appId: "A0CNE9ZPBNW", agent: "chat" });
  assert.deepEqual(one.memory, { playbook: false });
  assert.deepEqual(one.watches, [{ kind: "airflow_dag", id: "airflow_dag:dbt_hourly_tests" }]);
  const files = { "profiles/chat.prompt.md": "Chat." };
  refused({ agents: chatAgents, files, bots: [withChat({ identity: slack("B123") })] }, /identity\.slack\.appId/);
  refused({ agents: chatAgents, files, bots: [withChat({ identity: { displayName: "D", slack: { appId: "A0CNE9ZPBNW", agent: "chat", token: "x" } } })] }, /unknown key "token"/);
  refused({ agents: chatAgents, files, bots: [withChat({ identity: slack("A0CNE9ZPBNW", "nobody") })] }, /not one of this bot's agents/);
  refused({ agents: chatAgents, files, bots: [withChat({ identity: slack("A0CNE9ZPBNW", "watcher") })] }, /started by one of the bot's routines/);
  refused({ agents: chatAgents, files, bots: [withChat({ memory: { playbook: "no" } })] }, /memory\.playbook/);
  refused({ agents: chatAgents, files, bots: [withChat({ watches: [{ kind: "dashboard", id: "x:y" }] })] }, /watches kind/);
  refused({ agents: chatAgents, files, bots: [withChat({ watches: [{ kind: "table", id: "no prefix" }] })] }, /watches id/);
  refused({ agents: chatAgents, files, bots: [withChat({ watches: [{ kind: "table", id: "table:a" }, { kind: "table", id: "table:a" }] })] }, /repeats/);
  refused({ agents: chatAgents, files, bots: [withChat({ watches: Array.from({ length: 65 }, (_, index) => ({ kind: "table", id: `table:t${index}` })) })] }, /more than 64/);
  // One app per bot.
  refused(
    {
      agents: [...chatAgents, agent("chat2")],
      files: { ...files, "profiles/chat2.prompt.md": "Chat." },
      bots: [
        bot({ agents: ["watcher", "chat"], routines: ["routines/watch.yaml"], identity: slack("A0CNE9ZPBNW") }),
        bot({ id: "other", agents: ["investigator", "chat2"], routines: ["routines/investigate.yaml"], identity: slack("A0CNE9ZPBNW", "chat2") }),
      ],
    },
    /already the app of bot "databot"/,
  );
});

test("no other agent's default routine may start a bot agent", () => {
  refused(
    {
      agents: [agent("watcher", {}, { routine: "routines/watch.yaml" }), agent("investigator"), agent("helper", {}, { routine: "routines/helper.yaml" })],
      files: { "routines/helper.yaml": routine("investigator") },
    },
    /agent "helper" has the default routine "routines\/helper.yaml", which starts agent "investigator" of bot "databot"/,
  );
  const read = readExtensionBots(
    pkg({ agents: [agent("watcher", {}, { routine: "routines/watch.yaml" }), agent("investigator"), agent("helper", {}, { routine: "routines/helper.yaml" })], files: { "routines/helper.yaml": routine("helper") } }),
  );
  assert.equal(read.bots.length, 1, "a non-bot agent starting itself is fine");
});

test("a refusal names the bot", () => {
  refused({ bots: [bot({ owner: "nope" })] }, /@zyg\/databot: bot "databot"/);
});
