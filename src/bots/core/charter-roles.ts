// The v4 role tables (DESIGN-v4 §4): what a charter bot's session may call, per role. Pure and portable, like `roles.ts`;
// v3 package bots keep `ROLE_TOOLS` there. Each role has one explicit table: its host tools by name, plus a filter over the
// profile surface (the capabilities the profile's extensions contribute).
//
// Native tools, on the SDK host: every role gets only Read, Grep and Glob under the bot's roots (host/guards.ts refuses the
// rest, since nothing here confines a shell). zyg-agents' rule (§4) is the engine's, enforced at V5: Bash only inside the
// agent-user sandbox, Edit and Write only when the profile says `repoWrite: true`.
import { BASE_BOT_TOOLS, decideBotCall, type BotSessionInfo } from "./roles.js";

export const CHARTER_ROLES = ["composer", "worker", "routine-tier1", "routine-tier2", "routine-tier3", "kpi", "consolidator"] as const;
export type CharterRole = (typeof CHARTER_ROLES)[number];

/** The label that tells the guards a session is a charter bot's, and which role. */
export const CHARTER_ROLE_LABEL = "charterRole";
/** A tier3 routine's session carries the capabilities its task names (comma separated); V4's routines set it. */
export const CHARTER_TASK_LABEL = "charterTask";

/** The v3 role a charter role counts as for the memory slice's write tiers (composer and workers write episodes; a kpi measurement writes nothing). */
export const CHARTER_ROLE_ASBOT: Readonly<Record<CharterRole, "work" | "chat" | "consolidator">> = {
  composer: "work",
  worker: "work",
  "routine-tier1": "work",
  "routine-tier2": "work",
  "routine-tier3": "work",
  kpi: "chat",
  consolidator: "consolidator",
};

/** The role with empty tables, for a charter bot's session that has no charter role: every call is refused. */
export const DENY_ALL_ROLE: CharterRole = "consolidator";

/**
 * The charter role a session is checked as: undefined for the consolidator (v3's tables and the kit's operations apply
 * unchanged, DESIGN-v4 §3) and for a bot that is not a charter bot; the deny-all role for a charter bot's session whose
 * label is missing or unknown, so a wrong label can never widen a table.
 */
export function charterRoleFor(isCharterBot: boolean, label: string | undefined): CharterRole | undefined {
  if (!isCharterBot || label === "consolidator") return undefined;
  return isCharterRole(label) ? label : DENY_ALL_ROLE;
}

export const isCharterRole = (value: unknown): value is CharterRole => (CHARTER_ROLES as readonly string[]).includes(value as string);

const STATE = ["marshal.bots.state.get", "marshal.bots.state.put", "marshal.bots.state.delete", "marshal.bots.state.list"] as const;
const BRAIN_READS = ["marshal.tool.recall", "knowledge.search", "knowledge.context", "knowledge.impact", "knowledge.path", "knowledge.schema"] as const;

/**
 * Host tools by name; an entry ending in `.*` is a family. `routines.*`, `workers.*`, `kpis.propose`, `soul.*` and the result
 * flag are built in V4: here they are names only, so a V4 host tool is allowed for its role the day it exists and for no other.
 */
export const CHARTER_HOST_TOOLS: Readonly<Record<CharterRole, readonly string[]>> = {
  composer: [
    "marshal.bots.self",
    "marshal.bots.slack.reply",
    "marshal.bots.channel.post",
    "marshal.bots.routines.*",
    "marshal.bots.workers.*",
    "marshal.bots.kpis.propose",
    "marshal.bots.soul.*",
    "marshal.bots.replycap.propose",
    "marshal.tool.remember",
    ...STATE,
    ...BRAIN_READS,
  ],
  worker: ["marshal.bots.self", "marshal.bots.soul.get", "marshal.tool.remember", "marshal.tool.recordDecision", ...STATE, ...BRAIN_READS],
  "routine-tier1": ["marshal.bots.self", "marshal.bots.soul.get", "marshal.bots.kpis.report", "marshal.tool.remember", "marshal.tool.recordDecision", ...STATE, ...BRAIN_READS],
  "routine-tier2": ["marshal.bots.self", "marshal.bots.soul.get", "marshal.bots.kpis.report", "marshal.tool.remember", "marshal.tool.recordDecision", ...STATE, ...BRAIN_READS],
  "routine-tier3": ["marshal.bots.self", "marshal.bots.soul.get", "marshal.bots.result.flag", ...STATE],
  kpi: ["marshal.bots.soul.get"],
  consolidator: [],
};

/** How a role's profile-surface filter reads. */
export const CHARTER_SURFACE: Readonly<Record<CharterRole, "composerCapabilities" | "full" | "task" | "low-reads" | "none">> = {
  composer: "composerCapabilities",
  worker: "full",
  "routine-tier1": "full",
  "routine-tier2": "full",
  "routine-tier3": "task",
  kpi: "low-reads",
  consolidator: "none",
};

/** Refused for every bot session, whatever its table says (§4). */
export const NEVER_SERVED: ReadonlySet<string> = new Set([
  "marshal.tool.createAutomation",
  "marshal.tool.updateAutomation",
  "marshal.tool.deleteAutomation",
  "marshal.tool.runAutomationNow",
  "marshal.tool.forget",
  "marshal.tool.messageSession",
  "marshal.tool.startLane",
  "marshal.tool.updateSettings",
  "marshal.tool.goalSet",
  "marshal.bots.pause",
  "marshal.bots.resume",
  "marshal.bots.runNow",
  // Host tools that reach outside the bot; a profile that lists a host-tools extension must not serve them either.
  "marshal.tool.messageSubagent",
  "marshal.tool.messageForks",
  "marshal.tool.messageParent",
  "marshal.tool.goalUpdateContext",
  "marshal.tool.goalProposeTransition",
  "marshal.tool.requestPermissionEscalation",
  "marshal.tool.sendNotification",
  "marshal.tool.createSkill",
  "marshal.tool.registerWorkspace",
  "memory.create",
]);

export type CapabilityRisk = "low" | "medium" | "high";

/** One profile as the host resolved it: the surface (every capability of its extensions) with each one's risk. */
export interface ProfileSurface {
  id: string;
  capabilities: ReadonlyMap<string, CapabilityRisk>;
  composerCapabilities: ReadonlySet<string>;
}

/** Where a composer session is: the key of its conversation and whether it is the owner's (n10). */
export interface ConversationInfo {
  key: string;
  owner: boolean;
}

export interface CharterSessionInfo {
  bot: string;
  role: CharterRole;
  profile: ProfileSurface;
  /** Tier3: the capabilities the routine's task names. */
  taskCapabilities?: ReadonlySet<string>;
  /** Composer: its conversation. A composer without one (the channel session) counts as not the owner's. */
  conversation?: ConversationInfo;
  readRoots: readonly string[];
  /** A dry test fire of a routine: it reads and answers, and writes nothing (M2.2). */
  dryRun?: boolean;
}

/** What a dry run may not do: every call that writes or delivers. */
const DRY_RUN_WRITES = new Set(["marshal.tool.remember", "marshal.tool.recordDecision", "marshal.bots.state.put", "marshal.bots.state.delete", "marshal.bots.kpis.report", "marshal.bots.channel.post", "marshal.bots.slack.reply", "marshal.bots.result.flag"]);

/** A composer's named capabilities must all exist on the profile and be `low` risk (n1); the reasons, empty when fine. */
export function composerCapabilityProblems(profile: { id: string; capabilities: ReadonlyMap<string, CapabilityRisk>; composerCapabilities: Iterable<string> }): string[] {
  const problems: string[] = [];
  for (const name of profile.composerCapabilities) {
    const risk = profile.capabilities.get(name);
    if (risk === undefined) problems.push(`profile ${profile.id}: composerCapabilities names ${name}, which its extensions do not contribute.`);
    else if (risk !== "low") problems.push(`profile ${profile.id}: composerCapabilities names ${name}, whose risk is ${risk}; only low-risk capabilities may be a composer's.`);
  }
  return problems;
}

const hostToolMatches = (entries: readonly string[], name: string): boolean => entries.some((entry) => (entry.endsWith(".*") ? name.startsWith(entry.slice(0, -1)) : entry === name));

const deny = (reason: string, code: string) => ({ decision: "deny" as const, reason, code });
type Decision = ReturnType<typeof decideBotCall>;

const WRITES_MEMORY_OR_STATE = new Set(["marshal.tool.remember", "marshal.bots.state.put", "marshal.bots.state.delete"]);

/** n10: a composer writes memory and state only in the owner's conversations; elsewhere the write is refused. */
export function composerWriteAllowed(info: Pick<CharterSessionInfo, "role" | "conversation">, name: string): boolean {
  if (info.role !== "composer" || !WRITES_MEMORY_OR_STATE.has(name)) return true;
  return info.conversation?.owner === true;
}

/**
 * The decision for one capability call from a charter bot's session. Order: the never-served list, another bot's reach, the
 * role's host tools (with `decideBotCall`'s argument checks, kept for every role), then the profile surface filtered by role.
 */
export function decideCharterCall(info: CharterSessionInfo, name: string, input: Record<string, unknown> = {}, where: { nested?: boolean } = {}): Decision {
  if (NEVER_SERVED.has(name)) return deny(`${name} is never served to a bot session.`, "bot_never_served");
  if (info.dryRun && DRY_RUN_WRITES.has(name)) return deny("A dry test run writes and delivers nothing.", "bot_dry_run");
  if (name.startsWith("marshal.bots.") && typeof input.bot === "string" && input.bot !== info.bot) return deny("A bot reaches only its own state and slice.", "bot_other_bot");
  if (name.startsWith("marshal.bots.state.")) {
    for (const field of ["key", "prefix"] as const) {
      const value = input[field];
      if (typeof value === "string" && /^\/*host(\/|$)/.test(value.trim())) return deny("The host's own store (host/) is not session state.", "bot_host_store");
    }
  }
  if (hostToolMatches(CHARTER_HOST_TOOLS[info.role], name)) {
    if (!composerWriteAllowed(info, name)) return deny("A composer writes memory and state only in its owner's conversations.", "bot_not_owner_conversation");
    // The v3 argument checks (remember scope and category, knowledge kinds, nested knowledge calls) are the same for every role.
    if (!BASE_BOT_TOOLS.has(name)) return { decision: "allow" };
    const synthetic: BotSessionInfo = { bot: info.bot, role: "work", ownCapabilities: new Set(), readRoots: info.readRoots };
    return decideBotCall(synthetic, name, input, {}, where);
  }
  const risk = info.profile.capabilities.get(name);
  if (risk === undefined) return deny(`${name} is not a tool of a ${info.role} session of this bot.`, "bot_not_allowed");
  switch (CHARTER_SURFACE[info.role]) {
    case "full":
      return { decision: "allow" };
    case "composerCapabilities":
      return info.profile.composerCapabilities.has(name) && risk === "low" ? { decision: "allow" } : deny(`${name} is not one of this bot's composer capabilities.`, "bot_role");
    case "task":
      return info.taskCapabilities?.has(name) ? { decision: "allow" } : deny(`${name} is not named by this routine's task.`, "bot_role");
    case "low-reads":
      return risk === "low" ? { decision: "allow" } : deny(`A kpi measurement may call only low-risk capabilities; ${name} is ${risk}.`, "bot_role");
    default:
      return deny(`A ${info.role} session calls no profile capability.`, "bot_role");
  }
}

/** Native tools on the SDK host: the three read tools, under the bot's roots (the path check is the guards'). Everything else is refused. */
export const SDK_NATIVE_TOOLS: ReadonlySet<string> = new Set(["Read", "Grep", "Glob"]);

/** §4's native column: only workers and tier1/tier2 routines read files. The composer (the role that reads other people's Slack text), tier3 and kpi get none. */
export const NATIVE_READ_ROLES: ReadonlySet<CharterRole> = new Set(["worker", "routine-tier1", "routine-tier2"]);

export function decideNativeTool(tool: string, role: CharterRole): Decision {
  if (!NATIVE_READ_ROLES.has(role)) return deny(`A ${role} session has no native tools.`, "bot_native_tool");
  return SDK_NATIVE_TOOLS.has(tool) ? { decision: "allow" } : deny(`${tool} is not available to a bot session on this host (no sandbox).`, "bot_native_tool");
}

/** The roots a charter session's native reads may reach: none for a role without native tools, which the v3 handlers then refuse. */
export const charterReadRoots = (role: CharterRole, roots: readonly string[]): readonly string[] => (NATIVE_READ_ROLES.has(role) ? roots : []);

/** `slack.reply`'s default length cap per bot; only the owner raises it (m12). */
export const REPLY_CAP_DEFAULT = 700;
export const REPLY_CAP_MAX = 3_000;
export const replyCapOf = (override: number | undefined): number => (override !== undefined && Number.isInteger(override) && override > 0 ? Math.min(override, REPLY_CAP_MAX) : REPLY_CAP_DEFAULT);

/** Session keys (M1): one composer session per conversation. */
export type ConversationRef = { kind: "dm"; user: string } | { kind: "thread"; channel: string; threadTs: string } | { kind: "channel" };

export function conversationKey(ref: ConversationRef): string {
  if (ref.kind === "dm") return `dm:${ref.user}`;
  if (ref.kind === "thread") return `slack:${ref.channel}:${ref.threadTs}`;
  return "channel";
}

/**
 * Where a worker or routine result goes: the session that asked, else the `channel` session when the result is flagged.
 * A quiet result goes nowhere: it is a ledger row only (silence is success).
 */
export function resultTarget(input: { askedBy?: string; flagged: boolean }): string | undefined {
  if (input.askedBy) return input.askedBy;
  return input.flagged ? "channel" : undefined;
}
