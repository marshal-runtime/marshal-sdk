// Builds two packages: out/package (@zyg/databot, the bot) and out/probe (@zyg/databot-probe, the test-only fixture bot).
// The loader gives a fixed list of Node built-ins (see extensions/org/build.mjs), so the bundles take no npm dependency.
import { cpSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { build } from "esbuild";

import { BRAIN_TOOLS, ENGINE_DEPS, SESSION_NAMES, engineText } from "./engine-prompts.mjs";

const root = path.dirname(fileURLToPath(import.meta.url));

// The host loader provides a fixed list of built-ins, some only bare (fs, path, os, zlib, http, https, stream, url,
// util, events, buffer) and some only under node: (crypto, fs/promises, child_process, async_hooks).
const BARE = new Set(["fs", "path", "os", "zlib", "http", "https", "stream", "url", "util", "events", "buffer", "tty"]);
const PREFIXED = new Set(["crypto", "fs/promises", "child_process", "async_hooks", "sqlite"]);
const loaderBuiltins = {
  name: "loader-builtins",
  setup(context) {
    context.onResolve({ filter: /^(node:)?stream\/promises$/ }, () => ({ path: "stream-promises", namespace: "loader-shim" }));
    context.onLoad({ filter: /.*/, namespace: "loader-shim" }, () => ({ contents: 'module.exports = require("stream").promises;', loader: "js" }));
    context.onResolve({ filter: /^(node:)?[a-z_/]+$/ }, (args) => {
      const name = args.path.replace(/^node:/, "");
      if (BARE.has(name)) return { path: name, external: true };
      if (PREFIXED.has(name)) return { path: `node:${name}`, external: true };
      return undefined;
    });
  },
};

async function buildPackage(source, out, copies) {
  rmSync(out, { recursive: true, force: true });
  mkdirSync(out, { recursive: true });
  await build({
    entryPoints: [path.join(source, "src", "index.ts")],
    outfile: path.join(out, "dist", "runtime.cjs"),
    bundle: true,
    format: "cjs",
    platform: "node",
    target: "node22",
    plugins: [loaderBuiltins],
    logLevel: "warning",
  });
  const bundle = createRequire(import.meta.url)(path.join(out, "dist", "runtime.cjs"));
  const manifest = JSON.parse(readFileSync(path.join(source, "runtime-extension.json"), "utf8"));
  manifest.contributes.capabilities = bundle.CAPABILITY_NAMES;
  writeFileSync(path.join(out, "runtime-extension.json"), `${JSON.stringify(manifest, null, 2)}\n`);
  for (const entry of copies) if (existsSync(path.join(source, entry))) cpSync(path.join(source, entry), path.join(out, entry), { recursive: true });
  writeFileSync(path.join(out, "package.json"), `${JSON.stringify({ name: manifest.identity, version: manifest.version, private: true, type: "commonjs", main: manifest.entrypoint }, null, 2)}\n`);
}

// The zyg-agents build of databot: `dist/engine.cjs` (see src/engine.ts). The manifest's bot and agent entries and the
// prompt and task files (in the engine's wording, engine-prompts.mjs) are embedded as strings, so the engine imports
// one file and needs no package folder.
async function buildEngine(source, out) {
  const manifest = JSON.parse(readFileSync(path.join(source, "runtime-extension.json"), "utf8"));
  const read = (file) => readFileSync(path.join(source, file), "utf8");
  const files = (agentKey) => [...new Set(manifest.contributes.agents.map((agent) => (agentKey === "prompt" ? agent.profile.prompt : agent.task)).filter(Boolean))];
  const routines = [...new Set(manifest.contributes.agents.map((agent) => agent.routine).filter(Boolean))];
  const assets = {
    manifest: { bots: manifest.contributes.bots, agents: manifest.contributes.agents, routines: Object.fromEntries(routines.map((file) => [file, read(file)])) },
    prompts: Object.fromEntries(files("prompt").map((file) => [file, engineText(file, read(file))])),
    tasks: Object.fromEntries(files("task").map((file) => [file, engineText(file, read(file))])),
    names: { sessions: SESSION_NAMES, engineDeps: ENGINE_DEPS, brainTools: BRAIN_TOOLS },
    // The kit's consolidator is the same for every bot; it ships in this bundle so the engine vendors one file.
    consolidator: { prompt: readFileSync(path.join(root, "..", "bot-kit", "prompts", "consolidator.md"), "utf8"), task: readFileSync(path.join(root, "..", "bot-kit", "tasks", "consolidator.md"), "utf8") },
  };
  mkdirSync(path.join(out, "dist"), { recursive: true });
  await build({
    entryPoints: [path.join(source, "src", "engine.ts")],
    outfile: path.join(out, "dist", "engine.cjs"),
    bundle: true,
    format: "cjs",
    platform: "node",
    target: "node22",
    plugins: [loaderBuiltins],
    define: { __ENGINE_ASSETS__: JSON.stringify(assets) },
    logLevel: "warning",
  });
}

const copies = ["README.md", "prompts", "routines", "tasks"];
await buildPackage(root, path.join(root, "out", "package"), copies);
await buildPackage(path.join(root, "probe"), path.join(root, "out", "probe"), copies);
await buildEngine(root, path.join(root, "out", "package"));
