// Makes dist/: what an installed copy of the package is loaded from, types included. A page without a build step can load dist/index.js as it is.
import { execFileSync } from "node:child_process";
import { rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";

const here = fileURLToPath(new URL(".", import.meta.url));
const tsc = createRequire(import.meta.url).resolve("typescript/bin/tsc");
rmSync(`${here}dist`, { recursive: true, force: true });
await build({ absWorkingDir: here, entryPoints: { index: "src/index.ts", internal: "src/internal.ts", server: "src/mint.ts" }, outdir: "dist", bundle: true, format: "esm", platform: "neutral", target: "es2022" });
execFileSync(process.execPath, [tsc, "-p", here, "--noEmit", "false", "--declaration", "--emitDeclarationOnly", "--rootDir", `${here}src`, "--outDir", `${here}dist`], { stdio: "inherit" });
const { micTapSource } = await import(new URL("./dist/internal.js", import.meta.url).href);
writeFileSync(`${here}dist/mic-tap.js`, `${micTapSource}\n`);
