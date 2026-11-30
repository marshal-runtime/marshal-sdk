import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

import { FileRunStateStore } from "../src/bots/core/run-state.js";
import { RUN_STATE_MAX_KEYS, RUN_STATE_MAX_VALUE_BYTES } from "../src/bots/types.js";

const tmp = () => fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "marshal-sdk-runstate-")));

const leftovers = (root: string): string[] => {
  const found: string[] = [];
  const walk = (directory: string) => {
    for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
      if (entry.isDirectory()) walk(path.join(directory, entry.name));
      else if (!entry.name.endsWith(".json")) found.push(entry.name);
    }
  };
  walk(root);
  return found;
};

test("put and get round-trip any JSON, and a missing key reads undefined", async () => {
  const store = new FileRunStateStore(tmp());
  assert.equal(await store.get("databot", "cursor"), undefined);
  await store.put("databot", "cursor", { at: "2026-12-01", n: [1, 2, 3] });
  assert.deepEqual(await store.get("databot", "cursor"), { at: "2026-12-01", n: [1, 2, 3] });
  await store.put("databot", "cursor", null);
  assert.equal(await store.get("databot", "cursor"), null);
});

test("state is per bot and lives under <root>/bots/<bot>/state", async () => {
  const root = tmp();
  const store = new FileRunStateStore(root);
  await store.put("databot", "a/b", 1);
  await store.put("other", "a/b", 2);
  assert.equal(await store.get("databot", "a/b"), 1);
  assert.equal(await store.get("other", "a/b"), 2);
  assert.ok(fs.existsSync(path.join(root, "bots", "databot", "state", "a", "b.json")));
});

test("a put leaves no temporary file, and parallel puts to different keys all land", async () => {
  const root = tmp();
  const store = new FileRunStateStore(root);
  await Promise.all(Array.from({ length: 20 }, (_, index) => store.put("databot", `watcher/k${index}`, { index })));
  await Promise.all(Array.from({ length: 20 }, (_, index) => store.put("databot", `watcher/k${index}`, { index, again: true })));
  assert.deepEqual(leftovers(root), []);
  assert.equal((await store.list("databot")).length, 20);
  assert.deepEqual(await store.get("databot", "watcher/k7"), { index: 7, again: true });
});

test("keys: grammar, depth and traversal are refused", async () => {
  const store = new FileRunStateStore(tmp());
  for (const key of ["", "Upper", "-lead", "a b", "../x", "a/../b", "a//b", "a/", "a/./b", "x/../../../host/automations/automations", "x".repeat(129)]) {
    await assert.rejects(() => store.put("databot", key, 1), (error) => (error as { code?: string }).code === "invalid-request", `put ${key}`);
    await assert.rejects(() => store.get("databot", key), (error) => (error as { code?: string }).code === "invalid-request", `get ${key}`);
  }
  await assert.rejects(() => store.put("../databot", "k", 1), (error) => (error as { code?: string }).code === "invalid-request");
  await store.put("databot", "x".repeat(128), 1);
});

test("values: a non-JSON value and one over the size limit are refused", async () => {
  const store = new FileRunStateStore(tmp());
  await assert.rejects(() => store.put("databot", "k", undefined), (error) => (error as { code?: string }).code === "invalid-request");
  await assert.rejects(() => store.put("databot", "k", "x".repeat(RUN_STATE_MAX_VALUE_BYTES)), /larger than/);
  await store.put("databot", "k", "x".repeat(RUN_STATE_MAX_VALUE_BYTES - 2));
  assert.equal(await store.get("databot", "k"), "x".repeat(RUN_STATE_MAX_VALUE_BYTES - 2));
});

test("a bot holds at most RUN_STATE_MAX_KEYS keys; overwriting an existing key and other bots are still fine", async () => {
  const root = tmp();
  const store = new FileRunStateStore(root);
  const directory = path.join(root, "bots", "databot", "state");
  fs.mkdirSync(directory, { recursive: true });
  for (let index = 0; index < RUN_STATE_MAX_KEYS; index += 1) fs.writeFileSync(path.join(directory, `k${index}.json`), "1");
  await assert.rejects(() => store.put("databot", "one-more", 1), /already holds/);
  await store.put("databot", "k0", 2);
  assert.equal(await store.get("databot", "k0"), 2);
  await store.put("other", "one-more", 1);
});

test("list: sorted, with a prefix, nested keys without .json, nothing for an unknown bot", async () => {
  const store = new FileRunStateStore(tmp());
  await store.put("databot", "watcher/b", 1);
  await store.put("databot", "watcher/a", 1);
  await store.put("databot", "investigator/x", 1);
  await store.put("databot", "top", 1);
  assert.deepEqual(await store.list("databot"), ["investigator/x", "top", "watcher/a", "watcher/b"]);
  assert.deepEqual(await store.list("databot", "watcher/"), ["watcher/a", "watcher/b"]);
  assert.deepEqual(await store.list("databot", "nope"), []);
  assert.deepEqual(await store.list("ghost"), []);
});

test("delete removes a key and is quiet about a missing one", async () => {
  const store = new FileRunStateStore(tmp());
  await store.put("databot", "k", 1);
  await store.delete("databot", "k");
  await store.delete("databot", "k");
  assert.equal(await store.get("databot", "k"), undefined);
  assert.deepEqual(await store.list("databot"), []);
});
