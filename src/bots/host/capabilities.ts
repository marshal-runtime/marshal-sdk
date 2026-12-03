import { RUNTIME_PROTOCOL_VERSION, type CapabilityProvider, type InvocationContext } from "@marshal/runtime";

import { callerSessionId } from "../../agent-provider.js";
import type { BotRole, LedgerRow } from "../types.js";
import type { BotHostContext, BotOperation } from "./plugins.js";

const VERSION = "1.0.0";
const STATE_KEY = "^[a-z0-9][a-z0-9._/-]{0,127}$";
/** Keys under this prefix belong to the bot's extension (written through its configuration's stateDir); bot sessions only read them. */
export const EXTENSION_STATE_PREFIX = "ext/";

/**
 * Why a state key (or a list prefix) is refused, or undefined. Every segment must be a plain name: an empty, `.` or
 * `..` segment could leave the bot's state folder for the host's own state (automations, sessions).
 */
export function stateKeyProblem(key: string, use: "read" | "write" | "prefix", reserved: readonly string[] = []): string | undefined {
  const trimmed = use === "prefix" ? key.replace(/\/+$/, "") : key;
  if (use === "prefix" && trimmed === "") return undefined;
  // A reserved prefix (a plugin's host-only state) is out of reach for read, write and listing alike.
  const hit = reserved.find((prefix) => `${trimmed}/`.startsWith(prefix.endsWith("/") ? prefix : `${prefix}/`));
  if (hit) return `keys under ${hit} belong to the bot host; a bot session cannot use them`;
  if (!new RegExp(STATE_KEY).test(trimmed)) return `state key "${key}" must match ${STATE_KEY}`;
  if (trimmed.split("/").some((segment) => segment === "" || segment === "." || segment === "..")) return `state key "${key}" has an empty, "." or ".." segment`;
  if (use === "write" && `${trimmed}/`.startsWith(EXTENSION_STATE_PREFIX)) return `keys under ${EXTENSION_STATE_PREFIX} are written by the bot's extension; a bot session only reads them`;
  return undefined;
}

/** What the capabilities need from the bot host; kept narrow so the provider is testable alone. */
export interface BotsApi {
  /** The bot of a calling session (its `bot` label), or undefined for the host, the CLI and link clients. */
  botOfSession(sessionId: string | undefined): string | undefined;
  list(): Promise<Record<string, unknown>[]>;
  self(bot: string): Promise<Record<string, unknown>>;
  history(bot: string, query: { since?: string; until?: string; kinds?: LedgerRow["kind"][]; limit: number }): Promise<LedgerRow[]>;
  reportCard(bot: string, days: number): Promise<{ markdown: string; data: unknown }>;
  pause(bot: string, by: string): Promise<{ bot: string; paused: boolean }>;
  resume(bot: string, by: string): Promise<{ bot: string; paused: boolean }>;
  /**
   * Runs one of the bot's routines, or one of its host jobs (`kpi:<id>`, `reportCard`, `budgetDaily`), now; refused
   * while the bot is paused (Fable r2 M8).
   */
  runNow(bot: string, target: { routine: string } | { job: string }): Promise<{ sessionIds: string[]; job?: string }>;
  state: {
    get(bot: string, key: string): Promise<unknown>;
    put(bot: string, key: string, value: unknown): Promise<void>;
    delete(bot: string, key: string): Promise<void>;
    list(bot: string, prefix?: string): Promise<string[]>;
  };
}

type Caller = "owner" | "bot";
type Json = Record<string, unknown>;

const result = (properties: Json): Json => ({
  type: "object",
  additionalProperties: false,
  required: ["success"],
  properties: { success: { type: "boolean" }, error: { type: "string" }, ...properties },
});
const BOT = { type: "string", minLength: 1, maxLength: 64 };
const input = (properties: Json, required: string[] = []): Json => ({ type: "object", additionalProperties: false, properties, ...(required.length ? { required } : {}) });

const OPERATIONS: Record<string, { title: string; description: string; caller: Caller; risk: "low" | "medium"; input: Json; output: Json }> = {
  "marshal.bots.list": {
    title: "List bots",
    description: "The bots on this host: owner, package, valid or not, paused, month-to-date spend against budget and the accountable KPI. Host and owner only.",
    caller: "owner",
    risk: "low",
    input: input({}),
    output: result({ bots: { type: "array", items: { type: "object" } } }),
  },
  "marshal.bots.history": {
    title: "A bot's ledger",
    description: "Ledger rows of one bot (fires, runs, costs, KPIs, budget notices, pauses), newest per id. Host and owner only.",
    caller: "owner",
    risk: "low",
    input: input(
      {
        bot: BOT,
        since: { type: "string" },
        until: { type: "string" },
        kinds: { type: "array", items: { type: "string", enum: ["fire", "run", "cost", "kpi", "budget", "control"] } },
        limit: { type: "integer", minimum: 1, maximum: 500 },
      },
      ["bot"],
    ),
    output: result({ rows: { type: "array", items: { type: "object" } } }),
  },
  "marshal.bots.reportCard": {
    title: "A bot's report card",
    description: "The bot's report card from its ledger: KPIs, runs, cost, month-to-date against budget. Host and owner only.",
    caller: "owner",
    risk: "low",
    input: input({ bot: BOT, days: { type: "integer", minimum: 1, maximum: 60 } }, ["bot"]),
    output: result({ markdown: { type: "string" }, data: { type: "object" } }),
  },
  "marshal.bots.pause": {
    title: "Pause a bot",
    description: "The owner's switch: no schedule, event or after fire of the bot starts until it is resumed. A run already going finishes. Host and owner only.",
    caller: "owner",
    risk: "medium",
    input: input({ bot: BOT }, ["bot"]),
    output: result({ bot: { type: "string" }, paused: { type: "boolean" } }),
  },
  "marshal.bots.resume": {
    title: "Resume a bot",
    description: "Turns a paused bot's automations back on. Host and owner only.",
    caller: "owner",
    risk: "medium",
    input: input({ bot: BOT }, ["bot"]),
    output: result({ bot: { type: "string" }, paused: { type: "boolean" } }),
  },
  "marshal.bots.runNow": {
    title: "Run a bot routine or job now",
    description:
      "Starts one of the bot's routines now (its first trigger's automation; answers the session id), or runs one of its host jobs to the end (job: kpi:<id>, reportCard, budgetDaily or a plugin job such as consolidate; a job answers its automation id and no session, and fails when the job fails). Give exactly one of routine and job. Refused while the bot is paused. Host and owner only.",
    caller: "owner",
    risk: "medium",
    input: input({ bot: BOT, routine: { type: "string", minLength: 1, maxLength: 64 }, job: { type: "string", pattern: "^(kpi:[a-z0-9][a-z0-9_.-]{0,63}|[a-z][a-zA-Z0-9]{0,63})$" } }, ["bot"]),
    output: result({ sessionIds: { type: "array", items: { type: "string" } }, job: { type: "string" } }),
  },
  "marshal.bots.self": {
    title: "This bot's standing",
    description: "For a bot session: which bot it is, its month-to-date spend (API-equivalent) against budget and its accountable KPI.",
    caller: "bot",
    risk: "low",
    input: input({}),
    output: result({ bot: { type: "string" }, monthToDateUsd: { type: "number" }, budgetUsd: { type: "number" }, costUnknownTurns: { type: "number" }, accountableKpi: { type: "object" } }),
  },
  "marshal.bots.state.get": {
    title: "Read bot state",
    description: "Reads one key of this bot's run state, shared by all its agents.",
    caller: "bot",
    risk: "low",
    input: input({ key: { type: "string", pattern: STATE_KEY } }, ["key"]),
    output: result({ value: {} }),
  },
  "marshal.bots.state.put": {
    title: "Write bot state",
    description: "Writes one key of this bot's run state at once (atomic per key, at most 256 KiB).",
    caller: "bot",
    risk: "low",
    input: input({ key: { type: "string", pattern: STATE_KEY }, value: {} }, ["key", "value"]),
    output: result({}),
  },
  "marshal.bots.state.delete": {
    title: "Delete bot state",
    description: "Deletes one key of this bot's run state.",
    caller: "bot",
    risk: "low",
    input: input({ key: { type: "string", pattern: STATE_KEY } }, ["key"]),
    output: result({}),
  },
  "marshal.bots.state.list": {
    title: "List bot state",
    description: "Lists this bot's state keys, optionally under a prefix.",
    caller: "bot",
    risk: "low",
    input: input({ prefix: { type: "string", maxLength: 129 } }),
    output: result({ keys: { type: "array", items: { type: "string" } } }),
  },
};

/**
 * DESIGN C2: `marshal.bots.*`. Owner operations refuse bot sessions; bot operations act only for the caller's own bot.
 * `extra`: the plugins' operations; `reserved`: their host-only state prefixes; `roleOf`: a calling session's role.
 */
export function createBotsProvider(
  api: BotsApi,
  extra: Readonly<Record<string, BotOperation>> = {},
  options: {
    reserved?: readonly string[];
    roleOf?: (sessionId: string | undefined) => BotRole | undefined;
    /** v4: the charter role of a charter bot's session; such a session is checked against an operation's `charterRoles`. */
    charterRoleOf?: (sessionId: string | undefined) => string | undefined;
    /** The running host's context, once it exists (a call before then waits). */
    context?: () => Promise<BotHostContext>;
    /** Whether a bot of this host has that id (an owner operation's `bot` is checked before `run`). */
    hasBot?: (bot: string) => boolean;
    /** Why a plugin operation is off (its plugin failed to start), or undefined. */
    offline?: (name: string) => string | undefined;
    /**
     * Whether a bot's memory writes are off (r4 N9.2: the Brain caller is not its owner); with no bot, whether any bot's
     * are. A `writesMemory` plugin operation is refused for it, whoever calls (an owner or host call never meets the broker).
     */
    memoryBlocked?: (bot?: string) => boolean;
  } = {},
): CapabilityProvider {
  for (const name of Object.keys(extra)) {
    if (name in OPERATIONS) throw new Error(`Plugin operation ${name} repeats a built-in one.`);
    if (!name.startsWith("marshal.bots.")) throw new Error(`Plugin operation ${name} must start with marshal.bots.`);
  }
  const reserved = options.reserved ?? [];
  const all: Record<string, { title: string; description: string; risk: "low" | "medium"; input: Json; output: Json }> = { ...OPERATIONS, ...extra };
  const descriptors = Object.entries(all).map(([name, spec]) => ({
    protocolVersion: RUNTIME_PROTOCOL_VERSION,
    name,
    version: VERSION,
    title: spec.title,
    description: spec.description,
    tags: ["marshal", "bots"],
    inputSchema: spec.input,
    outputSchema: spec.output,
    permissions: [{ permission: name, risk: spec.risk }],
  }));
  const byName = new Map(descriptors.map((descriptor) => [descriptor.name, descriptor]));
  return {
    id: "marshal.bots",
    version: VERSION,
    list: () => descriptors,
    get: (name: string) => byName.get(name),
    invoke: async (name: string, value: unknown, context: InvocationContext) => {
      const plugin = extra[name];
      const spec = OPERATIONS[name] ?? plugin;
      if (!spec) throw Object.assign(new Error(`Unknown capability ${name}.`), { code: "not-found" });
      const given = (value && typeof value === "object" && !Array.isArray(value) ? value : {}) as Json;
      const caller = callerSessionId(context);
      const callerBot = api.botOfSession(caller);
      try {
        if (plugin) {
          const off = options.offline?.(name);
          if (off) return { output: { success: false, error: off } };
          if (!options.context) throw new Error(`${name} needs the running bot host.`);
          const target = plugin.caller === "owner" ? (typeof given.bot === "string" ? given.bot : undefined) : (callerBot ?? undefined);
          if (plugin.writesMemory && options.memoryBlocked?.(target)) {
            return { output: { success: false, code: "bot_owner_mismatch", error: `${name} writes memory, and ${target ? `${target}'s` : "a bot's"} memory writes are off: the Brain's signed-in person is not the bot's owner.` } };
          }
          if (plugin.caller === "owner") {
            if (callerBot) return { output: { success: false, error: `${name} is for the host and the bot's owner, not for bot sessions.` } };
            if (given.bot !== undefined && (typeof given.bot !== "string" || !(options.hasBot?.(given.bot) ?? false))) throw new Error(`No bot ${String(given.bot)} on this host.`);
            const hostContext = await options.context();
            return { output: { success: true, ...(await plugin.run({ ...(typeof given.bot === "string" ? { bot: given.bot } : {}), ...(caller ? { sessionId: caller } : {}), by: caller ?? "host", input: given }, hostContext)) } };
          }
          if (!callerBot) return { output: { success: false, error: `${name} is for bot sessions only; this caller carries no bot label.` } };
          const charterRole = options.charterRoleOf?.(caller);
          if (charterRole !== undefined) {
            if (!plugin.charterRoles?.includes(charterRole)) return { output: { success: false, error: `${name} is not for a ${charterRole} session.` } };
          } else {
            const role = options.roleOf?.(caller) ?? "work";
            if (!plugin.roles?.includes(role)) return { output: { success: false, error: `${name} is not for a ${role} session.` } };
          }
          const hostContext = await options.context();
          return { output: { success: true, ...(await plugin.run({ bot: callerBot, ...(caller ? { sessionId: caller } : {}), by: caller ?? callerBot, input: given }, hostContext)) } };
        }
        if (spec.caller === "owner") {
          if (callerBot) return { output: { success: false, error: `${name} is for the host and the bot's owner, not for bot sessions.` } };
          return { output: { success: true, ...(await owner(api, name, given, caller ?? "host")) } };
        }
        if (!callerBot) return { output: { success: false, error: `${name} is for bot sessions only; this caller carries no bot label.` } };
        return { output: { success: true, ...(await own(api, name, given, callerBot, reserved)) } };
      } catch (error) {
        return { output: { success: false, error: error instanceof Error ? error.message : String(error) } };
      }
    },
  } as unknown as CapabilityProvider;
}

async function owner(api: BotsApi, name: string, given: Json, by: string): Promise<Json> {
  const bot = String(given.bot ?? "");
  switch (name) {
    case "marshal.bots.list":
      return { bots: await api.list() };
    case "marshal.bots.history":
      return {
        rows: await api.history(bot, {
          ...(typeof given.since === "string" ? { since: given.since } : {}),
          ...(typeof given.until === "string" ? { until: given.until } : {}),
          ...(Array.isArray(given.kinds) ? { kinds: given.kinds as LedgerRow["kind"][] } : {}),
          limit: Math.min(500, Math.max(1, Number(given.limit ?? 200))),
        }),
      };
    case "marshal.bots.reportCard":
      return (await api.reportCard(bot, Math.min(60, Math.max(1, Number(given.days ?? 14))))) as unknown as Json;
    case "marshal.bots.pause":
      return await api.pause(bot, by);
    case "marshal.bots.resume":
      return await api.resume(bot, by);
    case "marshal.bots.runNow":
      if ((typeof given.routine === "string") === (typeof given.job === "string")) throw new Error("Give exactly one of routine and job.");
      return await api.runNow(bot, typeof given.job === "string" ? { job: given.job } : { routine: String(given.routine) });
    default:
      throw new Error(`Unknown capability ${name}.`);
  }
}

async function own(api: BotsApi, name: string, given: Json, bot: string, reserved: readonly string[]): Promise<Json> {
  const key = String(given.key ?? "");
  const use = name === "marshal.bots.state.list" ? "prefix" : name === "marshal.bots.state.get" ? "read" : name === "marshal.bots.self" ? undefined : "write";
  const problem = use ? stateKeyProblem(use === "prefix" ? String(given.prefix ?? "") : key, use, reserved) : undefined;
  if (problem) throw new Error(problem);
  switch (name) {
    case "marshal.bots.self":
      return await api.self(bot);
    case "marshal.bots.state.get": {
      const value = await api.state.get(bot, key);
      return value === undefined ? {} : { value };
    }
    case "marshal.bots.state.put":
      await api.state.put(bot, key, given.value);
      return {};
    case "marshal.bots.state.delete":
      await api.state.delete(bot, key);
      return {};
    case "marshal.bots.state.list":
      return { keys: (await api.state.list(bot, typeof given.prefix === "string" ? given.prefix : undefined)).filter((each) => stateKeyProblem(each, "read", reserved) === undefined) };
    default:
      throw new Error(`Unknown capability ${name}.`);
  }
}
