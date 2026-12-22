// The runtime-free rules of a bot's memory slice: the scopes (the slice, its tiers, the playbook page), the fence (which rows
// a bot session may see and change), the link shapes it may store, the refusals it answers with and the opening block's
// text. memory-slice.ts (the Brain route, which reaches @marshal/runtime) applies them; the portable bot entry
// (`@marshal/sdk/bots`, scripts/pack-agent-port.mjs) exports them to a host that serves memory through its own bridge.
import { scopeString, type BrainMemoryLink, type MemoryScope } from "../../memory-shapes.js";
import type { BotMemoryTier, BotRole } from "../types.js";
import { isServerSetLink } from "./server-links.js";
import type { PlaybookPage } from "./playbook/index.js";

/** The refusal a bot session gets for a preference, a decision, an always-on memory or a write outside its tiers. */
export const BOT_SLICE_REFUSAL = "Bots keep facts in their slice; preferences and decisions belong to people.";
/** The refusal for a change to a memory outside the bot's own slice (or one its role may not change). */
export const BOT_FENCE_REFUSAL = "A bot changes only its own slice.";
/** The refusal for an episode or pattern that names no graph node that resolves. */
export const BOT_LINK_REFUSAL = "Link it to what it is about: knowledge.search with kinds [airflow_dag, dbt_model, table], then pass the hit's id.";
/** The refusal for a write by a session whose role keeps nothing (a Slack chat turn). */
export const BOT_ROLE_REFUSAL = "This session may read memory but not change it.";
/** The error code of a promotion whose pattern changed after the owner was asked. */
export const PATTERN_CHANGED = "pattern_changed";
/** The code of a promotion refused because none of the pattern's links can be opened by the Brain. */
export const PROMOTION_UNLINKED = "promotion_unlinked";
/** What a promotion is bound to: the pattern's version, or its last change when the Brain returns no version. */
export const promotionToken = (record: { version?: number; updatedAt?: string; createdAt: string }): string => (record.version !== undefined ? `v${record.version}` : `t${record.updatedAt ?? record.createdAt}`);
/** The error code of a write the Brain's own screen refused. */
export const BOT_WRITE_REFUSED = "bot_write_refused";
/** The words a session sees for that refusal: the tool error keeps the message, not the code, so the prompts quote this. */
export const BOT_WRITE_REFUSAL = "The Brain refused this text";

export const workspaceScope = (workspace: string): MemoryScope => ({ id: "workspace", key: {}, name: workspace });

/** `workspace:<workspace>/bot=<bot>`, nested under the workspace home's scope. */
export function botSliceScope(workspace: string, bot: string): MemoryScope {
  return { id: "bot", key: { bot }, under: workspaceScope(workspace) };
}

/** `…/bot=<bot>/tier=episode` or `…/tier=pattern`. */
export function botTierScope(workspace: string, bot: string, tier: "episode" | "pattern"): MemoryScope {
  return { id: tier, key: { tier }, under: botSliceScope(workspace, bot) };
}

/** `…/bot=<bot>/page`: the playbook page's scope (kept out of the store's search scopes). */
export function botPageScope(workspace: string, bot: string): MemoryScope {
  return { id: "page", key: {}, name: "page", under: botSliceScope(workspace, bot) };
}

/**
 * Whether a scope string sits in some bot's slice (it has a `bot=` segment). zyg-agents' version looks only at segments
 * after the first; the two differ only for a scope that starts with `bot=`, which no workspace home produces.
 */
export function isBotScope(scope: string): boolean {
  return /(^|\/)bot=/.test(scope);
}

/** The step of the authorship ladder a route reaches (v3 §1.4): scope only, plus the memory card, or acting as the bot. */
export type BotAuthorStep = "A0" | "A" | "B";

/** The access a slice row must carry to be the bot's own: its owner's address alone (v3 r4 N1). */
export function ownerOnlyAccess(access: readonly string[] | undefined, owner: string): boolean {
  return Array.isArray(access) && access.length === 1 && access[0]!.toLowerCase() === `user:${owner.toLowerCase()}`;
}

/** The id a `knowledge.context` takes for an id a search returned: the extension's `cloud:` hit prefix and a `[route]` tag go, in any order and repeatedly (as the extension's own reader does). */
export function normalizeNodeId(id: string): string {
  let current = id.trim();
  for (;;) {
    const next = current.replace(/^cloud:/, "").replace(/^\[[^\]]*\]/, "").trim();
    if (next === current) return current;
    current = next;
  }
}


/** The playbook as the lines of a session's opening memory entry (the page's rules, each with its id so a correction can cite it). */
export function renderPlaybook(page: PlaybookPage): string {
  return [`Your playbook (rules your past runs distilled; to correct one, save an episode that cites its id):`, ...page.rules.map((rule) => `- [${rule.id}] ${rule.text}`)].join("\n");
}


/** The tiers a role may write and change (the fence's second half: a row in another tier is refused). */
export const WRITABLE_TIERS: Record<BotRole, readonly BotMemoryTier[]> = { work: ["episode"], consolidator: ["episode", "pattern", "page"], chat: [] };
/** The tier a write without one lands in. */
export const DEFAULT_WRITE_TIER: Partial<Record<BotRole, "episode" | "pattern">> = { work: "episode", consolidator: "pattern" };

/** A bot's slice scope string and the scope string of each tier. */
export interface SliceScopes {
  slice: string;
  tiers: Record<BotMemoryTier, string>;
}

export function sliceScopes(workspace: string, bot: string): SliceScopes {
  return {
    slice: scopeString(botSliceScope(workspace, bot)),
    tiers: {
      episode: scopeString(botTierScope(workspace, bot, "episode")),
      pattern: scopeString(botTierScope(workspace, bot, "pattern")),
      page: scopeString(botPageScope(workspace, bot)),
    },
  };
}

/** Whether a scope string is the slice or sits under it. */
export const inBotSlice = (scopes: SliceScopes, scope: string): boolean => scope === scopes.slice || scope.startsWith(`${scopes.slice}/`);

/** The tier a scope string belongs to, or undefined for the bare slice and anything else. */
export const sliceTierOf = (scopes: SliceScopes, scope: string): BotMemoryTier | undefined =>
  (Object.keys(scopes.tiers) as BotMemoryTier[]).find((tier) => scope === scopes.tiers[tier] || scope.startsWith(`${scopes.tiers[tier]}/`));

/** `visible`: the bot may see the row. `foreign`: it sits in the bot's slice but is not the owner's alone (counted, never shown). `hidden`: anything else. */
export type RowVisibility = "visible" | "foreign" | "hidden";

/**
 * The read filter. Outside any slice only team rows are the bot's to see (access includes `staff`; the owner's own
 * `audience: "me"` rows in the workspace scope are not for a session that answers colleagues). In its slice only its own,
 * owner-private, non-page rows (the page only with `allowPage`). A row the Brain sent without access is a team row.
 */
export function rowVisibility(record: { scope: string; access?: readonly string[] }, scopes: SliceScopes, owner: string, allowPage = false): RowVisibility {
  if (!isBotScope(record.scope)) return record.access === undefined || record.access.includes("staff") ? "visible" : "hidden";
  if (!inBotSlice(scopes, record.scope)) return "hidden";
  if (sliceTierOf(scopes, record.scope) === "page" && !allowPage) return "hidden";
  return ownerOnlyAccess(record.access, owner) ? "visible" : "foreign";
}

/**
 * The links a write stores: the Brain stores a link's id as given and checks nothing, so a search hit's `cloud:`/`[route]`
 * form would make a dangling edge, and links go by the normalized id. Edges the Brain sets itself are left out.
 */
export const storedLinks = (links: readonly BrainMemoryLink[] | undefined): BrainMemoryLink[] | undefined =>
  links
    ?.filter((link) => !isServerSetLink(link))
    .map((link) => (typeof link.nodeId === "string" ? { ...link, nodeId: normalizeNodeId(link.nodeId) } : link))
    .filter((link) => link.nodeId !== "");

/**
 * How long a bot work session waits for its playbook page. A scheduled run has one turn, so a missed page means a run
 * without its playbook. The default 6 s was missed by one 5.5 s Brain list (E2E r10, 23:00Z) and by a catch-up fired
 * while the Brain was still starting (its first list took 9.9 s; Brain starts took up to 16 s). A chat session keeps the
 * 6 s default: a person waits, and its next turn asks again.
 */
export const BOT_OPENING_TIMEOUT_MS = 30_000;

