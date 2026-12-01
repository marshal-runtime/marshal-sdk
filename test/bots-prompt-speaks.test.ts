import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { botPromptLayer } from "../src/bots/host/prompt-layer.js";

const text = (speaks?: boolean, role?: "work" | "chat" | "consolidator") =>
  botPromptLayer({ displayName: "Databot", owner: "owner@example.com", monthToDateUsd: 0, ...(role ? { role } : {}), ...(speaks ? { speaks } : {}) }).sections!.map((section) => section.text).join("\n");

test("bot prompt: a Slack bot's work line names the Slack tools instead of 'no messages' (v3 §2.5)", () => {
  const slack = text(true);
  assert.match(slack, /You speak only through marshal\.bots\.slack\.reply or channel\.post; never open a PR or write to production\./);
  assert.doesNotMatch(slack, /no messages/);
  assert.match(text(), /You never act outward: no messages, PRs or production writes\./);
  assert.doesNotMatch(text(), /You speak only through/);
  assert.match(text(true, "work"), /You speak only through/);
});

test("bot prompt: a Slack bot's consolidator session has no Slack tool, so it keeps 'no messages'", () => {
  const consolidator = text(true, "consolidator");
  assert.match(consolidator, /You never act outward: no messages, PRs or production writes\./);
  assert.doesNotMatch(consolidator, /You speak only through/);
});

test("databot: the watcher posts the opened line and the investigator the closed line (v3 §3.5, E25)", () => {
  const prompt = (name: string) => fs.readFileSync(path.resolve("extensions/databot/prompts", `${name}.md`), "utf8");
  assert.match(prompt("watcher"), /marshal\.bots\.channel\.post \{text: "Opened incident/);
  assert.match(prompt("investigator"), /marshal\.bots\.channel\.post \{text: "Closed incident/);
  assert.doesNotMatch(prompt("investigator"), /no messages,/);
  for (const name of ["watcher", "investigator"]) assert.match(prompt(name), /If your rules say you speak in Slack/, `${name} posts only as a Slack bot`);
  assert.match(prompt("watcher"), /other than `marshal\.bots\.channel\.post` fails/, "a failed post doesn't stop the watcher");
});

test("bot prompt: a chat session keeps its reply-only line whether or not the bot speaks in Slack", () => {
  for (const speaks of [true, false]) {
    const chat = text(speaks, "chat");
    assert.match(chat, /You never act outward beyond your reply/);
    assert.doesNotMatch(chat, /You speak only through/);
  }
});
