import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

import { botsCommand } from "../src/bots/host/cli.js";
import { parseBotsConfig, readBotsConfig } from "../src/bots/host/config.js";
import { HostRefused, memoryCommand, writePlaybookSwitch, type MemoryCliPorts } from "../src/bots/host/memory-cli.js";
import { LinkError } from "../src/link/client.js";

/** A package folder that declares one bot, `databot`: only what `readExtensionBots` needs. */
function fixture() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bots-memory-cli-"));
  const pkg = path.join(dir, "pkg");
  fs.mkdirSync(path.join(pkg, "agents"), { recursive: true });
  fs.mkdirSync(path.join(pkg, "prompts"), { recursive: true });
  fs.writeFileSync(path.join(pkg, "prompts", "a.md"), "x");
  fs.writeFileSync(
    path.join(pkg, "runtime-extension.json"),
    JSON.stringify({
      schemaVersion: 1,
      identity: "@fx/databot",
      version: "1.0.0",
      displayName: "Fx",
      agentGuidance: { purpose: "p", when: "w", recipe: "r", boundaries: "b" },
      entrypoint: "runtime.cjs",
      moduleFormat: "commonjs-bundle-v1",
      contributes: {
        capabilities: [],
        agents: [{ id: "a1", title: "A1", description: "d", profile: { prompt: "prompts/a.md", promptMode: "append", mcpServers: [], nativeTools: [], limits: { timeoutMinutes: 5 } } }],
        bots: [{ id: "databot", title: "Databot", description: "d", owner: "omer@zyg.com", agents: ["a1"], routines: [] }],
      },
    }),
  );
  fs.writeFileSync(path.join(pkg, "runtime.cjs"), "module.exports = {};\n");
  const tokenFile = path.join(dir, "link-token");
  fs.writeFileSync(tokenFile, "0123456789abcdef0123");
  const file = path.join(dir, "bots.json");
  const base = {
    packages: [pkg],
    workspace: { name: "zyg", root: path.join(dir, "ws") },
    stateRoot: path.join(dir, "state"),
    outRoot: path.join(dir, "out"),
    claude: { tokenFile: path.join(dir, "claude-token"), configDir: path.join(dir, "claude-home") },
    link: { tokenFile, port: 7420 },
  };
  fs.writeFileSync(file, JSON.stringify(base, null, 2));
  return { dir, file, base };
}

function ports(answers: Record<string, Record<string, unknown> | Error>) {
  const calls: { capability: string; input: Record<string, unknown> }[] = [];
  const port: MemoryCliPorts = {
    invoke: async (_config, capability, input) => {
      calls.push({ capability, input });
      const answer = answers[capability];
      if (!answer) throw new LinkError(0, "unreachable", "Can't reach the host: ECONNREFUSED.");
      if (answer instanceof Error) throw answer;
      return answer;
    },
    now: () => 0,
  };
  return { port, calls };
}

const run = async (args: string[], file: string, port: MemoryCliPorts) => {
  let text = "";
  const code = await memoryCommand(args, file, { write: (chunk) => void (text += chunk) }, port);
  return { code, text };
};

test("the config validates memory.<bot>.playbook: a boolean per bot, nothing else", () => {
  const { base } = fixture();
  assert.deepEqual(parseBotsConfig({ ...base, memory: { databot: { playbook: false } } }).memory, { databot: { playbook: false } });
  assert.throws(() => parseBotsConfig({ ...base, memory: { databot: { playbook: "off" } } }), /memory\.databot\.playbook/);
  assert.throws(() => parseBotsConfig({ ...base, memory: { databot: {} } }), /memory\.databot\.playbook/);
  assert.throws(() => parseBotsConfig({ ...base, memory: { databot: { playbook: true, slice: false } } }), /memory\.databot|Unrecognized/i);
  assert.equal(parseBotsConfig(base).memory, undefined);
});

test("page prints the rules with their ids and cites, when the page was compiled and its age", async () => {
  const { file } = fixture();
  const { port, calls } = ports({
    "marshal.bots.memory.page": { playbook: true, state: "ok", id: "m9", compiledAt: "2026-12-09T03:00:00.000Z", ageDays: 1.5, rules: [{ id: "r1", text: "Check the loader first", cites: ["p1", "p2"], recurred: 2 }] },
  });
  const { code, text } = await run(["databot", "page"], file, port);
  assert.equal(code, 0);
  assert.deepEqual(calls, [{ capability: "marshal.bots.memory.page", input: { bot: "databot" } }]);
  assert.match(text, /Page m9, compiled 2026-12-09T03:00:00.000Z \(1.5 days ago\), 1 rules:/);
  assert.match(text, /- \[r1\] Check the loader first \(cites p1, p2\)/);
});

test("page says why there is no usable page, for each reason, and when the playbook is off", async () => {
  const { file } = fixture();
  const none = await run(["databot", "page"], file, ports({ "marshal.bots.memory.page": { playbook: true, state: "none" } }).port);
  assert.match(none.text, /No playbook page yet/);
  for (const problem of ["the page scope holds 2 rows", "the page row is readable by more than its owner", "the page row is not a bot-playbook/v1 page: not JSON"]) {
    const bad = await run(["databot", "page"], file, ports({ "marshal.bots.memory.page": { playbook: true, state: "bad", problem } }).port);
    assert.match(bad.text, new RegExp(`The page cannot be used: ${problem.replace(/[.*+?^${}()|[\]\\/]/g, "\\$&")}`));
  }
  const off = await run(["databot", "page"], file, ports({ "marshal.bots.memory.page": { playbook: false, state: "none" } }).port);
  assert.match(off.text, /The playbook is off for this bot/);
});

test("restore prints the restored id and version; a refusal from the host is an error, not a result", async () => {
  const { file } = fixture();
  const ok = ports({ "marshal.bots.memory.restore": { id: "m4", version: 3 } });
  const { code, text } = await run(["databot", "restore", "m4"], file, ok.port);
  assert.equal(code, 0);
  assert.equal(text, "Restored m4 (version 3).\n");
  assert.deepEqual(ok.calls, [{ capability: "marshal.bots.memory.restore", input: { bot: "databot", id: "m4" } }]);
  const refused = ports({ "marshal.bots.memory.restore": new HostRefused("A bot changes only its own slice.") });
  await assert.rejects(() => run(["databot", "restore", "m4"], file, refused.port), /changes only its own slice/);
  await assert.rejects(() => run(["databot", "restore"], file, ok.port), /exactly one memory id/);
});

test("playbook off writes memory.<bot>.playbook into bots.json atomically, keeps the other keys, and asks the running host to apply it", async () => {
  const { file, base, dir } = fixture();
  const { port, calls } = ports({ "marshal.bots.memory.playbook": { bot: "databot", playbook: false } });
  const { code, text } = await run(["databot", "playbook", "off"], file, port);
  assert.equal(code, 0);
  assert.deepEqual(JSON.parse(fs.readFileSync(file, "utf8")), { ...base, memory: { databot: { playbook: false } } });
  assert.deepEqual(calls, [{ capability: "marshal.bots.memory.playbook", input: { bot: "databot", enabled: false } }]);
  assert.match(text, /memory\.databot\.playbook = false/);
  assert.match(text, /running host applied it/);
  assert.deepEqual(fs.readdirSync(dir).filter((name) => name.endsWith(".tmp")), [], "no temp file is left");
  assert.equal(readBotsConfig(file).memory?.databot?.playbook, false);

  await run(["databot", "playbook", "on"], file, port);
  assert.equal(readBotsConfig(file).memory?.databot?.playbook, true);
});

test("with no running host, playbook on or off still edits bots.json and says it applies at the next start; a host that answers and refuses is an error", async () => {
  const { file } = fixture();
  const down = ports({});
  const { text } = await run(["databot", "playbook", "off"], file, down.port);
  assert.match(text, /applies at the next start/);
  assert.equal(readBotsConfig(file).memory?.databot?.playbook, false);

  const refusing = ports({ "marshal.bots.memory.playbook": new HostRefused("memory.playbook is off") });
  await assert.rejects(() => run(["databot", "playbook", "on"], file, refusing.port), /bots\.json was written, but the running host refused/);
  assert.equal(readBotsConfig(file).memory?.databot?.playbook, true, "the file holds the owner's choice");
});

test("a host that answers too late is not reported as no host: the file is written and the owner is told to check", async () => {
  const { file } = fixture();
  const slow = ports({ "marshal.bots.memory.playbook": new LinkError(0, "timeout", "The host did not answer within 60000 ms.") });
  const { code, text } = await run(["databot", "playbook", "off"], file, slow.port);
  assert.equal(code, 0);
  assert.match(text, /did not answer in time/);
  assert.doesNotMatch(text, /next start/);
  assert.equal(readBotsConfig(file).memory?.databot?.playbook, false);
});

test("a symlinked bots.json is edited where it lives and stays a link", async () => {
  const { file, dir } = fixture();
  const link = path.join(dir, "linked.json");
  fs.symlinkSync(file, link);
  writePlaybookSwitch(link, "databot", false);
  assert.ok(fs.lstatSync(link).isSymbolicLink());
  assert.equal(readBotsConfig(file).memory?.databot?.playbook, false);
});

test("bots check refuses a memory key for a bot the packages do not declare, as serve does", async () => {
  const { file, base } = fixture();
  fs.writeFileSync(file, JSON.stringify({ ...base, memory: { ghost: { playbook: false } } }));
  const errors: string[] = [];
  const stderr = process.stderr.write.bind(process.stderr);
  const stdout = process.stdout.write.bind(process.stdout);
  process.stderr.write = ((chunk: string) => (errors.push(String(chunk)), true)) as typeof process.stderr.write;
  process.stdout.write = (() => true) as typeof process.stdout.write;
  try {
    const code = await botsCommand(["check", "--config", file]);
    assert.notEqual(code, 0);
  } finally {
    process.stderr.write = stderr;
    process.stdout.write = stdout;
  }
  assert.ok(errors.join("").includes('memory.ghost: no bot "ghost"'), errors.join(""));
});

test("a bad edit never replaces a good bots.json, and an unknown bot or word is refused before anything is written", async () => {
  const { file, base } = fixture();
  fs.writeFileSync(file, JSON.stringify({ ...base, memory: "oops" }));
  assert.throws(() => writePlaybookSwitch(file, "databot", false), /memory/);
  assert.equal(JSON.parse(fs.readFileSync(file, "utf8")).memory, "oops", "the file is untouched");

  const good = fixture();
  const { port } = ports({});
  await assert.rejects(() => run(["nobot", "playbook", "off"], good.file, port), /No bot "nobot"/);
  await assert.rejects(() => run(["databot", "playbook", "maybe"], good.file, port), /on or off/);
  assert.equal(readBotsConfig(good.file).memory, undefined);
});

test("`bots memory` without arguments prints its usage and exits 2; --help exits 0", async () => {
  const written: string[] = [];
  const original = process.stdout.write.bind(process.stdout);
  (process.stdout as { write: unknown }).write = (chunk: string) => (written.push(String(chunk)), true);
  try {
    assert.equal(await botsCommand(["memory"]), 2);
    assert.equal(await botsCommand(["memory", "--help"]), 0);
  } finally {
    process.stdout.write = original;
  }
  assert.match(written.join(""), /page\s+Show the bot's playbook page/);
});
