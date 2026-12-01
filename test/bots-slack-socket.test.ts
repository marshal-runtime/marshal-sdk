import assert from "node:assert/strict";
import { test } from "node:test";

import { SlackApi } from "../src/bots/host/slack/api.js";
import { SocketModeClient } from "../src/bots/host/slack/socket.js";
import { FakeSlack, FakeSocket, settle } from "./slack-fakes.js";

function client() {
  const slack = new FakeSlack();
  const api = new SlackApi({ botToken: "b", appToken: "a", transport: slack.transport });
  const sockets: FakeSocket[] = [];
  const events: any[] = [];
  const logs: string[] = [];
  const socket = new SocketModeClient({
    api,
    log: (line) => logs.push(line),
    backoffMs: [1],
    sleep: async () => undefined,
    connect: () => {
      const created = new FakeSocket();
      sockets.push(created);
      return created;
    },
    handlers: {
      onEventsApi: async (payload) => void events.push(["events", payload]),
      onSlashCommand: async (payload) => void events.push(["slash", payload]),
      onInteractive: async (payload) => void events.push(["interactive", payload]),
    },
  });
  return { slack, socket, sockets, events, logs };
}

test("every envelope is acknowledged before its handler runs, and hello logs num_connections", async () => {
  const { slack, socket, sockets, events, logs } = client();
  await socket.start();
  assert.equal(slack.of("apps.connections.open")[0]!.token, "a", "opened with the app token");
  const link = sockets[0]!;
  link.push({ type: "hello", num_connections: 1 });
  link.push({ type: "events_api", envelope_id: "env-1", payload: { event: { type: "app_mention" } } });
  link.push({ type: "slash_commands", envelope_id: "env-2", payload: { command: "/fx" } });
  link.push({ type: "interactive", envelope_id: "env-3", payload: { type: "block_actions" } });
  assert.deepEqual(link.sent, [{ envelope_id: "env-1" }, { envelope_id: "env-2" }, { envelope_id: "env-3" }], "acks go out synchronously");
  await settle();
  assert.deepEqual(events.map((event) => event[0]), ["events", "slash", "interactive"]);
  assert.ok(logs.some((line) => line.includes("num_connections=1")));
});

test("a handler that throws is logged and does not stop the socket", async () => {
  const slack = new FakeSlack();
  const api = new SlackApi({ botToken: "b", appToken: "a", transport: slack.transport });
  const sockets: FakeSocket[] = [];
  const logs: string[] = [];
  const socket = new SocketModeClient({ api, log: (line) => logs.push(line), connect: () => (sockets.push(new FakeSocket()), sockets.at(-1)!), handlers: { onEventsApi: () => { throw new Error("boom"); } } });
  await socket.start();
  sockets[0]!.push({ type: "events_api", envelope_id: "e", payload: {} });
  await settle();
  assert.ok(logs.some((line) => line.includes("handler failed (boom)")));
  assert.equal(socket.running, true);
});

test("a disconnect envelope or a dropped socket reconnects; stop does not", async () => {
  const { socket, sockets, slack } = client();
  await socket.start();
  sockets[0]!.push({ type: "disconnect", reason: "refresh_requested" });
  await settle();
  assert.equal(sockets.length, 2, "reconnected once");
  assert.equal(slack.of("apps.connections.open").length, 2);
  sockets[1]!.close();
  await settle();
  assert.equal(sockets.length, 3);
  socket.stop();
  await settle();
  assert.equal(sockets.length, 3, "no reconnect after stop");
  assert.equal(sockets[2]!.closed, true);
});

test("a failed apps.connections.open retries with backoff", async () => {
  const slack = new FakeSlack();
  let fails = 2;
  slack.handlers["apps.connections.open"] = () => (fails-- > 0 ? { ok: false, error: "invalid_auth" } : { url: "wss://x" });
  const api = new SlackApi({ botToken: "b", appToken: "a", transport: slack.transport });
  const waits: number[] = [];
  const sockets: FakeSocket[] = [];
  const socket = new SocketModeClient({ api, log: () => undefined, backoffMs: [5, 10], sleep: async (ms) => void waits.push(ms), connect: () => (sockets.push(new FakeSocket()), sockets.at(-1)!), handlers: {} });
  await socket.start();
  assert.deepEqual(waits, [5, 10]);
  assert.equal(sockets.length, 1);
});
