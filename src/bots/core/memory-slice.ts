import type { SessionRecord } from "../../session-store.js";
import type { BrainCall, MemoryOptions, MemoryScope, MemoryStore } from "../../memory.js";

/** The refusal a bot session gets for a preference, an always-on memory or a `replaces`. */
export const BOT_SLICE_REFUSAL = "Bots keep facts in their slice; preferences belong to people.";

/** `workspace:<workspace>/bot=<bot>`, nested under the workspace home's scope. */
export function botSliceScope(workspace: string, bot: string): MemoryScope {
  void workspace; void bot;
  throw new Error("not implemented yet (Lane A core)");
}

/**
 * A bot session's only memory store: the workspace home with scopes [workspace, bot slice], `writeScope: "bot"`, and a
 * route that refuses `category: "preference"`, `alwaysOn: true` and `supersedes` with BOT_SLICE_REFUSAL.
 */
export function botMemoryStore(call: BrainCall, input: { workspace: string; bot: string }): MemoryStore {
  void call; void input;
  throw new Error("not implemented yet (Lane A core)");
}

/**
 * `MemoryOptions.store` for a bot host: a session labelled `bot` gets only `botMemoryStore` (no personal home); any
 * other session gets the workspace home only. `botOf` reads the session's `bot` label.
 */
export function botMemoryStores(
  call: BrainCall,
  input: { workspace: string; botOf?: (session: SessionRecord | undefined) => string | undefined },
): NonNullable<MemoryOptions["store"]> {
  void call; void input;
  throw new Error("not implemented yet (Lane A core)");
}
