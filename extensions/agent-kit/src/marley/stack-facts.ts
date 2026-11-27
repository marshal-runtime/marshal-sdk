// Extract of zygstinct apps/agent-server/src/stack-facts.ts at 854edecba: only SEES.
import { STACK_TOOLS, type OwnConnects, type PillarTool, type ToolSource } from "./brand-stack.js";
import { LADDER } from "./connect-ladder.js";
import { safeName } from "./connector-requests.js";

/**
 * The brand's stack as server-written state (parent T4, 2026-11-23): what the brand uses per pillar, how the server knows it and what reaches Marley from
 * each, in the host context of every chat, routine and worker run. Omer's R24: Marley should see on its own that a brand uses Klaviyo and that nothing of
 * Klaviyo reaches it, so an email answer from Shopify's UTM credit is the Shopify side only, instead of a prompt rule telling it so.
 * Only server text, the map's own labels and the connect ladder's text; a member-named tool goes through `safeName` (PI01), or is left out.
 */

/** What a connection of each known tool lets Marley see: the connect ladder's `unlocks`, so the two cannot disagree (Klaviyo: contacts only). */
export const SEES: ReadonlyMap<string, string> = new Map(STACK_TOOLS.flatMap((tool) => {
  const unlocks = tool.provider ? LADDER.find((rung) => rung.provider === tool.provider)?.unlocks : undefined;
  return unlocks ? [[tool.id, unlocks] as const] : [];
}));

/** The connector source id of each known tool that has one: the `source` a connect link takes (marley.outbox.send_connect_link). */
const PROVIDED: ReadonlyMap<string, string> = new Map(STACK_TOOLS.flatMap((tool) => (tool.provider ? [[tool.id, tool.provider] as const] : [])));

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

function how(tool: PillarTool): string {
  const said: Record<ToolSource, string> = {
    connected: "connected",
    connecting: tool.startedAt && Number.isFinite(Date.parse(tool.startedAt)) ? `connect started ${MONTHS[new Date(tool.startedAt).getUTCMonth()]} ${new Date(tool.startedAt).getUTCDate()}` : "connect started",
    failed: "connect failed",
    seen_on_site: "on their site",
    member_said: "a member said so",
  };
  return tool.sources.map((source) => said[source]).join(", ");
}

/** A source's plain connect link (the composer's block carries them, Omer R36); fronts, routines and workers get none. */
export type StackLink = (source: string) => string | null;

function reaches(tool: PillarTool, link?: StackLink, own?: OwnConnects): string {
  if (tool.sources.includes("connected") && tool.noSyncYet) return "connected, with no completed sync yet, so its data may not be there yet";
  if (tool.sources.includes("connected")) return SEES.has(tool.id) ? `you see ${SEES.get(tool.id)}` : "connected";
  const source = PROVIDED.get(tool.id);
  if (!source) return "no connector: nothing reaches you";
  // A connect somebody started is theirs to finish (Omer R8.8): the link goes with it only in that person's own chat (BrandStack.ownConnects).
  const started = tool.sources.some((entry) => entry === "connecting" || entry === "failed");
  if (started && !own?.has(source)) return `not connected (source ${source}): nothing reaches you; its starter's to finish, not yours to raise`;
  const url = link?.(source) ?? null;
  return url ? `not connected (source ${source}, connect link ${url}): nothing reaches you` : `not connected (source ${source}): nothing reaches you`;
}
