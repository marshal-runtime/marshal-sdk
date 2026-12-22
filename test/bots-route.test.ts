import assert from "node:assert/strict";
import { test } from "node:test";

import { BotRoute } from "../src/bots/core/bot-route.js";
import type { DecisionEntry, PersonRoute } from "../src/decisions.js";

const entry = (extra: Partial<DecisionEntry>): DecisionEntry => ({
  id: "e1",
  kind: "gap",
  text: "t",
  runId: "r",
  host: "h",
  createdAt: "2026-12-01T00:00:00.000Z",
  status: "recorded",
  deliveries: [],
  ...extra,
});

function rig() {
  const delivered: string[] = [];
  const inner: PersonRoute = {
    id: "inner",
    deliver: async (value) => {
      delivered.push(value.id);
      return { delivered: true, ref: "file" };
    },
  };
  const sessions: Record<string, string | undefined> = { mine: "databot", theirs: "other", bare: undefined };
  return { delivered, route: new BotRoute("databot", inner, (sessionId) => sessions[sessionId]) };
}

test("the route is named for its bot", () => {
  assert.equal(rig().route.id, "bot:databot");
});

test("an entry of the bot's own session is delivered", async () => {
  const { route, delivered } = rig();
  assert.deepEqual(await route.deliver(entry({ sessionId: "mine" })), { delivered: true, ref: "file" });
  assert.deepEqual(delivered, ["e1"]);
});

test("an entry addressed to bot:<id> is delivered whatever its session", async () => {
  const { route, delivered } = rig();
  assert.equal((await route.deliver(entry({ to: ["bot:databot"] }))).delivered, true);
  assert.equal((await route.deliver(entry({ sessionId: "theirs", to: ["bot:databot"] }))).delivered, true);
  assert.equal(delivered.length, 2);
});

test("an entry of another bot's or an unlabelled session, or with no session, is not delivered", async () => {
  const { route, delivered } = rig();
  for (const value of [entry({ sessionId: "theirs" }), entry({ sessionId: "bare" }), entry({ sessionId: "unknown" }), entry({}), entry({ to: ["bot:other"] })]) {
    assert.deepEqual(await route.deliver(value), { delivered: false, ref: "other bot" });
  }
  assert.deepEqual(delivered, []);
});

test("start and stop pass through to the inner route", async () => {
  const calls: string[] = [];
  const inner: PersonRoute = { id: "i", deliver: async () => ({ delivered: true }), start: () => void calls.push("start"), stop: () => void calls.push("stop") };
  const route = new BotRoute("databot", inner, () => undefined);
  await route.start(async () => ({ accepted: true }));
  await route.stop();
  assert.deepEqual(calls, ["start", "stop"]);
});
