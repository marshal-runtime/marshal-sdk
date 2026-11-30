import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

import { FileLedgerStore, ledgerMonth } from "../src/bots/core/ledger.js";
import type { LedgerRow } from "../src/bots/types.js";

const tmp = () => fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "marshal-sdk-ledger-")));
const base = { v: 1 as const, host: "h" };

const cost = (id: string, at: string, costUsd: number, bot = "databot"): LedgerRow => ({
  ...base,
  kind: "cost",
  id,
  at,
  sessionId: id,
  rootSessionId: id,
  model: "m",
  costUsd,
  inputTokens: 1,
  outputTokens: 1,
  cacheReadTokens: 0,
  cacheWriteTokens: 0,
  costUnknownTurns: 0,
  automationId: `automation-${bot}`,
  labels: { bot },
});

test("ledgerMonth is the UTC month of a time", () => {
  assert.equal(ledgerMonth("2026-11-30T23:59:59.000Z"), "2026-11");
  assert.equal(ledgerMonth("2026-12-01T00:00:00.000Z"), "2026-12");
  assert.equal(ledgerMonth("2026-12-01T01:30:00+02:00"), "2026-11");
});

test("rows are appended to the month file of their time, one JSON line each", async () => {
  const root = tmp();
  const store = new FileLedgerStore(root);
  await store.append([cost("s1", "2026-11-30T23:00:00.000Z", 1), cost("s2", "2026-12-01T00:30:00.000Z", 2)]);
  await store.append([cost("s3", "2026-12-02T00:00:00.000Z", 3)]);
  const nov = fs.readFileSync(path.join(root, "ledger", "2026-11.jsonl"), "utf8").trim().split("\n");
  const dec = fs.readFileSync(path.join(root, "ledger", "2026-12.jsonl"), "utf8").trim().split("\n");
  assert.equal(nov.length, 1);
  assert.equal(dec.length, 2);
  assert.equal((JSON.parse(dec[1]!) as LedgerRow).id, "s3");
});

test("a missing ledger reads as empty", async () => {
  assert.deepEqual(await new FileLedgerStore(path.join(tmp(), "none")).query({}), []);
});

test("the newest row per (kind, id) wins across month files, and rows come oldest first", async () => {
  const store = new FileLedgerStore(tmp());
  await store.append([cost("s1", "2026-11-30T23:00:00.000Z", 1), cost("s2", "2026-11-30T23:10:00.000Z", 5)]);
  await store.append([cost("s1", "2026-12-01T00:10:00.000Z", 2)]);
  const rows = await store.query({});
  assert.deepEqual(
    rows.map((row) => [row.id, (row as { costUsd: number }).costUsd]),
    [
      ["s2", 5],
      ["s1", 2],
    ],
  );
});

test("the filters: kinds, automation, labels (and a row's own bot), since, until, limit", async () => {
  const store = new FileLedgerStore(tmp());
  await store.append([
    cost("a", "2026-12-01T01:00:00.000Z", 1, "databot"),
    cost("b", "2026-12-01T02:00:00.000Z", 1, "other"),
    { ...base, kind: "kpi", id: "databot:k:1", at: "2026-12-01T03:00:00.000Z", bot: "databot", kpi: "k", value: 1, sampleSize: 1, window: "24h", asOf: "2026-12-01T03:00:00.000Z" },
    { ...base, kind: "control", id: "other:1", at: "2026-12-01T04:00:00.000Z", bot: "other", action: "pause", by: "me" },
  ]);
  assert.deepEqual((await store.query({ kinds: ["kpi"] })).map((row) => row.id), ["databot:k:1"]);
  assert.deepEqual((await store.query({ automationId: "automation-other" })).map((row) => row.id), ["b"]);
  assert.deepEqual((await store.query({ label: { key: "bot", value: "databot" } })).map((row) => row.id), ["a", "databot:k:1"]);
  assert.deepEqual((await store.query({ label: { key: "bot", value: "other" } })).map((row) => row.id), ["b", "other:1"]);
  assert.deepEqual((await store.query({ since: "2026-12-01T02:00:00.000Z" })).map((row) => row.id), ["b", "databot:k:1", "other:1"]);
  assert.deepEqual((await store.query({ until: "2026-12-01T02:00:00.000Z" })).map((row) => row.id), ["a"]);
  assert.deepEqual((await store.query({ limit: 2 })).map((row) => row.id), ["databot:k:1", "other:1"]);
});

test("filtering comes before the newest-per-key pick, so a boundary can be read from both sides", async () => {
  const store = new FileLedgerStore(tmp());
  await store.append([cost("s1", "2026-11-30T23:00:00.000Z", 1), cost("s1", "2026-12-01T00:10:00.000Z", 4)]);
  const before = await store.query({ until: "2026-12-01T00:00:00.000Z" });
  const after = await store.query({ since: "2026-12-01T00:00:00.000Z" });
  assert.equal((before[0] as { costUsd: number }).costUsd, 1);
  assert.equal((after[0] as { costUsd: number }).costUsd, 4);
});

test("a torn or malformed line is skipped", async () => {
  const root = tmp();
  const store = new FileLedgerStore(root);
  await store.append([cost("s1", "2026-12-01T01:00:00.000Z", 1)]);
  fs.appendFileSync(path.join(root, "ledger", "2026-12.jsonl"), '{"kind":"cost","id":"torn"\nnot json\n{"kind":1}\n\n');
  await store.append([cost("s2", "2026-12-01T02:00:00.000Z", 2)]);
  assert.deepEqual((await store.query({})).map((row) => row.id), ["s1", "s2"]);
});

test("a torn last line (no newline) does not swallow the next row", async () => {
  const root = tmp();
  const store = new FileLedgerStore(root);
  await store.append([cost("s1", "2026-12-01T01:00:00.000Z", 1)]);
  fs.appendFileSync(path.join(root, "ledger", "2026-12.jsonl"), '{"kind":"cost","id":"torn"');
  await store.append([cost("s2", "2026-12-01T02:00:00.000Z", 2)]);
  assert.deepEqual((await store.query({})).map((row) => row.id), ["s1", "s2"]);
});

test("every: all matching rows, not only the newest per id, oldest first", async () => {
  const store = new FileLedgerStore(tmp());
  await store.append([cost("s1", "2026-11-30T23:50:00.000Z", 5), cost("s2", "2026-12-01T00:05:00.000Z", 1)]);
  await store.append([cost("s1", "2026-12-01T00:20:00.000Z", 6)]);
  const rows = await store.query({ every: true, since: "2026-11-01T00:00:00.000Z" });
  assert.deepEqual(
    rows.map((row) => [row.id, (row as { costUsd: number }).costUsd]),
    [
      ["s1", 5],
      ["s2", 1],
      ["s1", 6],
    ],
  );
  assert.deepEqual((await store.query({ every: true, limit: 1 })).map((row) => row.id), ["s1"]);
});

test("since and until compare times, not text; an unreadable time is an invalid request", async () => {
  const store = new FileLedgerStore(tmp());
  await store.append([cost("a", "2026-12-01T02:00:00.000Z", 1)]);
  assert.deepEqual((await store.query({ since: "2026-12-01T02:00:00Z" })).map((row) => row.id), ["a"], "a row exactly at since is kept");
  assert.deepEqual((await store.query({ until: "2026-12-01T04:00:00+02:00" })).map((row) => row.id), [], "02:00Z is not before 02:00Z");
  await assert.rejects(() => store.query({ since: "yesterday" }), (error: unknown) => (error as { code?: string }).code === "invalid-request");
});
