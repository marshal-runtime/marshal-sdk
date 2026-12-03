import assert from "node:assert/strict";
import fs from "node:fs";
import { test } from "node:test";

import {
  MAX_AGE_MS,
  MAX_ID_CHANGES,
  MAX_RULE_CHARS,
  PLAYBOOK_CONTRACT,
  PLAYBOOK_SHOWN_MAX_BYTES,
  PLAYBOOK_STORED_MAX_CHARS,
  PlaybookChecks,
  buildPlaybook,
  checkPlaybook,
  credentialFormat,
  nextRuleId,
  parsePlaybook,
  playbookKey,
  serializePlaybook,
  shownBytes,
  sourceHashOf,
  stableRuleId,
  type PlaybookPage,
} from "../src/bots/core/playbook/index.js";

const NOW = Date.parse("2026-12-01T12:00:00.000Z");
const LIVE = new Set(["p1", "p2", "p3"]);
const HASH = sourceHashOf([{ id: "p1", updatedAt: "2026-11-20T00:00:00Z" }]);

const page = (more: Partial<PlaybookPage> = {}): PlaybookPage => ({
  contract: PLAYBOOK_CONTRACT,
  compiledAt: new Date(NOW).toISOString(),
  sourceHash: HASH,
  rules: [
    { id: "r1", text: "Check the DAG's last run before opening an incident", cites: ["p1"], recurred: 2 },
    { id: "r2", text: "Quote the run id, never paraphrase it", cites: ["p2"], recurred: 0 },
  ],
  ...more,
});

const ctx = (previous?: PlaybookPage, now = NOW) => ({ livePatternIds: LIVE, ...(previous ? { previous } : {}), now });
const checkNames = (diagnostics: string[]) => diagnostics.map((line) => line.split(":")[0]);

// Sanity

test("the source file names the za commit the constants and helpers were copied from", () => {
  const source = JSON.parse(fs.readFileSync(new URL("../../src/bots/core/playbook/SOURCE.json", import.meta.url), "utf8")) as { copiedFrom: { commit: string } };
  assert.equal(source.copiedFrom.commit, "8a5e7dd3a");
});

test("a page that fits and cites live patterns passes, with or without a previous page", () => {
  assert.deepEqual(checkPlaybook(page(), ctx()), []);
  assert.deepEqual(checkPlaybook(page(), ctx(page())), []);
  assert.deepEqual(checkPlaybook(page({ rules: [] }), ctx()), []);
  assert.equal(playbookKey("zyg", "databot"), "bot-playbook:zyg/databot");
});

test("a page round-trips through its stored form, and parsing keeps only the page's own fields", () => {
  const parsed = parsePlaybook(serializePlaybook(page()));
  assert.ok(parsed.ok);
  assert.deepEqual(parsed.ok && parsed.page, page());
  const extra = parsePlaybook(JSON.stringify({ ...page(), planted: "x", rules: page().rules.map((rule) => ({ ...rule, more: 1 })) }));
  assert.deepEqual(extra.ok && extra.page, page());
});

test("building keeps the id of the rule it replaces once, numbers new rules after the largest, and sums the cited rows' counts", () => {
  const next = buildPlaybook(
    [
      { replaces: "r2", text: " Quote the run id, always ", cites: ["p2", "p2"] },
      { replaces: "r2", text: "Check the DAG's last run before opening an incident", cites: ["p1"] },
      { replaces: "gone", text: "A new rule", cites: ["p1", "p3"] },
    ],
    { sourceHash: HASH, now: NOW, previous: page(), recurrences: new Map([["p1", 2], ["p2", 0], ["p3", 4]]) },
  );
  assert.deepEqual(next.rules.map((rule) => rule.id), ["r2", "r3", "r4"]);
  assert.deepEqual(next.rules.map((rule) => rule.recurred), [0, 2, 6]);
  assert.deepEqual(next.rules[0]!.cites, ["p2"]);
  assert.equal(next.rules[0]!.text, "Quote the run id, always");
  assert.equal(next.contract, PLAYBOOK_CONTRACT);
  assert.equal(next.compiledAt, new Date(NOW).toISOString());
  assert.equal(next.sourceHash, HASH);
  // Without counts every cited row counts once; without a previous page numbering starts at r1.
  const first = buildPlaybook([{ replaces: null, text: "x", cites: ["p1", "p2"] }], { sourceHash: HASH, now: NOW });
  assert.deepEqual([first.rules[0]!.id, first.rules[0]!.recurred], ["r1", 2]);
  assert.equal(nextRuleId(["r1", "r7", "other"]), "r8");
});

test("the source hash changes with a row's id or updatedAt, and not with their order", () => {
  const rows = [{ id: "a", updatedAt: "1" }, { id: "b", updatedAt: "2" }];
  assert.equal(sourceHashOf([...rows].reverse()), sourceHashOf(rows));
  assert.notEqual(sourceHashOf([{ id: "a", updatedAt: "9" }, rows[1]!]), sourceHashOf(rows));
  assert.notEqual(sourceHashOf([...rows, { id: "c" }]), sourceHashOf(rows));
});

test("stableRuleId depends on the normalized text only", () => {
  assert.equal(stableRuleId("Quote the RUN id"), stableRuleId("  quote  the run   id "));
  assert.notEqual(stableRuleId("a"), stableRuleId("b"));
  assert.match(stableRuleId("a"), /^p[0-9a-f]{10}$/);
});

// Error handling

const fails: [string, string, () => PlaybookPage][] = [
  [PlaybookChecks.SIZE, "shown", () => page({ rules: Array.from({ length: 30 }, (_, n) => ({ id: `r${n + 1}`, text: `${"y".repeat(MAX_RULE_CHARS - 4)}${String(n).padStart(4, "0")}`, cites: ["p1"], recurred: 0 })) })],
  [PlaybookChecks.CITATIONS, "cites no pattern", () => page({ rules: [{ id: "r1", text: "a", cites: [], recurred: 0 }] })],
  [PlaybookChecks.CITATIONS, "not live patterns", () => page({ rules: [{ id: "r1", text: "a", cites: ["p1", "someone-elses"], recurred: 0 }] })],
  [PlaybookChecks.DUPLICATE_RULE, "same thing", () => page({ rules: [{ id: "r1", text: "Answer in bullets", cites: ["p1"], recurred: 0 }, { id: "r2", text: "  ANSWER in  bullets ", cites: ["p2"], recurred: 0 }] })],
  [PlaybookChecks.SHAPE, "ids repeat", () => page({ rules: [{ id: "r1", text: "a", cites: ["p1"], recurred: 0 }, { id: "r1", text: "b", cites: ["p2"], recurred: 0 }] })],
  [PlaybookChecks.SHAPE, "characters", () => page({ rules: [{ id: "r1", text: "x".repeat(MAX_RULE_CHARS + 1), cites: ["p1"], recurred: 0 }] })],
  [PlaybookChecks.SHAPE, "empty", () => page({ rules: [{ id: "r1", text: "  ", cites: ["p1"], recurred: 0 }] })],
  [PlaybookChecks.CREDENTIAL, "slack-token", () => page({ rules: [{ id: "r1", text: "Use xoxb-123456789012-abcdefghij to post", cites: ["p1"], recurred: 0 }] })],
];
for (const [check, mention, build] of fails) {
  test(`fails ${check} (${mention})`, () => {
    const diagnostics = checkPlaybook(build(), ctx());
    assert.ok(diagnostics.some((line) => line.startsWith(`${check}:`) && line.includes(mention)), diagnostics.join(" | "));
  });
}

test("a stored page over 7,500 characters fails the size check even when the shown rules fit", () => {
  const many = page({ rules: [{ id: "r1", text: "Short rule", cites: Array.from({ length: 1500 }, (_, n) => `p${n}`), recurred: 0 }] });
  const live = new Set(many.rules[0]!.cites);
  assert.ok(shownBytes(many.rules) < PLAYBOOK_SHOWN_MAX_BYTES);
  assert.ok(serializePlaybook(many).length > PLAYBOOK_STORED_MAX_CHARS);
  assert.ok(checkPlaybook(many, { livePatternIds: live, now: NOW }).some((line) => line.startsWith("size:") && line.includes("stored page")));
});

test("diagnostics never carry a rule's text", () => {
  const secret = "xoxb-123456789012-abcdefghij";
  const diagnostics = checkPlaybook(page({ rules: [{ id: "r1", text: `Use ${secret} always`, cites: ["p1"], recurred: 0 }, { id: "r2", text: `Use ${secret} always`, cites: ["p9"], recurred: 0 }] }), ctx());
  assert.ok(diagnostics.length >= 3);
  assert.ok(!diagnostics.join("\n").includes(secret));
  assert.ok(!diagnostics.join("\n").includes("Use "));
});

test("parsing refuses what is not a bot-playbook/v1 page, and says why", () => {
  const refused = (text: string) => {
    const parsed = parsePlaybook(text);
    assert.equal(parsed.ok, false, text);
    return parsed.ok ? [] : parsed.reasons;
  };
  assert.deepEqual(refused("not json"), ["not JSON"]);
  assert.deepEqual(refused("[]"), ["not an object"]);
  assert.match(refused(JSON.stringify({ contract: "memory-page/v1", compiledAt: "2026-12-01", sourceHash: "h", rules: [] })).join(), /contract/);
  assert.match(refused(JSON.stringify({ ...page(), compiledAt: "yesterday" })).join(), /compiledAt/);
  assert.match(refused(JSON.stringify({ ...page(), sourceHash: "" })).join(), /sourceHash/);
  assert.match(refused(JSON.stringify({ ...page(), rules: "x" })).join(), /rules/);
  assert.match(refused(JSON.stringify({ ...page(), rules: [{ id: "r1", text: "a", cites: "p1", recurred: 0 }] })).join(), /rule 0/);
  assert.match(refused(JSON.stringify({ ...page(), rules: [{ id: "r1", text: "a", cites: ["p1"], recurred: -1 }] })).join(), /rule 0/);
  assert.match(refused(JSON.stringify({ ...page(), rules: [{ id: "", text: "a", cites: ["p1"], recurred: 0 }] })).join(), /rule 0/);
});

// Edge cases

test("a page that changes three rule ids passes and one that changes four fails, while the previous page is under 7 days old", () => {
  const before = page({ rules: ["a", "b", "c", "d"].map((letter, n) => ({ id: `r${n + 1}`, text: `Rule ${letter}`, cites: ["p1"], recurred: 0 })) });
  const change = (count: number) => page({ rules: before.rules.map((rule, n) => (n < count ? { ...rule, id: `r${n + 11}` } : rule)) });
  assert.deepEqual(checkPlaybook(change(1), ctx(before)), []);
  assert.equal(MAX_ID_CHANGES, 3);
  assert.ok(checkNames(checkPlaybook(change(2), ctx(before))).includes(PlaybookChecks.STABLE_IDS), "2 removed + 2 added is 4");
  assert.deepEqual(checkPlaybook(page({ rules: before.rules.slice(0, 3).map((rule, n) => ({ ...rule, id: rule.id })) }), ctx(before)), [], "one removed");
});

test("any number of id changes is allowed once the previous page is over 7 days old, or its date is unreadable", () => {
  const before = page({ compiledAt: new Date(NOW - MAX_AGE_MS - 1).toISOString(), rules: ["a", "b", "c", "d"].map((letter, n) => ({ id: `r${n + 1}`, text: `Rule ${letter}`, cites: ["p1"], recurred: 0 })) });
  const replaced = page({ rules: before.rules.map((rule, n) => ({ ...rule, id: `r${n + 11}` })) });
  assert.deepEqual(checkPlaybook(replaced, ctx(before)), []);
  assert.deepEqual(checkPlaybook(replaced, ctx({ ...before, compiledAt: "nonsense" })), []);
  const exactly = { ...before, compiledAt: new Date(NOW - MAX_AGE_MS).toISOString() };
  assert.ok(checkNames(checkPlaybook(replaced, ctx(exactly))).includes(PlaybookChecks.STABLE_IDS), "exactly 7 days is still young");
});

test("the shown size counts every rule with its id and count, and not the citations", () => {
  const many = page({ rules: [{ id: "r1", text: "Answer in bullets", cites: Array.from({ length: 200 }, (_, n) => `p${n}`), recurred: 0 }] });
  assert.equal(shownBytes(many.rules), Buffer.byteLength("r1 Answer in bullets (0)", "utf8"));
  assert.equal(shownBytes([{ id: "r1", text: "é", cites: [], recurred: 10 }]), Buffer.byteLength("r1 é (10)", "utf8"));
});

test("the credential scan names formats and nothing else", () => {
  assert.equal(credentialFormat("Use ghp_abcdefghijklmnopqrstuvwxyz1234 here"), "github-token");
  assert.equal(credentialFormat("AKIAABCDEFGHIJKLMNOP"), "aws-key");
  assert.equal(credentialFormat("-----BEGIN RSA PRIVATE KEY-----"), "private-key");
  assert.equal(credentialFormat("postgres://user:hunter2@db.example.com/x"), "bearer-url-credentials");
  assert.equal(credentialFormat("Check the DAG's last run; the table is orders_v2"), undefined);
});
