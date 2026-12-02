import type { AutomationInput, JobRequest } from "../../automations.js";
import type { MarshalHost } from "../../host.js";
import type { SessionRecord } from "../../session-store.js";
import type { CharterRole, ProfileSurface } from "../core/charter-roles.js";
import type { BotRole, LedgerStore, RunStateStore } from "../types.js";
import type { BotsApi } from "./capabilities.js";
import type { BotsConfig } from "./config.js";
import type { LoadedBot } from "./reconcile.js";

/**
 * The bot host's one registration hook (v3 §6): a part of the host that brings its own automations, jobs, `marshal.bots.*`
 * operations, broker rules, reserved state, prompt lines and session-event handling, without editing the shared host
 * files. The memory kit (consolidation) and the Slack front are plugins; `createBotHost` lists them.
 */
export interface BotHostPlugin {
  id: string;
  /**
   * Automations this plugin adds for one bot; reconcile treats them like the bot's own (labels carry `botRole`), and a
   * unit of a paused bot is always created disabled, whatever the plugin set.
   */
  units?(bot: LoadedBot, enabled: boolean): PluginUnit[];
  /** Job handlers by job id; each call waits for the running host's context. */
  jobs?: Record<string, (request: JobRequest, context: BotHostContext) => Promise<void>>;
  /** `marshal.bots.*` operations, by capability name; a `caller: "bot"` operation's `roles` is also its broker rule. */
  operations?: Record<string, BotOperation>;
  /**
   * Broker rules for capabilities outside the base role tables that are not this plugin's operations. A rule may only
   * add a capability: one naming a base bot tool or a bot's own capability stops the host at start.
   */
  toolRules?: Record<string, BotToolRule>;
  /**
   * Agent extension packages this plugin brings (no bot lists them in `bots.json`): the host loads each package and resolves
   * its identity for automations, so a plugin unit can start one of its agents. The bot kit's consolidator is one.
   */
  agentExtensions?: readonly { identity: string; packageRoot: string }[];
  /** Run-state key prefixes no bot session may read, write or list (`host/`, `slack/`). */
  reservedStatePrefixes?: readonly string[];
  /** The bot's own capabilities a session of `role` may call (the work role always has all of them). Default none. */
  roleCapabilities?(bot: LoadedBot, role: Exclude<BotRole, "work">): readonly string[];
  /** Lines added to the bot prompt layer of a session (within its budget). */
  promptLines?(bot: LoadedBot, role: BotRole): readonly string[];
  /** A bot session went idle or failed (after its cost row is written). */
  onSessionEvent?(type: "session.idle" | "session.failed", payload: Record<string, unknown>, session: SessionRecord, context: BotHostContext): void;
  /**
   * Called once reconcile has run. A failure turns the plugin off: its units are removed, its operations answer that it
   * is not running, and each bot gets one desk gap.
   */
  /** Called once, synchronously, before the first reconcile: a plugin whose `units` read the context gets it here. */
  prepare?(context: BotHostContext): void;
  start?(context: BotHostContext): Promise<void>;
  stop?(): Promise<void> | void;
}

/** An automation a plugin declares for a bot: the reconcile unit, with its own source and signature. */
export interface PluginUnit {
  /** Not `routine:*`, `kpi:*`, `reportCard` or `budgetDaily` (the host's own sources). */
  source: string;
  triggerIndex: number;
  signature: string;
  /** Without labels: reconcile adds the bot's labels plus `botRole`. */
  input: Omit<AutomationInput, "labels">;
  /** A v3 role, or (for a charter bot's unit) a charter role; reconcile writes it into the `botRole` label. */
  role: BotRole | CharterRole;
  /** Extra labels for the unit's automation and its sessions (a tier3 routine's `charterTask`). */
  labels?: Record<string, string>;
}

/** What a plugin sees of the running host. */
export interface BotHostContext {
  readonly host: MarshalHost;
  readonly bots: ReadonlyMap<string, LoadedBot & { outDir: string; stateDir: string }>;
  readonly config: BotsConfig;
  readonly ledger: LedgerStore;
  readonly runState: RunStateStore;
  /** The owner operations (pause and resume record `by`, e.g. the Slack owner's email). */
  readonly api: BotsApi;
  readonly hostId: string;
  now(): Date;
  log(line: string): void;
  /** A desk gap on the bot's own route; undefined when it could not be written. */
  gap(bot: string, text: string): Promise<{ id: string } | undefined>;
  session(id: string | undefined): SessionRecord | undefined;
  botOfSession(id: string | undefined): string | undefined;
  roleOfSession(id: string | undefined): BotRole | undefined;
  isPaused(bot: string): boolean;
  /** The owner's playbook switch, live (`bots memory <bot> playbook on|off`): sets the bot's `memory.playbook` and reconciles, so its consolidation units are added or removed and its sessions stop or start seeing the page. */
  setPlaybook?(bot: string, enabled: boolean): Promise<void>;
  /** True while the Brain's signed-in person is not the bot's owner (r4 N9.2); a plugin job skips its memory writes then. The host wires it (the bot host's owner-mismatch set). */
  memoryWritesBlocked?(bot: string): boolean;
  /** Re-reads a charter bot's live definition (KPIs, soul) from the store and reconciles its automations (after an owner's click). */
  reloadCharter?(bot: string): Promise<void>;
  /** Reconciles every bot's automations with what is declared (a routine was added, changed or removed). */
  reconcile?(): Promise<void>;
  /** M5.1: true while the bot's breaker is tripped (its routine units are off). */
  breakerHeld?(bot: string): boolean;
  /** The loop breaker (M5.1): whether a new session may start now; the owner's start is never held. */
  startsAllowed?(bot: string, isOwner: boolean): { ok: true } | { ok: false; reason: string };
  /** A charter bot's resolved profile (its capabilities with their risk), or undefined. */
  profileOf?(bot: string): ProfileSurface | undefined;
}

type Json = Record<string, unknown>;

/** A `marshal.bots.*` operation a plugin contributes. `bot` callers act only for their own bot and only in `roles`. */
export interface BotOperation {
  title: string;
  description: string;
  caller: "owner" | "bot";
  risk: "low" | "medium";
  input: Json;
  output: Json;
  /** For `caller: "bot"`: the roles that may call it; also the broker rule. Required for bot operations. */
  roles?: readonly BotRole[];
  /** v4: the charter roles that may call it (a charter bot's session is checked against these, not `roles`). */
  charterRoles?: readonly string[];
  /** For `caller: "bot"`: a broker check on the input. */
  check?(input: Record<string, unknown>): { reason: string; code: string } | undefined;
  /**
   * It writes to the Brain as the caller, so it must not run while the Brain's signed-in person is not the bot's owner
   * (r4 N9.2). This flag only records that; the broker and provider deny for it (`pluginMemoryWriters`) lands with the Slack
   * front's PR (#201), and until then a plugin job checks `BotHostContext.memoryWritesBlocked` itself.
   */
  writesMemory?: true;
  /** An owner operation's `bot`, when given, names a bot of this host (the host checks it before `run`). */
  run(call: { bot?: string; sessionId?: string; by: string; input: Json }, context: BotHostContext): Promise<Json>;
}

/** A broker rule: the roles that may call the capability, and an optional check on its input. */
export interface BotToolRule {
  roles: readonly BotRole[];
  check?(input: Record<string, unknown>): { reason: string; code: string } | undefined;
  /** As {@link BotOperation.writesMemory}. */
  writesMemory?: true;
}

/** Sources the host itself uses; a plugin unit may not take one. */
export const HOST_UNIT_SOURCES = /^(routine:|kpi:)|^(reportCard|budgetDaily)$/;
/** Every plugin operation lives in the bots provider's namespace. */
export const PLUGIN_OPERATION_PREFIX = "marshal.bots.";

/** Merges plugin maps; a name two plugins both declare is a programming error. */
export function mergePluginMaps<T>(plugins: readonly BotHostPlugin[], pick: (plugin: BotHostPlugin) => Record<string, T> | undefined): Record<string, T> {
  const merged: Record<string, T> = {};
  const owner: Record<string, string> = {};
  for (const plugin of plugins) {
    for (const [name, value] of Object.entries(pick(plugin) ?? {})) {
      if (name in merged) throw new Error(`Bot host plugins ${owner[name]} and ${plugin.id} both declare ${name}.`);
      merged[name] = value;
      owner[name] = plugin.id;
    }
  }
  return merged;
}

/**
 * Every broker rule of the plugins: their `toolRules` plus one per `caller: "bot"` operation (from its `roles` and
 * `check`). Refuses a rule that would replace a base tool (`baseTools`) or a bot's own capability (`ownCapabilities`), an
 * operation outside `marshal.bots.`, and a bot operation without roles.
 */
export function pluginToolRules(plugins: readonly BotHostPlugin[], baseTools: ReadonlySet<string>, ownCapabilities: ReadonlySet<string>): Record<string, BotToolRule> {
  const rules = mergePluginMaps(plugins, (plugin) => {
    const derived: Record<string, BotToolRule> = { ...(plugin.toolRules ?? {}) };
    for (const [name, operation] of Object.entries(plugin.operations ?? {})) {
      if (!name.startsWith(PLUGIN_OPERATION_PREFIX)) throw new Error(`Bot host plugin ${plugin.id}: operation ${name} must start with ${PLUGIN_OPERATION_PREFIX}.`);
      if (name in derived) throw new Error(`Bot host plugin ${plugin.id}: ${name} is both an operation and a tool rule; an operation's roles are its rule.`);
      if (operation.caller !== "bot") continue;
      if (!operation.roles?.length) throw new Error(`Bot host plugin ${plugin.id}: bot operation ${name} must name its roles.`);
      derived[name] = { roles: operation.roles, ...(operation.check ? { check: operation.check } : {}), ...(operation.writesMemory ? { writesMemory: true as const } : {}) };
    }
    return derived;
  });
  for (const name of Object.keys(rules)) {
    if (baseTools.has(name) || ownCapabilities.has(name)) throw new Error(`A bot host plugin rule may only add a capability; ${name} is a base bot tool or a bot's own capability.`);
  }
  return rules;
}

/** The capabilities of the plugins that write to the Brain as the caller: flagged operations (any caller) and flagged tool rules. */
export function pluginMemoryWriters(plugins: readonly BotHostPlugin[]): ReadonlySet<string> {
  const names = new Set<string>();
  for (const plugin of plugins) {
    for (const [name, operation] of Object.entries(plugin.operations ?? {})) if (operation.writesMemory) names.add(name);
    for (const [name, rule] of Object.entries(plugin.toolRules ?? {})) if (rule.writesMemory) names.add(name);
  }
  return names;
}
