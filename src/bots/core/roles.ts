// The bot roles' tool tables and the decision for one capability call (v3 C9, r4 N5): pure, with no import that
// loads anything, so `@marshal/sdk/bots` exports them and a host engine builds its permission patterns from the same rules.
import type { BotToolRule } from "../host/plugins.js";
import type { BotRole } from "../types.js";

/** What the guards know about a bot session: its bot, its role, the capabilities its package contributes and where it may read. */
export interface BotSessionInfo {
  bot: string;
  /** From the session's `botRole` label; `work` when absent. */
  role: BotRole;
  ownCapabilities: ReadonlySet<string>;
  readRoots: readonly string[];
}

export type BotOfSession = (sessionId: string | undefined) => BotSessionInfo | undefined;

/** Capabilities every bot session may call besides its own package's (DESIGN §10 item 2). */
export const BOT_TOOLS: ReadonlySet<string> = new Set([
  "marshal.bots.state.get",
  "marshal.bots.state.put",
  "marshal.bots.state.delete",
  "marshal.bots.state.list",
  "marshal.bots.self",
  "marshal.tool.recordDecision",
  "marshal.tool.askUser",
  "marshal.tool.remember",
  "marshal.tool.recall",
  "knowledge.search",
  "knowledge.context",
  "knowledge.impact",
  "knowledge.path",
  "knowledge.schema",
]);

/** A Slack turn reads and answers; it keeps nothing and asks nothing (v3 C9). Plugins add its reply capability. */
export const CHAT_TOOLS: ReadonlySet<string> = new Set(["marshal.bots.self", "marshal.tool.recall", "knowledge.search", "knowledge.context", "knowledge.impact", "knowledge.path", "knowledge.schema"]);

/** Every base bot tool of every role: a plugin rule may not name one (it may only add capabilities). */
export const BASE_BOT_TOOLS: ReadonlySet<string> = new Set([...BOT_TOOLS, ...CHAT_TOOLS]);

/**
 * The base tools of each role; a plugin's rules add capabilities by role (v3 C9). The consolidator has only its plugin's.
 * A session's `ownCapabilities` is already narrowed to its role by the host (all of them for `work`).
 */
export const ROLE_TOOLS: Readonly<Record<BotRole, ReadonlySet<string>>> = { work: BOT_TOOLS, chat: CHAT_TOOLS, consolidator: new Set() };
/** Whether a role may call its package's own capabilities. */
export const OWN_CAPABILITIES: Readonly<Record<BotRole, boolean>> = { work: true, chat: true, consolidator: false };

export type BotCallDecision = { decision: "allow" } | { decision: "deny"; reason: string; code: string };

/** knowledge.context, impact and path answer with every memory the owner's credential reads; the host filters that answer only when the call is its own tool call (v3 r4 N5). */
const NESTED_KNOWLEDGE_REASON = "Call knowledge.context, impact and path directly (runtime_exec operation), not inside TypeScript, so their answer can be filtered.";

const deny = (reason: string, code = "bot_not_allowed"): BotCallDecision => ({ decision: "deny", reason, code });

/**
 * A Brain node id names its kind after an optional graph prefix (`cloud:memory:mem-…`, `memory:mem-…`). Targets come
 * as id strings (knowledge.path's from and to) or as `{kind, id}` objects; anything that is not a readable id is
 * treated as a memory, so an unknown shape is refused rather than let through.
 */
export function isMemoryNode(target: unknown): boolean {
  if (target === undefined) return false;
  const id = typeof target === "string" ? target : (target as { id?: unknown } | null)?.id;
  if ((target as { kind?: unknown } | null)?.kind === "code") return false;
  if (typeof id !== "string") return true;
  const segments = id.split(":");
  return segments[0] === "memory" || segments[1] === "memory";
}

/**
 * The decision for one capability call from a bot session; `undefined` input fields are treated as absent. `rules` are
 * the plugins' (capabilities outside the base role tables).
 */
export function decideBotCall(
  info: BotSessionInfo,
  name: string,
  input: Record<string, unknown>,
  rules: Readonly<Record<string, BotToolRule>> = {},
  /** `nested`: the call is made from inside a TypeScript block, where the host cannot filter its answer. */
  where: { nested?: boolean } = {},
): BotCallDecision {
  const rule = rules[name];
  if (rule) {
    if (!rule.roles.includes(info.role)) return deny(`${name} is not a tool of a ${info.role} session.`, "bot_role");
    const problem = rule.check?.(input);
    return problem ? deny(problem.reason, problem.code) : { decision: "allow" };
  }
  if (info.ownCapabilities.has(name)) {
    return OWN_CAPABILITIES[info.role] ? { decision: "allow" } : deny(`A ${info.role} session may not call its package's capabilities; ${name} is one.`, "bot_role");
  }
  if (!ROLE_TOOLS[info.role].has(name)) {
    return deny(`Bot sessions may call only their own capabilities and the bot tools of their role (${info.role}); ${name} is not one.`, BOT_TOOLS.has(name) ? "bot_role" : "bot_not_allowed");
  }
  switch (name) {
    case "marshal.tool.recordDecision":
    case "marshal.tool.askUser":
      if (input.to !== undefined) return deny("A bot may not address a route; its owner's route is chosen by the host.", "bot_route");
      return { decision: "allow" };
    case "marshal.tool.remember":
      if (input.category === "preference" || input.alwaysOn === true) {
        return deny("Bots keep facts in their slice; preferences belong to people.", "bot_preference");
      }
      if (input.appliesTo !== undefined && input.appliesTo !== "bot") return deny("A bot writes memories only to its own slice (appliesTo \"bot\").", "bot_scope");
      return { decision: "allow" };
    case "knowledge.search": {
      const kinds = input.kinds;
      if (!Array.isArray(kinds) || kinds.length === 0) {
        return deny("knowledge.search from a bot needs explicit kinds without memory (a search without kinds returns people's memories).", "bot_kinds");
      }
      if (kinds.includes("memory")) return deny("Bots read memories only through marshal.tool.recall, which keeps to their slice.", "bot_kinds");
      return { decision: "allow" };
    }
    case "knowledge.context":
    case "knowledge.impact":
      if (where.nested) return deny(NESTED_KNOWLEDGE_REASON, "bot_nested");
      if (isMemoryNode(input.target)) return deny("Bots read memories only through marshal.tool.recall.", "bot_memory_node");
      return { decision: "allow" };
    case "knowledge.path":
      if (where.nested) return deny(NESTED_KNOWLEDGE_REASON, "bot_nested");
      if (isMemoryNode(input.from) || isMemoryNode(input.to)) return deny("Bots read memories only through marshal.tool.recall.", "bot_memory_node");
      return { decision: "allow" };
    default:
      return { decision: "allow" };
  }
}
