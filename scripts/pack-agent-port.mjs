// The agent port alone as an npm tarball, for a host that runs Claude sessions through ClaudeAgentPort without the
// rest of the SDK (zyg-agents' engine):
//
//   node scripts/pack-agent-port.mjs [--out .pack]
//
// It holds four ESM entries, `@marshal/sdk/agent-port`, `@marshal/sdk/session-store`, `@marshal/sdk/session-server`
// (a session's `marshal` server from its own runtime connection, for an embedder that owns its sessions' runtimes) and
// `@marshal/sdk/session-prompt` (the default system prompt of a top-level session, with the SDK's own prompt package
// bundled in), bundled with the provider
// layer they reach, and their declarations. The only packages left external are the ones the host already has:
// `@marshal/agent-runtime-claude` and `zod` at runtime, `@anthropic-ai/claude-agent-sdk` for types. They are peers, so
// the host's own copies (its own patched runtime packs) are the ones used. Any other external import fails the pack.
//
// A fifth entry, `@marshal/sdk/bots` (bots v3 Z1), holds the bot core (types, manifest parsing, ledger, run state,
// budget, KPIs, report card, desk route, prompt layer) for a host that runs bot units on its own engine. It is built
// apart, `yaml` bundled and `zod` its only external, and checked against allow-lists. The pack fails on:
//   - any other external, including the peers that start Claude;
//   - any package input but `yaml`;
//   - any source file outside the pure bot core.
// So it never reaches the SDK's host (`createMarshalHost`), the bot host, a model, or `@marshal/runtime`.
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import { build } from "esbuild";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const outIndex = process.argv.indexOf("--out");
const out = path.resolve(outIndex > 0 ? process.argv[outIndex + 1] : path.join(root, ".pack"));
const sdk = JSON.parse(fs.readFileSync(path.join(root, "package.json"), "utf8"));
const sha = execFileSync("git", ["rev-parse", "HEAD"], { cwd: root, encoding: "utf8" }).trim();
const entries = {
  "agent-port": "src/agent-port.ts",
  "session-store": "src/session-store.ts",
  "session-server": "src/session-server.ts",
  "session-prompt": "src/session-prompt.ts",
  // Codex and Antigravity turns on the session engine, for a host whose sessions are not all on Claude.
  "engine-query": "src/engine-port.ts",
};
// Built in its own pass (no shared chunks with the entries above). Allow-lists, not deny-lists: a new import that
// reaches anything else fails here (and in test/bots-portable.test.ts), whatever it would have pulled in.
const portableEntries = { bots: "src/bots/portable.ts" };
const portableExternals = ["zod"];
const portablePackages = new Set(["yaml"]);
const portableSources = [
  /^src\/bots\/(portable|types)\.ts$/,
  /^src\/bots\/core\/(?!memory-slice\.ts$)[^/]+\.ts$/,
  /^src\/bots\/core\/playbook\/[^/]+\.ts$/,
  /^src\/bots\/kit\/(plan|compile)\.ts$/,
  /^src\/bots\/host\/prompt-layer\.ts$/,
  /^src\/bots\/host\/slack\/(access|envelope|sender|commands|scan)\.ts$/,
  /^src\/(agent-entries|memory-shapes|prompt-layers|native-tools|routine-file|tenant-zone)\.ts$/,
];
// Bundled, not a peer: the session prompt is the text of the SDK's own pin of the prompt package, whatever the host has.
const bundled = ["@marshal/agent-runtime-prompt"];
const bundledResolver = {
  name: "bundle-pinned",
  setup(pack) {
    const filter = new RegExp(`^(${bundled.map((name) => name.replace(/[/.]/g, "\\$&")).join("|")})$`);
    pack.onResolve({ filter }, (args) => ({ path: fileURLToPath(import.meta.resolve(args.path, pathToFileURL(path.join(root, "package.json")).href)) }));
  },
};
// The range each peer accepts: any runtime pack, zod 4 (the bundle imports zod/v4), the SDK's own Agent SDK pin.
const peers = {
  "@marshal/agent-runtime-claude": "*",
  zod: "^4.0.0",
  "@anthropic-ai/claude-agent-sdk": sdk.dependencies["@anthropic-ai/claude-agent-sdk"],
};

const stage = fs.mkdtempSync(path.join(fs.realpathSync(process.env.TMPDIR ?? "/tmp"), "marshal-sdk-agent-port-"));
const result = await build({
  entryPoints: Object.fromEntries(Object.entries(entries).map(([name, source]) => [name, path.join(root, source)])),
  outdir: path.join(stage, "dist"),
  bundle: true,
  splitting: true,
  format: "esm",
  platform: "node",
  target: "node22",
  packages: "external",
  metafile: true,
  logLevel: "warning",
  plugins: [bundledResolver],
});
const external = new Set(
  Object.values(result.metafile.outputs)
    .flatMap((output) => output.imports)
    .filter((entry) => entry.external && !entry.path.startsWith("node:") && !entry.path.startsWith("."))
    .map((entry) => entry.path),
);
const builtins = new Set((await import("node:module")).builtinModules);
const stray = [...external].filter((name) => !builtins.has(name) && !Object.keys(peers).some((peer) => name === peer || name.startsWith(`${peer}/`)));
if (stray.length) throw new Error(`The agent port reaches packages a host does not provide: ${stray.join(", ")}`);

const portable = await build({
  entryPoints: Object.fromEntries(Object.entries(portableEntries).map(([name, source]) => [name, path.join(root, source)])),
  outdir: path.join(stage, "dist"),
  bundle: true,
  format: "esm",
  platform: "node",
  target: "node22",
  external: Object.keys(peers).flatMap((peer) => [peer, `${peer}/*`]),
  // A bundled CommonJS dependency may call require() on a Node built-in from ESM output.
  banner: { js: 'import { createRequire as __marshalCreateRequire } from "node:module"; const require = __marshalCreateRequire(import.meta.url);' },
  metafile: true,
  logLevel: "warning",
});
const packageOf = (input) => input.match(/.*node_modules\/((?:@[^/]+\/)?[^/]+)/)?.[1];
const portableInputs = Object.keys(portable.metafile.inputs).map((input) => path.relative(root, path.resolve(process.cwd(), input)).split(path.sep).join("/"));
const outsideCore = portableInputs.filter((input) => (packageOf(input) ? !portablePackages.has(packageOf(input)) : !portableSources.some((allowed) => allowed.test(input))));
if (outsideCore.length) throw new Error(`@marshal/sdk/bots reaches files outside the bot core: ${outsideCore.join(", ")}`);
const portableStray = [
  ...new Set(
    Object.values(portable.metafile.outputs)
      .flatMap((output) => output.imports)
      .filter((entry) => entry.external && !entry.path.startsWith("node:") && !builtins.has(entry.path) && !portableExternals.some((name) => entry.path === name || entry.path.startsWith(`${name}/`)))
      .map((entry) => entry.path),
  ),
];
if (portableStray.length) throw new Error(`@marshal/sdk/bots imports packages beyond ${portableExternals.join(", ")}: ${portableStray.join(", ")}`);
const allEntries = { ...entries, ...portableEntries };

// Declarations: tsc writes every file of the closure (the desktop-only typings of the provider layer report errors but
// still emit); only the files the two entries reach are packed.
const declarations = path.join(stage, "declarations");
try {
  execFileSync(
    process.execPath,
    [
      path.join(root, "node_modules", "typescript", "bin", "tsc"),
      "--ignoreConfig",
      ...Object.values(allEntries),
      "--declaration",
      "--emitDeclarationOnly",
      "--outDir",
      declarations,
      "--rootDir",
      ".",
      "--module",
      "esnext",
      "--moduleResolution",
      "bundler",
      "--target",
      "es2023",
      "--lib",
      "es2023,dom",
      "--types",
      "node",
      "--skipLibCheck",
      "--strict",
      "--verbatimModuleSyntax",
      "--resolveJsonModule",
    ],
    { cwd: root, stdio: "pipe" },
  );
} catch {
  // Emitted anyway; checked below.
}
// A provider-layer module tsc could not declare (desktop-only typings) is packed as an empty module: its types read as
// `any` in a host with skipLibCheck. The two entries themselves must be declared.
const entryDeclarations = Object.values(allEntries).map((source) => path.join(declarations, source.replace(/\.ts$/, ".d.ts")));
for (const file of entryDeclarations) if (!fs.existsSync(file)) throw new Error(`tsc wrote no declaration ${path.relative(declarations, file)}`);
const reached = new Set();
const pending = [...entryDeclarations];
while (pending.length) {
  const file = pending.pop();
  if (reached.has(file)) continue;
  if (!fs.existsSync(file)) {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, "// Not declared: desktop-only typings.\nexport {};\n");
    console.warn(`pack-agent-port: ${path.relative(declarations, file)} has no declaration; packed as an empty module`);
  }
  reached.add(file);
  const text = fs.readFileSync(file, "utf8");
  for (const match of text.matchAll(/(?:from|import)\s*\(?\s*["'](\.{1,2}\/[^"']+)["']/g)) {
    const target = path.resolve(path.dirname(file), match[1]).replace(/\.js$/, "");
    const index = path.join(target, "index.d.ts");
    pending.push(!fs.existsSync(`${target}.d.ts`) && fs.existsSync(index) ? index : `${target}.d.ts`);
  }
}
for (const file of reached) {
  const destination = path.join(stage, "types", path.relative(declarations, file));
  fs.mkdirSync(path.dirname(destination), { recursive: true });
  fs.copyFileSync(file, destination);
}
fs.rmSync(declarations, { recursive: true, force: true });

const manifest = {
  name: sdk.name,
  version: `${sdk.version}-port.${sha.slice(0, 7)}`,
  description: "The Marshal SDK's Claude agent port, session store, session marshal server, default session prompt and bot core, for hosts that bring their own runtime packs.",
  type: "module",
  exports: Object.fromEntries(
    Object.entries(allEntries).map(([name, source]) => [
      `./${name}`,
      { types: `./types/${source.replace(/\.ts$/, ".d.ts")}`, import: `./dist/${name}.js` },
    ]),
  ),
  peerDependencies: peers,
  engines: sdk.engines,
  marshalSdk: { gitSha: sha },
};
fs.writeFileSync(path.join(stage, "package.json"), `${JSON.stringify(manifest, null, 2)}\n`);
fs.mkdirSync(out, { recursive: true });
const tarball = execFileSync("npm", ["pack", "--silent", "--pack-destination", out], { cwd: stage, encoding: "utf8" }).trim().split("\n").pop();
fs.rmSync(stage, { recursive: true, force: true });
console.log(path.join(out, tarball));
