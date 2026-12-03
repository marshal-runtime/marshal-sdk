// @zyg/databot: read-only capabilities over the zygstinct data pipelines (Airflow on Composer, brand freshness in BigQuery),
// plus the bot's own incident bookkeeping. Node built-ins only. The bot host gives it a configuration:
//   {bot, stateDir, outDir, workspaceRoot, cloudsdkConfig, fixtures?: {snapshot?}}
// This file is the Coder host's build (real HTTPS and gcloud). The zyg-agents build is engine.ts.
import { execFile } from "node:child_process";
import https from "node:https";

import { CAPABILITY_NAMES, STATE_WRITERS, createDatabot as createCore, type Context, type Deps, type EngineDeps, type HttpRequest, type HttpResponse } from "./core.js";

export { CAPABILITY_NAMES, STATE_WRITERS };
export type { Config, Context, Deps, EngineDeps, HttpRequest, HttpResponse } from "./core.js";

export const realDeps: Deps = {
  http: (request) =>
    new Promise((resolve, reject) => {
      const req = https.request(
        { host: request.host, path: request.path, method: request.method, headers: request.headers, timeout: request.timeoutMs ?? 60_000 },
        (response) => {
          const chunks: Buffer[] = [];
          response.on("data", (chunk: Buffer) => chunks.push(chunk));
          response.on("end", () => resolve({ status: response.statusCode ?? 0, body: Buffer.concat(chunks).toString("utf8") }));
        },
      );
      req.on("timeout", () => req.destroy(new Error("request timed out")));
      req.on("error", reject);
      if (request.body !== undefined) req.write(request.body);
      req.end();
    }),
  gcloud: (args, env) =>
    new Promise((resolve, reject) => {
      execFile("gcloud", args, { env: { ...process.env, ...env }, timeout: 60_000, maxBuffer: 4 * 1024 * 1024 }, (error, stdout, stderr) => {
        if (error) reject(new Error(`gcloud ${args.slice(0, 2).join(" ")} failed: ${String(stderr || error.message).slice(0, 300)}`));
        else resolve(stdout);
      });
    }),
  now: () => new Date(),
};

export function createDatabot(context: Context, deps: Deps = realDeps, engine?: EngineDeps) {
  return createCore(context, deps, engine);
}

export function activate(context: Context) {
  const { capabilityProviders } = createDatabot(context);
  return { capabilityProviders };
}

export * as lib from "./lib.js";
export default { activate };
