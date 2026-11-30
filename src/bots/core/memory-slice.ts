import { brainCapabilityRoute, companyBrainStores, scopeString, type BrainCall, type BrainMemoryRoute, type MemoryOptions, type MemoryScope, type MemoryStore } from "../../memory.js";
import type { SessionRecord } from "../../session-store.js";
import { BOT_LABEL } from "../types.js";

/** The refusal a bot session gets for a preference, an always-on memory or a `replaces`. */
export const BOT_SLICE_REFUSAL = "Bots keep facts in their slice; preferences belong to people.";

const refuse = () => Object.assign(new Error(BOT_SLICE_REFUSAL), { code: "invalid-request" });

const workspaceScope = (workspace: string): MemoryScope => ({ id: "workspace", key: {}, name: workspace });

/** `workspace:<workspace>/bot=<bot>`, nested under the workspace home's scope. */
export function botSliceScope(workspace: string, bot: string): MemoryScope {
  return { id: "bot", key: { bot }, under: workspaceScope(workspace) };
}

/**
 * A route that refuses what would turn a bot's fact into a person's (preferences, always-on memories, `supersedes`) and
 * any write outside the bot's slice (`remember {appliesTo: "workspace"}` would otherwise reach the team scope).
 */
function sliceRoute(inner: BrainMemoryRoute, slice: string): BrainMemoryRoute {
  return {
    ...inner,
    create: async (input) => {
      if (input.category === "preference" || input.alwaysOn === true || input.supersedes) throw refuse();
      if (input.scope !== slice) throw refuse();
      return inner.create(input);
    },
    // A bot changes only memories of its slice: the scopes the Brain looks the memory up in are the slice alone.
    update: async (input) => {
      if (input.alwaysOn === true || input.category === "preference") throw refuse();
      return inner.update({ ...input, scopes: [slice] });
    },
    link: async (input) => inner.link({ ...input, scopes: [slice] }),
    delete: async (input) => inner.delete({ ...input, scopes: [slice] }),
  };
}

/**
 * A bot session's only memory store: the workspace home with scopes [workspace, bot slice], `writeScope: "bot"`, and a
 * route that refuses `category: "preference"`, `alwaysOn: true`, `supersedes` and any scope but the slice with
 * BOT_SLICE_REFUSAL. The bot reads the workspace and its slice, and writes only its slice.
 */
export function botMemoryStore(call: BrainCall, input: { workspace: string; bot: string }): MemoryStore {
  return {
    home: "workspace",
    route: sliceRoute(brainCapabilityRoute("brain:workspace", call, { home: "workspace" }), scopeString(botSliceScope(input.workspace, input.bot))),
    scopes: [workspaceScope(input.workspace), botSliceScope(input.workspace, input.bot)],
    writeScope: "bot",
  };
}

/**
 * `MemoryOptions.store` for a bot host: a session labelled `bot` gets only `botMemoryStore` (no personal home); any
 * other session gets the workspace home only. `botOf` reads the session's `bot` label.
 */
export function botMemoryStores(
  call: BrainCall,
  input: { workspace: string; botOf?: (session: SessionRecord | undefined) => string | undefined },
): NonNullable<MemoryOptions["store"]> {
  const botOf = input.botOf ?? ((session: SessionRecord | undefined) => session?.labels?.[BOT_LABEL]);
  return (session) => {
    const bot = botOf(session);
    return bot ? [botMemoryStore(call, { workspace: input.workspace, bot })] : companyBrainStores(call, { workspace: input.workspace });
  };
}
