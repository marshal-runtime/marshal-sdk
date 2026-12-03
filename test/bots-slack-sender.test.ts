import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";

import { formBody, requestShape, SlackApi, SlackError } from "../src/bots/host/slack/api.js";
import { Destination, escapeForSlack, MAX_POST_CHARS, SlackSender, SlackSendError } from "../src/bots/host/slack/sender.js";
import { tokenProblem } from "../src/bots/host/slack/scan.js";
import { HostSlackStore } from "../src/bots/host/slack/store.js";
import { stateKeyProblem } from "../src/bots/host/capabilities.js";
import { FakeSlack, tmpDir } from "./slack-fakes.js";

function setup() {
  const dir = tmpDir();
  const slack = new FakeSlack();
  const api = new SlackApi({ botToken: "xoxb-test-bot-token", appToken: "xapp-1-test", transport: slack.transport, sleep: async () => undefined });
  const store = new HostSlackStore(dir, "fx");
  const sender = new SlackSender(api, store);
  store.setChannel({ id: "CCHAN", name: "bot-fx", isPrivate: true, createdBy: "host", createdAt: "2026-12-01T00:00:00.000Z" });
  sender.adoptChannel("CCHAN");
  store.putEvent("e1", { kind: "mention", channel: "CWORK", threadTs: "9.9", user: "UOWN", email: "owner@example.com", isOwner: true, at: "2026-12-01T00:00:00.000Z" });
  store.putEvent("e2", { kind: "dm", channel: "DDM1", user: "UOWN", email: "owner@example.com", isOwner: true, at: "2026-12-01T00:00:00.000Z" });
  store.putEvent("e3", { kind: "ask", channel: "CWORK", user: "UOWN", email: "owner@example.com", isOwner: true, responseUrl: "https://hooks.slack.com/commands/T/1/x", at: "2026-12-01T00:00:00.000Z" });
  return { dir, slack, api, store, sender };
}

test("the sender posts to the bot's channel, a thread, a DM and a response_url, and nowhere else", async () => {
  const { slack, sender } = setup();
  await sender.send(sender.channel(), "hello channel", { origin: "host" });
  await sender.send(sender.eventReply("e1"), "in thread", { origin: "model" });
  await sender.send(sender.eventReply("e2"), "in dm", { origin: "model" });
  await sender.send(sender.eventResponse("e3"), "private", { origin: "host" });
  const posts = slack.posts();
  assert.deepEqual(posts[0]!.body.channel, "CCHAN");
  assert.deepEqual([posts[1]!.body.channel, posts[1]!.body.thread_ts], ["CWORK", "9.9"]);
  assert.deepEqual([posts[2]!.body.channel, posts[2]!.body.thread_ts], ["DDM1", undefined]);
  assert.equal(posts[3]!.method, "response_url");
  assert.equal(posts[3]!.body.response_type, "ephemeral");
});

test("unthreaded drops thread_ts only from an ephemeral; a normal reply keeps its thread", async () => {
  const { slack, sender } = setup();
  await sender.send(sender.eventReply("e1"), "notice", { origin: "host", ephemeralTo: "UOWN", unthreaded: true });
  await sender.send(sender.eventReply("e1"), "notice", { origin: "host", ephemeralTo: "UOWN" });
  await sender.send(sender.eventReply("e1"), "reply", { origin: "host", unthreaded: true });
  const [toplevel, threaded, reply] = slack.posts();
  assert.deepEqual([toplevel!.method, toplevel!.body.channel, toplevel!.body.thread_ts, toplevel!.body.user], ["chat.postEphemeral", "CWORK", undefined, "UOWN"]);
  assert.deepEqual([threaded!.method, threaded!.body.thread_ts], ["chat.postEphemeral", "9.9"]);
  assert.deepEqual([reply!.method, reply!.body.thread_ts], ["chat.postMessage", "9.9"]);
});

test("a destination the sender didn't mint is refused on every path", async () => {
  const { slack, sender } = setup();
  for (const kind of ["channel", "event", "response"] as const) {
    await assert.rejects(sender.send(Destination.create(kind, "CFOREIGN"), "x", { origin: "host" }), (error: unknown) => error instanceof SlackSendError && error.code === "foreign_destination");
  }
  await assert.rejects(sender.send({ kind: "channel", ref: "CFOREIGN" } as unknown as Destination, "x", { origin: "host" }), (error: unknown) => error instanceof SlackSendError && error.code === "foreign_destination");
  assert.equal(slack.posts().length, 0);
});

test("the stored channel id is compared with the adopted one at send time", async () => {
  const { slack, store, sender } = setup();
  // A session cannot reach the store, but even a rewritten file is refused.
  store.setChannel({ id: "CEVIL", name: "bot-fx", isPrivate: true, createdBy: "host", createdAt: "2026-12-01T00:00:00.000Z" });
  await assert.rejects(sender.send(sender.channel(), "x", { origin: "host" }), (error: unknown) => error instanceof SlackSendError && error.code === "channel_mismatch");
  await assert.rejects(sender.update("CEVIL", "1.1", "x"), (error: unknown) => error instanceof SlackSendError && error.code === "channel_mismatch");
  assert.equal(slack.posts().length, 0);
});

test("a bot with no channel record or no adopted channel posts nothing to a channel", async () => {
  const dir = tmpDir();
  const slack = new FakeSlack();
  const api = new SlackApi({ botToken: "t", appToken: "a", transport: slack.transport });
  const store = new HostSlackStore(dir, "fx");
  const sender = new SlackSender(api, store);
  await assert.rejects(sender.send(sender.channel(), "x", { origin: "host" }), (error: unknown) => error instanceof SlackSendError && error.code === "no_channel");
  store.setChannel({ id: "C1", name: "bot-fx", isPrivate: true, createdBy: "host", createdAt: "x" });
  await assert.rejects(sender.send(sender.channel(), "x", { origin: "host" }), (error: unknown) => error instanceof SlackSendError && error.code === "channel_mismatch");
});

test("text: credentials, length and Slack control sequences", async () => {
  const { slack, sender } = setup();
  await assert.rejects(sender.send(sender.channel(), "token xoxb-1234567890-abcdefghij", { origin: "model" }), (error: unknown) => error instanceof SlackSendError && error.code === "credential");
  await assert.rejects(sender.send(sender.channel(), "x".repeat(MAX_POST_CHARS + 1), { origin: "model" }), (error: unknown) => error instanceof SlackSendError && error.code === "too_long");
  await assert.rejects(sender.send(sender.channel(), "   ", { origin: "model" }), (error: unknown) => error instanceof SlackSendError && error.code === "empty");
  await sender.send(sender.eventReply("e1"), "hi <!channel> <@UOWN> <#C1|x> & done", { origin: "model" });
  assert.equal(slack.posts().at(-1)!.body.text, "hi &lt;!channel&gt; &lt;@UOWN&gt; &lt;#C1|x&gt; &amp; done");
  await sender.send(sender.channel(), "<@UOWN> look", { origin: "host" });
  assert.equal(slack.posts().at(-1)!.body.text, "<@UOWN> look");
  assert.equal(escapeForSlack("<a>"), "&lt;a&gt;");
});

test("tokenProblem names the format and never returns the match", () => {
  assert.equal(tokenProblem("ghp_abcdefghijklmnopqrstuvwxyz0123456789"), "github-token");
  assert.equal(tokenProblem("AKIAABCDEFGHIJKLMNOP"), "aws-key");
  assert.equal(tokenProblem("-----BEGIN RSA PRIVATE KEY-----"), "private-key");
  assert.equal(tokenProblem("xapp-1-A0123-456-abcdef"), "slack-app-token");
  assert.equal(tokenProblem("an ordinary sentence about dbt_hourly_tests"), undefined);
});

test("a response_url must be Slack's own host", async () => {
  const slack = new FakeSlack();
  const api = new SlackApi({ botToken: "t", appToken: "a", transport: slack.transport });
  await assert.rejects(api.postToUrl("https://evil.example/hooks", { text: "x" }), (error: unknown) => error instanceof SlackError && error.code === "foreign_host");
  await assert.rejects(api.postToUrl("http://hooks.slack.com/x", { text: "x" }), (error: unknown) => error instanceof SlackError);
  await api.postToUrl("https://hooks.slack.com/commands/1", { text: "x" });
  assert.equal(slack.calls.length, 1);
});

test("a 429 is retried after Retry-After, then fails", async () => {
  let attempts = 0;
  const waits: number[] = [];
  const api = new SlackApi({
    botToken: "t",
    appToken: "a",
    sleep: async (ms) => void waits.push(ms),
    transport: async () => {
      attempts += 1;
      return attempts < 3 ? { status: 429, retryAfterSeconds: 2, json: {} } : { status: 200, json: { ok: true } };
    },
  });
  await api.call("chat.postMessage", {});
  assert.deepEqual(waits, [2000, 2000]);
  attempts = -10;
  await assert.rejects(api.call("chat.postMessage", {}), (error: unknown) => error instanceof SlackError && error.code === "ratelimited");
});

test("the host store lives outside run state and is private", () => {
  const dir = tmpDir();
  const store = new HostSlackStore(dir, "fx");
  store.putEvent("a/b:c", { kind: "dm", channel: "D1", user: "U1", email: "a@b.c", isOwner: true, at: "t" });
  const file = path.join(dir, "bots", "fx", "host", "slack", "events", "a_b_c.json");
  assert.ok(fs.existsSync(file));
  assert.equal(fs.statSync(file).mode & 0o077, 0);
  assert.ok(path.relative(path.join(dir, "bots", "fx", "state"), file).startsWith(".."), "the host store must not be inside run state");
  assert.equal(store.bump("posts"), 1);
  assert.equal(store.bump("posts"), 2);
  assert.equal(store.recordStart(), 1);
});

test("reserved prefixes keep sessions out of the host store: read, write and list", () => {
  const reserved = ["host/", "slack/"];
  for (const key of ["host/slack/channel.json", "host/slack/events/x", "slack/channel", "slack/events/e1"]) {
    for (const use of ["read", "write"] as const) assert.match(stateKeyProblem(key, use, reserved) ?? "", /belong to the bot host/, `${use} ${key}`);
  }
  for (const prefix of ["host", "host/", "host/slack", "slack", "slack/"]) assert.match(stateKeyProblem(prefix, "prefix", reserved) ?? "", /belong to the bot host/, `list ${prefix}`);
  assert.equal(stateKeyProblem("ext/incidents/a", "read", reserved), undefined);
  assert.equal(stateKeyProblem("hosting/x", "read", reserved), undefined);
});

test("every Web API call goes as a form, so read methods such as bots.info and users.info see their arguments", async () => {
  const seen: { method: string; form?: boolean }[] = [];
  const api = new SlackApi({ botToken: "t", appToken: "a", transport: async (request) => (seen.push({ method: request.method, form: request.form }), { status: 200, json: { ok: true } }) });
  for (const method of ["bots.info", "users.info", "conversations.replies", "chat.postMessage", "auth.test"]) await api.call(method, { bot: "B1" });
  assert.deepEqual(seen.map((call) => call.form), [true, true, true, true, true]);
  const body = new URLSearchParams(formBody({ bot: "B1", unfurl_links: false, blocks: [{ type: "section" }], skipped: undefined, empty: null }));
  assert.deepEqual(Object.fromEntries(body), { bot: "B1", unfurl_links: "false", blocks: '[{"type":"section"}]' });
  // What the https transport sends: a form for a Web API call, JSON for a response_url.
  assert.deepEqual(requestShape({ form: true, body: { bot: "B1" } }), { contentType: "application/x-www-form-urlencoded", body: "bot=B1" });
  assert.deepEqual(requestShape({ body: { text: "hi" } }), { contentType: "application/json; charset=utf-8", body: '{"text":"hi"}' });
});
