// @zyg/databot, the zyg-agents build (`dist/engine.cjs`). The engine's `bot` workflow imports this, not the extension: it
// serves databot's capabilities on its bridge itself, with the engine's own readers and the records bucket behind
// `EngineDeps`. Nothing here opens a socket, runs gcloud or holds a token (docs/bots.md, "Engine build").
import { CAPABILITY_NAMES, STATE_WRITERS, createDatabot as createCore, type Deps, type EngineDeps } from "./core.js";
import { HOST_SURFACE } from "./host-surface.js";
import { ZYGSTINCT, watchConfig, type WatchConfig } from "./watch.js";

/** What build.mjs injects: the manifest's bot and agent entries, and the prompt and task files in their engine wording. */
interface EngineAssets {
  manifest: { bots: unknown[]; agents: unknown[]; routines: Record<string, string> };
  prompts: Record<string, string>;
  tasks: Record<string, string>;
  names: { bridge: string[]; brainTools: string[] };
  consolidator: { prompt: string; task: string };
}
declare const __ENGINE_ASSETS__: EngineAssets;

export { CAPABILITY_NAMES, STATE_WRITERS, HOST_SURFACE, ZYGSTINCT, watchConfig };
export { createCore as createDatabot };
export type { Config, Context, Deps, EngineDeps } from "./core.js";
export type { HostDescriptor } from "./host-surface.js";
export type { WatchConfig };
export * as lib from "./lib.js";

const never = (what: string) => (): never => {
  throw new Error(`databot (engine build) never uses ${what}`);
};
const noOutside: Pick<Deps, "http" | "gcloud"> = { http: never("direct HTTP"), gcloud: never("gcloud") };

/** Databot over the engine: `deps.http` and `deps.gcloud` throw if anything ever reaches them. */
export function createEngineDatabot(engine: EngineDeps, options: { bot?: string; watch?: Partial<WatchConfig> } = {}) {
  return createCore({ configuration: { ...options.watch, bot: options.bot ?? "databot" } }, { ...noOutside, now: () => (engine.now ? engine.now() : new Date()) }, engine);
}

const unused: EngineDeps = {
  bigquery: never("BigQuery"),
  airflow: never("Airflow"),
  state: { get: never("state"), put: never("state"), list: never("state") },
  findings: { append: never("findings"), read: never("findings") },
  emit: never("events"),
};

/** Every capability: name, title, description, schemas and `risk` (`medium` for the state writers, `low` for the rest). */
export const CAPABILITY_DESCRIPTORS = createEngineDatabot(unused)
  .descriptors.map((descriptor) => ({
    name: descriptor.name,
    title: descriptor.title,
    description: descriptor.description,
    inputSchema: descriptor.inputSchema,
    outputSchema: descriptor.outputSchema,
    risk: descriptor.permissions[0]!.risk,
  }));

/** `contributes.bots` and `contributes.agents` of runtime-extension.json, and the routine files by path. */
export const BOT_MANIFEST = __ENGINE_ASSETS__.manifest;
/** The agents' prompt files by path (`prompts/watcher.md`), in the engine's wording: no `marshal.tool.*` name, Brain tools by their typed names. */
export const PROMPTS = __ENGINE_ASSETS__.prompts;
/** The agents' task files by path (`tasks/watcher.md`). */
export const TASKS = __ENGINE_ASSETS__.tasks;
/** The names the prompts call besides `databot.*`: bridge capabilities the workflow must serve, and the Brain's typed tools. */
export const ENGINE_NAMES = __ENGINE_ASSETS__.names;
/** The bot kit's consolidator prompt and task, as strings: `bot-consolidator` runs them over `marshal.bots.memory.list/apply`. */
export const CONSOLIDATOR = __ENGINE_ASSETS__.consolidator;
