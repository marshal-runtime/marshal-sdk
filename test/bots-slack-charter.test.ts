import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";

import { slackFrontPlugin, type BotSlackFront, type SlackFrontPlugin } from "../src/bots/host/slack/front.js";
import { fakeContext, FakeSlack, FakeSocket, loadedBot, settle, tmpDir, tokenFile, type FakeContext } from "./slack-fakes.js";

const yielding = () => new Promise<void>((resolve) => setImmediate(resolve));
const dm = (user: string, text: string, ts: string) => ({ type: "message", channel_type: "im", channel: "D1", user, text, ts });
const mention = (user: string, text: string, ts: string, threadTs?: string) => ({ type: "app_mention", channel: "CWORK", user, text, ts, ...(threadTs ? { thread_ts: threadTs } : {}) });

/** A charter bot's front over the same fakes the v3 front tests use; `agents.send` records the resumed messages. */
async function charterRig(replyMaxChars?: number, allow: string[] = []) {
  const dir = tmpDir();
  const secrets = path.join(dir, "secrets");
  fs.mkdirSync(secrets);
  const slack = new FakeSlack();
  const bot = { ...loadedBot(dir), identity: "charter" };
  const context = fakeContext(dir, bot) as FakeContext & { host: { agents?: { send(id: string, text: string, mode: string): unknown } } };
  const sent: { id: string; text: string }[] = [];
  context.host.agents = {
    send: (id, text) => {
      sent.push({ id, text });
      return {};
    },
  };
  const sockets: FakeSocket[] = [];
  const plugin: SlackFrontPlugin = slackFrontPlugin({
    settingsOf: () => ({ botTokenFile: tokenFile(secrets, "bot", "xoxb-test-bot"), appTokenFile: tokenFile(secrets, "app", "xapp-1-test"), allow, channel: "private", ...(replyMaxChars ? { replyMaxChars } : {}) }),
    memoryFilter: true,
    capabilityRisks: async () => new Map(),
    ports: () => ({ status: async () => "", kpis: async () => "", incidents: async () => "", pause: async () => undefined, resume: async () => undefined }),
    transport: slack.transport,
    connect: () => (sockets.push(new FakeSocket()), sockets.at(-1)!),
    sleep: yielding,
    watchMs: 1,
  });
  await plugin.start!(context);
  const front = plugin.fronts.get("fx") as BotSlackFront;
  let counter = 0;
  const deliver = async (event: Record<string, unknown>) => {
    sockets[0]!.push({ type: "events_api", envelope_id: `env-${(counter += 1)}`, payload: { event_id: `Ev${counter}`, event } });
    await settle(10);
  };
  const reply = (input: Record<string, unknown>, sessionId: string) => plugin.operations!["marshal.bots.slack.reply"]!.run({ bot: "fx", sessionId, by: sessionId, input }, undefined as never);
  return { dir, slack, context, plugin, front, deliver, sent, reply };
}

test("a charter composer's DMs resume one session per person; a thread is its own conversation", async () => {
  const { context, front, deliver, sent, plugin } = await charterRig();
  await settle();
  await deliver(dm("UOWN", "first", "5.5"));
  assert.equal(context.emitted.length, 1);
  assert.equal(front.conversations!.get("dm:UOWN")!.sessionId, "sess-1");
  assert.deepEqual(plugin.conversationOf("sess-1"), { key: "dm:UOWN", owner: true, live: true, user: "UOWN" });

  await deliver(dm("UOWN", "second", "5.6"));
  assert.equal(context.emitted.length, 1, "no new session: the DM resumed sess-1");
  assert.equal(sent.length, 1);
  assert.equal(sent[0]!.id, "sess-1");
  assert.match(sent[0]!.text, /second/);
  assert.equal(front.store.session("sess-1")!.eventId, "fx-Ev2", "a reply goes to the newest message");

  context.nextSessionId = "sess-2";
  await deliver(mention("UOWN", "<@UBOT> status?", "9.9"));
  assert.equal(context.emitted.length, 2, "a thread is a new conversation");
  assert.equal(front.conversations!.get("slack:CWORK:9.9")!.sessionId, "sess-2");
  await deliver(mention("UOWN", "<@UBOT> and now?", "9.10", "9.9"));
  assert.equal(context.emitted.length, 2, "the same thread resumes sess-2");
  assert.equal(sent.at(-1)!.id, "sess-2");
});

test("a failed session is not resumed: the conversation starts a new one", async () => {
  const { context, front, deliver, sent } = await charterRig();
  await settle();
  await deliver(dm("UOWN", "first", "5.5"));
  context.sessionStates.set("sess-1", "failed");
  context.nextSessionId = "sess-9";
  await deliver(dm("UOWN", "again", "5.6"));
  assert.equal(sent.length, 0);
  assert.equal(context.emitted.length, 2);
  assert.equal(front.conversations!.get("dm:UOWN")!.sessionId, "sess-9");
});

test("slack.reply: the ask is recorded by the host once a day per person; the reply is capped at 700 unless the owner raised it", async () => {
  const { front, deliver, reply, slack } = await charterRig();
  await settle();
  await deliver(dm("UOWN", "hi", "5.5"));
  await reply({ text: "Report is green.", ask: "Which channel should reports go to?" }, "sess-1");
  assert.deepEqual(front.notebook!.read().asks.map((ask) => [ask.person, ask.text, ask.key]), [["UOWN", "Which channel should reports go to?", "dm:UOWN"]]);
  await reply({ text: "One more thing.", ask: "A second question the same day?" }, "sess-1");
  assert.equal(front.notebook!.read().asks.length, 1, "at most one ask per person per day; the reply still went out");
  assert.equal(slack.of("chat.postMessage").filter((post) => post.body.channel === "D1").length >= 2, true);
  await assert.rejects(reply({ text: "x".repeat(701) }, "sess-1"), /at most 700 characters/);
  await assert.rejects(reply({ text: "x", ask: "" }, "sess-1"), /ask/);
  await assert.rejects(reply({ text: "x", other: 1 }, "sess-1"), /takes only \{text\}/);
});

test("the owner can raise the cap in bots.json; the person's next message closes their open asks", async () => {
  const { front, deliver, reply } = await charterRig(1200);
  await settle();
  await deliver(dm("UOWN", "hi", "5.5"));
  await reply({ text: "y".repeat(1000), ask: "Q?" }, "sess-1");
  assert.equal(front.notebook!.read().asks[0]!.status, "open");
  await deliver(dm("UOWN", "the answer", "5.6"));
  assert.equal(front.notebook!.read().asks[0]!.status, "closed");
});

test("a v3 package bot's front is unchanged: no conversation index, no notebook", async () => {
  const dir = tmpDir();
  const secrets = path.join(dir, "secrets");
  fs.mkdirSync(secrets);
  const slack = new FakeSlack();
  const context = fakeContext(dir, loadedBot(dir));
  const plugin = slackFrontPlugin({
    settingsOf: () => ({ botTokenFile: tokenFile(secrets, "bot", "xoxb-test-bot"), appTokenFile: tokenFile(secrets, "app", "xapp-1-test"), allow: [], channel: "private" }),
    memoryFilter: true,
    capabilityRisks: async () => new Map(),
    ports: () => ({ status: async () => "", kpis: async () => "", incidents: async () => "", pause: async () => undefined, resume: async () => undefined }),
    transport: slack.transport,
    connect: () => new FakeSocket(),
    sleep: yielding,
    watchMs: 1,
  });
  await plugin.start!(context);
  const front = plugin.fronts.get("fx")!;
  assert.equal(front.conversations, undefined);
  assert.equal(front.notebook, undefined);
  assert.equal(plugin.operations!["marshal.bots.slack.reply"]!.charterRoles?.join(), "composer");
});

test("n10: once a non-owner has written into a conversation, its owner flag stays false, so the composer's memory write is refused", async () => {
  const { context, front, deliver, plugin } = await charterRig(undefined, ["Colleague@Example.com"]);
  await settle();
  await deliver(mention("UOWN", "<@UBOT> start", "9.9"));
  assert.equal(front.conversations!.get("slack:CWORK:9.9")!.owner, true);
  await deliver(mention("UCOL", "<@UBOT> me too", "9.10", "9.9"));
  assert.equal(front.conversations!.get("slack:CWORK:9.9")!.owner, false, "a colleague spoke");
  await deliver(mention("UOWN", "<@UBOT> and me again", "9.11", "9.9"));
  assert.equal(context.emitted.length, 1, "one session throughout");
  assert.equal(front.conversations!.get("slack:CWORK:9.9")!.owner, false, "the owner's later message does not reset it");
  assert.equal(plugin.conversationOf("sess-1")!.owner, false);
  // The guard reads that flag.
  const { decideCharterCall } = await import("../src/bots/core/charter-roles.js");
  const profile = { id: "a", capabilities: new Map(), composerCapabilities: new Set<string>() };
  const flag = plugin.conversationOf("sess-1")!;
  assert.equal(decideCharterCall({ bot: "fx", role: "composer", profile, conversation: { key: flag.key, owner: flag.owner }, readRoots: [] }, "marshal.tool.remember", { fact: "x" }).decision, "deny");
});

test("DMs with the owner keep the flag true; conversations.json is private", async () => {
  const { dir, front, deliver } = await charterRig();
  await settle();
  await deliver(dm("UOWN", "one", "5.5"));
  await deliver(dm("UOWN", "two", "5.6"));
  assert.equal(front.conversations!.get("dm:UOWN")!.owner, true);
  const folder = path.join(dir, "state", "bots", "fx", "host", "conversations");
  assert.equal(fs.statSync(path.join(folder, "conversations.json")).mode & 0o777, 0o600);
  assert.equal(fs.statSync(folder).mode & 0o777, 0o700);
  assert.deepEqual(fs.readdirSync(folder), ["conversations.json"], "no temp file is left behind");
});

test("n9: a thread shows bot-level facts only, with asks only in a DM session (the notebook asks of whoever started the thread stay out)", async () => {
  const { front } = await charterRig();
  await settle();
  front.notebook!.recordAsk({ person: "UOWN", text: "Private question for the owner?", key: "dm:UOWN" });
  const { notebookViewFor, renderNotebook } = await import("../src/bots/core/notebook.js");
  const book = front.notebook!.read();
  // The host's rule (bot-host charterLayerOf): a person is named only for a `dm:` conversation key.
  const personFor = (key: string, user: string) => (key === `dm:${user}` ? user : undefined);
  assert.ok(renderNotebook(notebookViewFor(book, personFor("dm:UOWN", "UOWN"))).includes("Private question"));
  assert.ok(!renderNotebook(notebookViewFor(book, personFor("slack:CWORK:9.9", "UOWN"))).includes("Private question"));
});
