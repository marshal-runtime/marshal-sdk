/**
 * Turns on a provider other than Claude for a host that runs its sessions through `ClaudeAgentPort` (zyg-agents' cloud
 * runs): the Marshal session engine's `query` and the Codex and Antigravity client factories it runs on, the same
 * clients the desktop uses. The host passes the query as the port's `query` for a session on that runtime.
 */
export { createEngineQuery, engineStrategy, type EngineQueryOptions, type EngineRuntime } from "./engine-query.js";
export {
  createAntigravityClientFactory,
  createCodexClientFactory,
  type AntigravityClientFactoryOptions,
  type CodexClientFactoryOptions,
} from "./providers.js";
/** The Antigravity bridge's Python source, for a host that runs the bridge where the SDK did not write it (a cloud job: `python -I -c <source>`). */
export { ANTIGRAVITY_BRIDGE_SOURCE } from "../packages/providers/src/backend/antigravity/bridge-source";
export type { AntigravitySpawnFunction } from "../packages/providers/src/backend/antigravity/bridge-process";
