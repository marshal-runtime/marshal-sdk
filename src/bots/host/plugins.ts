import type { AutomationInput, JobRequest } from "../../automations.js";
import type { MarshalHost } from "../../host.js";
import type { SessionRecord } from "../../session-store.js";
import type { BotRole, LedgerStore, RunStateStore } from "../types.js";
import type { BotsConfig } from "./config.js";
import type { LoadedBot } from "./reconcile.js";

/**
 * The bot host's one registration hook (v3 §6): a part of the host that brings its own automations, jobs, `marshal.bots.*`
 * operations, broker rules and reserved state prefixes, without editing the shared host files. The memory kit
 * (consolidation) and the Slack front are plugins; `createBotHost` lists them.
 */
export interface BotHostPlugin {
  id: string;
  /** Automations this plugin adds for one bot; reconcile treats them like the bot's own (labels carry `botRole`). */
  units?(bot: LoadedBot, enabled: boolean): PluginUnit[];
  /** Job handlers by job id; each call gets the running host's context. */
  jobs?: Record<string, (request: JobRequest, context: BotHostContext) => Promise<void>>;
  /** `marshal.bots.*` operations, by capability name. */
  operations?: Record<string, BotOperation>;
  /** Broker rules for capabilities outside the base role tables, by capability name. */
  toolRules?: Record<string, BotToolRule>;
  /** Run-state key prefixes no bot session may read, write or list (`host/`, `slack/`). */
  reservedStatePrefixes?: readonly string[];
  /** Called once reconcile has run; a failure is logged and leaves the plugin off. */
  start?(context: BotHostContext): Promise<void>;
  stop?(): Promise<void>;
}

/** An automation a plugin declares for a bot: the reconcile unit, with its own source and signature. */
export interface PluginUnit {
  source: string;
  triggerIndex: number;
  signature: string;
  /** Without labels: reconcile adds the bot's labels plus `botRole`. */
  input: Omit<AutomationInput, "labels">;
  role: BotRole;
}

/** What a plugin sees of the running host. */
export interface BotHostContext {
  readonly host: MarshalHost;
  readonly bots: ReadonlyMap<string, LoadedBot & { outDir: string; stateDir: string }>;
  readonly config: BotsConfig;
  readonly ledger: LedgerStore;
  readonly runState: RunStateStore;
  readonly hostId: string;
  now(): Date;
  log(line: string): void;
  /** A desk gap on the bot's own route; undefined when it could not be written. */
  gap(bot: string, text: string): Promise<{ id: string } | undefined>;
  session(id: string | undefined): SessionRecord | undefined;
  botOfSession(id: string | undefined): string | undefined;
  roleOfSession(id: string | undefined): BotRole | undefined;
  isPaused(bot: string): boolean;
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
  /** For `caller: "bot"`: the roles that may call it (default every role). */
  roles?: readonly BotRole[];
  run(call: { bot?: string; sessionId?: string; by: string; input: Json }, context: BotHostContext): Promise<Json>;
}

/** A broker rule: the roles that may call the capability, and an optional check on its input. */
export interface BotToolRule {
  roles: readonly BotRole[];
  check?(input: Record<string, unknown>): { reason: string; code: string } | undefined;
}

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
