import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import { builtinModules } from "node:module";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

import { scopeString as runtimeScopeString } from "../src/memory.js";
import * as portable from "../src/bots/portable.js";

// Z2 S2: what the engine imports from `@marshal/sdk/bots` beyond the Z1 core, and the packed entry itself.
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");

const SLICE_RULES = ["BOT_FENCE_REFUSAL", "BOT_LINK_REFUSAL", "BOT_OPENING_TIMEOUT_MS", "BOT_ROLE_REFUSAL", "BOT_SLICE_REFUSAL", "BOT_WRITE_REFUSAL", "BOT_WRITE_REFUSED", "PATTERN_CHANGED", "PROMOTION_UNLINKED", "WRITABLE_TIERS", "DEFAULT_WRITE_TIER", "botSliceScope", "botTierScope", "botPageScope", "workspaceScope", "isBotScope", "ownerOnlyAccess", "normalizeNodeId", "promotionToken", "renderPlaybook", "rowVisibility", "sliceScopes", "sliceTierOf", "inBotSlice", "storedLinks", "isServerSetLink", "scopeString"];
const PLAYBOOK = ["PLAYBOOK_CONTRACT", "playbookKey", "MAX_RULE_CHARS", "PLAYBOOK_SHOWN_MAX_BYTES", "buildPlaybook", "checkPlaybook", "parsePlaybook", "serializePlaybook", "shownBytes", "sourceHashOf", "stableRuleId", "nextRuleId", "credentialFormat"];
const KIT_COMPILE = ["PlanSchema", "checkPlan", "pageOf", "unionLinks", "runIdsIn", "consumption", "schemaProblems", "MAX_OPS", "MAX_LINKS", "MAX_FACT_CHARS", "classify", "skipReason", "hashOfRows"];
const SENDER = ["SenderAccess", "refusalText"];

test("@marshal/sdk/bots exports the slice rules, the playbook, the kit's compile step and the sender allow-list", () => {
  for (const name of [...SLICE_RULES, ...PLAYBOOK, ...KIT_COMPILE, ...SENDER]) assert.ok(name in portable, `${name} is exported`);
  assert.ok(!("botMemoryStore" in portable) && !("botMemoryStores" in portable), "the Brain route stays out");
  assert.ok(!("consolidatorStore" in portable) && !("writePage" in portable), "the kit's Brain calls stay out");
});

test("the portable scope helpers give the strings the runtime's scopeString does", () => {
  assert.equal(portable.scopeString, runtimeScopeString, "memory.ts re-exports the one definition");
  const scopes = portable.sliceScopes("zyg", "databot");
  assert.deepEqual(scopes, {
    slice: "workspace:zyg/bot=databot",
    tiers: { episode: "workspace:zyg/bot=databot/tier=episode", pattern: "workspace:zyg/bot=databot/tier=pattern", page: "workspace:zyg/bot=databot/page" },
  });
  assert.equal(runtimeScopeString(portable.botSliceScope("zyg", "databot")), scopes.slice);
  assert.equal(portable.sliceTierOf(scopes, `${scopes.tiers.pattern}`), "pattern");
  assert.equal(portable.sliceTierOf(scopes, scopes.slice), undefined, "the bare slice belongs to no tier");
  assert.equal(portable.inBotSlice(scopes, "workspace:zyg/bot=databot/tier=episode"), true);
  assert.equal(portable.inBotSlice(scopes, "workspace:zyg/bot=databotx"), false);
});

test("the fence: a bot sees team rows, its own owner-private slice rows, and counts the foreign ones", () => {
  const scopes = portable.sliceScopes("zyg", "databot");
  const owner = "omer@zyg.com";
  const see = (record: { scope: string; access?: string[] }, allowPage = false) => portable.rowVisibility(record, scopes, owner, allowPage);
  assert.equal(see({ scope: "workspace:zyg", access: ["staff"] }), "visible");
  assert.equal(see({ scope: "workspace:zyg" }), "visible", "no access field is a team row");
  assert.equal(see({ scope: "workspace:zyg", access: ["user:omer@zyg.com"] }), "hidden", "the owner's private rows are not for colleagues");
  assert.equal(see({ scope: scopes.tiers.episode, access: ["user:Omer@zyg.com"] }), "visible");
  assert.equal(see({ scope: scopes.tiers.episode, access: ["staff"] }), "foreign");
  assert.equal(see({ scope: scopes.tiers.episode, access: ["user:omer@zyg.com", "staff"] }), "foreign");
  assert.equal(see({ scope: scopes.tiers.page, access: ["user:omer@zyg.com"] }), "hidden");
  assert.equal(see({ scope: scopes.tiers.page, access: ["user:omer@zyg.com"] }, true), "visible");
  assert.equal(see({ scope: "workspace:zyg/bot=other/tier=episode", access: ["user:omer@zyg.com"] }), "hidden", "another bot's slice");
  assert.deepEqual(portable.WRITABLE_TIERS.chat, []);
  assert.deepEqual(portable.WRITABLE_TIERS.work, ["episode"]);
  assert.equal(portable.DEFAULT_WRITE_TIER.consolidator, "pattern");
});

test("stored links drop the Brain's own edges and normalize node ids", () => {
  const stored = portable.storedLinks([{ nodeId: "cloud:[brain]airflow_dag:orders" }, { nodeId: "t1", rel: "written_by_bot" }, { path: "data/airflow/dags/orders.py" }, { nodeId: "cloud:" }]);
  assert.deepEqual(stored, [{ nodeId: "airflow_dag:orders" }, { path: "data/airflow/dags/orders.py" }]);
  assert.equal(portable.storedLinks(undefined), undefined);
  assert.equal(portable.normalizeNodeId(" cloud:[x]cloud:n1 "), "n1");
});

test("the opening block renders the playbook with rule ids", () => {
  const page = { contract: "bot-playbook/v1", compiledAt: "2026-12-01T00:00:00Z", sourceHash: "h", rules: [{ id: "p1", text: "Check quota first.", cites: [], recurred: 2 }] } as never;
  assert.equal(portable.renderPlaybook(page), "Your playbook (rules your past runs distilled; to correct one, save an episode that cites its id):\n- [p1] Check quota first.");
});

test("the kit's compile step runs on rows with no runtime: rows are classified by tier, and an unchanged slice is skipped", () => {
  const scopes = portable.sliceScopes("zyg", "databot");
  const row = (id: string, scope: string, content = "text") => ({ id, scope, content, createdAt: "2026-12-01T00:00:00Z", updatedAt: "2026-12-01T01:00:00Z", links: [{ nodeId: "n1" }] });
  const listed = portable.classify([row("e1", scopes.tiers.episode), row("p1", scopes.tiers.pattern), row("l1", scopes.slice), row("pg", scopes.tiers.page), row("x", "workspace:zyg/bot=other")], "zyg", "databot");
  assert.deepEqual(listed.map((item) => [item.id, item.tier]), [["e1", "episode"], ["p1", "pattern"], ["l1", "legacy"]]);
  const long = portable.classify([row("e2", scopes.tiers.episode, "x".repeat(900))], "zyg", "databot")[0]!;
  assert.equal(long.content.length, 600);
  assert.equal(long.full?.length, 900);
  const read = [{ id: "e1", updatedAt: "u" }];
  const hash = portable.hashOfRows(read);
  const now = Date.parse("2026-12-02T00:00:00Z");
  assert.equal(portable.skipReason({ read, page: { state: "ok", page: { contract: "bot-playbook/v1", compiledAt: "2026-12-01T00:00:00Z", sourceHash: hash, rules: [] } as never }, deferred: 0, now }), "nothing changed since the playbook was compiled, and it is under 7 days old");
  assert.match(portable.skipReason({ read: [], page: { state: "none" }, deferred: 0, now }) ?? "", /holds nothing/);
  assert.equal(portable.skipReason({ read, page: { state: "none" }, deferred: 0, now }), undefined);
  const plan = portable.PlanSchema.safeParse({ ops: [], page: { rules: [] } });
  assert.equal(typeof plan.success, "boolean");
});

test("the sender allow-list answers the owner and listed members only, on a verified email", async () => {
  const users: Record<string, Record<string, unknown>> = {
    U1: { team_id: "T1", profile: { email: "Omer@zyg.com", display_name: "Omer" } },
    U2: { team_id: "T1", profile: { email: "guest@zyg.com" }, is_restricted: true },
    U3: { team_id: "T1", real_name: "Dana", profile: { email: "dana@zyg.com" } },
    U4: { team_id: "T1", profile: { email: "eli@zyg.com" } },
  };
  const access = new portable.SenderAccess({ api: { call: async (_method: string, args: { user: string }) => ({ user: users[args.user] }) } as never, teamId: "T1", owner: () => "omer@zyg.com", allow: () => ["dana@zyg.com"] });
  assert.deepEqual(await access.check("U1"), { ok: true, email: "omer@zyg.com", isOwner: true, name: "Omer" });
  assert.deepEqual(await access.check("U3"), { ok: true, email: "dana@zyg.com", isOwner: false, name: "Dana" });
  assert.deepEqual(await access.check("U4"), { ok: false, reason: "not-allowed", email: "eli@zyg.com" });
  assert.deepEqual(await access.check("U2"), { ok: false, reason: "not-a-member", email: "guest@zyg.com" });
  assert.equal(portable.refusalText("Databot"), "Databot answers its owner and an allow-list for now.");
});

test("the packed @marshal/sdk/bots exports those names and imports nothing from @marshal/runtime", { timeout: 400_000 }, async () => {
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), "bots-pack-"));
  try {
    const tarball = execFileSync(process.execPath, [path.join(root, "scripts", "pack-agent-port.mjs"), "--out", scratch], { cwd: root, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], timeout: 380_000 }).trim().split("\n").pop()!;
    const unpacked = path.join(scratch, "unpacked");
    fs.mkdirSync(unpacked);
    execFileSync("tar", ["-xzf", tarball, "-C", unpacked]);
    const packageRoot = path.join(unpacked, "package");
    const manifest = JSON.parse(fs.readFileSync(path.join(packageRoot, "package.json"), "utf8"));
    assert.ok(manifest.exports["./bots"], "the bots entry is packed");
    const dist = path.join(packageRoot, "dist");
    const entry = fs.readFileSync(path.join(dist, "bots.js"), "utf8");
    const specifiers = [...entry.matchAll(/^(?:import|export)\b[^\n]*?\bfrom\s*["']([^"']+)["']|^import\s*["']([^"']+)["']|\bimport\(\s*["']([^"']+)["']\s*\)/gm)].map((match) => match[1] ?? match[2] ?? match[3]!);
    assert.ok(specifiers.length > 0, "the scan sees the entry's imports");
    assert.deepEqual(specifiers.filter((specifier) => specifier.startsWith("@marshal/")), [], "no @marshal package at all, runtime included");
    assert.deepEqual(specifiers.filter((specifier) => !(specifier.startsWith("node:") || builtinModules.includes(specifier) || specifier === "zod" || specifier.startsWith("zod/"))), []);
    assert.doesNotMatch(entry, /@marshal\/runtime/);
    // The packed file loads where a host would load it (zod from the host's own node_modules) and carries the names.
    fs.symlinkSync(path.join(root, "node_modules"), path.join(packageRoot, "node_modules"), "dir");
    const packed: Record<string, unknown> = await import(pathToFileURL(path.join(dist, "bots.js")).href);
    for (const name of [...SLICE_RULES, ...PLAYBOOK, ...KIT_COMPILE, ...SENDER]) assert.ok(name in packed, `${name} is in the packed entry`);
    assert.ok(!("botMemoryStore" in packed));
    assert.equal((packed.sliceScopes as typeof portable.sliceScopes)("zyg", "databot").slice, "workspace:zyg/bot=databot");
  } finally {
    fs.rmSync(scratch, { recursive: true, force: true });
  }
});
