import assert from "node:assert/strict";
import fs from "node:fs";
import { builtinModules } from "node:module";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import * as portable from "../src/bots/portable.js";

const here = path.dirname(fileURLToPath(import.meta.url));
const entry = path.resolve(here, "..", "src", "bots", "portable.js");

/**
 * Every module the compiled file reaches through value imports (type-only imports are erased by tsc): the relative
 * files, and the bare package specifiers they import.
 */
function closure(start: string): { files: Set<string>; packages: Set<string> } {
  const files = new Set<string>();
  const packages = new Set<string>();
  const pending = [start];
  const follow = (file: string, specifier: string) => (specifier.startsWith(".") ? pending.push(path.resolve(path.dirname(file), specifier)) : packages.add(specifier));
  while (pending.length) {
    const file = pending.pop()!;
    if (files.has(file) || !fs.existsSync(file)) continue;
    files.add(file);
    const text = fs.readFileSync(file, "utf8");
    for (const match of text.matchAll(/(?:^|\n)\s*(?:import|export)\s[^;]*?from\s*["']([^"']+)["']/g)) follow(file, match[1]!);
    for (const match of text.matchAll(/(?:^|\n)\s*import\s*["']([^"']+)["']/g)) follow(file, match[1]!);
    for (const match of text.matchAll(/\bimport\(\s*["']([^"']+)["']\s*\)/g)) follow(file, match[1]!);
  }
  return { files, packages };
}

// The same allow-lists as scripts/pack-agent-port.mjs, on the compiled files, so CI catches what the pack would.
const CORE_FILES = [
  /^src\/bots\/(portable|types)\.js$/,
  /^src\/bots\/core\/(?!memory-slice\.js$)[^/]+\.js$/,
  /^src\/bots\/core\/playbook\/[^/]+\.js$/,
  /^src\/bots\/kit\/(plan|compile)\.js$/,
  /^src\/bots\/host\/prompt-layer\.js$/,
  /^src\/bots\/host\/slack\/(access|envelope|sender|commands|scan)\.js$/,
  /^src\/(agent-entries|memory-shapes|prompt-layers|native-tools|routine-file|tenant-zone)\.js$/,
];
const CORE_PACKAGES = (specifier: string) => specifier.startsWith("node:") || builtinModules.includes(specifier) || specifier === "yaml" || specifier === "zod" || specifier.startsWith("zod/");

test("@marshal/sdk/bots exports the bot core and the prompt layer", () => {
  for (const name of ["readExtensionBots", "botPromptLayer", "buildReportCard", "evaluateBudget", "FileLedgerStore", "FileRunStateStore", "BotRoute", "BOT_ROLES", "BOT_LAYER_MAX_CHARS", "CHAT_TOOLS", "ROLE_TOOLS", "decideBotCall", "isMemoryNode", "buildSlackPayload", "escapeForSlack", "tokenProblem", "parseCommand", "runCommand"]) {
    assert.ok(name in portable, `${name} is exported`);
  }
});

test("@marshal/sdk/bots reaches only the bot core, yaml, zod and Node built-ins", () => {
  const { files, packages } = closure(entry);
  const reached = [...files].map((file) => path.relative(path.resolve(here, ".."), file).split(path.sep).join("/"));
  assert.ok(reached.includes("src/bots/core/bot-entries.js"), "the closure walk follows the core");
  assert.ok(packages.has("yaml"), "the walk sees package imports");
  // Outside the core sit the SDK host, the bot host, a model (the Agent SDK, the runtime packs) and @marshal/runtime.
  assert.deepEqual(reached.filter((file) => !CORE_FILES.some((allowed) => allowed.test(file))), []);
  assert.deepEqual([...packages].filter((specifier) => !CORE_PACKAGES(specifier)), []);
  assert.ok(!("createBotHost" in portable) && !("createMarshalHost" in portable));
});
