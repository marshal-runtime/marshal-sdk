import type { ExtensionBots } from "../types.js";

/**
 * Reads and validates `contributes.bots` of the package at `packageRoot` (DESIGN §2): known keys only, owner an email,
 * agents of this package with `promptMode: "append"` and an explicit `mcpServers`, routine files whose body is this
 * package's extension and one of the bot's agents, no channels or people, unique ids, budget and KPI rules. A package
 * without bots returns `{bots: []}`. Throws `BotEntryError` (code `invalid-request`).
 */
export function readExtensionBots(packageRoot: string): ExtensionBots {
  void packageRoot;
  throw new Error("not implemented yet (Lane A core)");
}
