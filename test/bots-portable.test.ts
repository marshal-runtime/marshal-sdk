import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import * as portable from "../src/bots/portable.js";

const here = path.dirname(fileURLToPath(import.meta.url));
const entry = path.resolve(here, "..", "src", "bots", "portable.js");

/** Every module the compiled file reaches through relative value imports (type-only imports are erased by tsc). */
function closure(start: string): Set<string> {
  const seen = new Set<string>();
  const pending = [start];
  while (pending.length) {
    const file = pending.pop()!;
    if (seen.has(file) || !fs.existsSync(file)) continue;
    seen.add(file);
    const text = fs.readFileSync(file, "utf8");
    for (const match of text.matchAll(/(?:^|\n)\s*(?:import|export)\s[^;]*?from\s*["'](\.{1,2}\/[^"']+)["']/g)) pending.push(path.resolve(path.dirname(file), match[1]!));
    for (const match of text.matchAll(/(?:^|\n)\s*import\s*["'](\.{1,2}\/[^"']+)["']/g)) pending.push(path.resolve(path.dirname(file), match[1]!));
  }
  return seen;
}

test("@marshal/sdk/bots exports the bot core and the prompt layer", () => {
  for (const name of ["readExtensionBots", "botPromptLayer", "buildReportCard", "evaluateBudget", "FileLedgerStore", "FileRunStateStore", "BotRoute", "BOT_ROLES", "BOT_LAYER_MAX_CHARS"]) {
    assert.ok(name in portable, `${name} is exported`);
  }
});

test("@marshal/sdk/bots never reaches the SDK host or the bot host", () => {
  const reached = [...closure(entry)].map((file) => path.relative(path.resolve(here, ".."), file));
  assert.ok(reached.includes(path.join("src", "bots", "core", "bot-entries.js")), "the closure walk follows the core");
  for (const host of [path.join("src", "host.js"), path.join("src", "bots", "host", "bot-host.js"), path.join("src", "bots", "host", "claude-launch.js")]) {
    assert.ok(!reached.includes(host), `${host} is not reached`);
  }
  // These pull in @marshal/runtime (TypeScript, esbuild and the extension host), which a host engine does not carry.
  for (const heavy of [path.join("src", "automations.js"), path.join("src", "agent-provider.js"), path.join("src", "memory.js")]) {
    assert.ok(!reached.includes(heavy), `${heavy} is not reached`);
  }
  assert.ok(!("createBotHost" in portable) && !("createMarshalHost" in portable));
});
