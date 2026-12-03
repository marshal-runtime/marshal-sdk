import fs from "node:fs";
import path from "node:path";

import { AgentEntryError, ENTRY_ID, checkPackagePath, list, readExtensionAgents, readPackageFile, type AgentEntry } from "../../agent-entries.js";
import { ROUTINE_ID_PATTERN, parseRoutineFile } from "../../routine-file.js";
import { BOT_WATCH_KINDS, BotEntryError, KPI_UNITS, type BotEntry, type BotKpi, type BotWatchKind, type ExtensionBots } from "../types.js";
import { kpiWindowMs } from "./kpi.js";

const MAX_BOTS = 8;
const MAX_BOT_AGENTS = 16;
const MAX_ROUTINES = 32;
const MAX_KPIS = 8;
const MAX_BUDGET_USD = 100_000;
const MAX_ALERT = 10;
const BOT_KEYS = ["id", "title", "description", "owner", "agents", "routines", "identity", "memory", "budget", "kpis", "watches"];
const MAX_WATCHES = 64;
const WATCH_KEYS = ["kind", "id"];
const WATCH_ID = /^[a-z_]+:[^\s]{1,250}$/;
const SLACK_KEYS = ["appId", "agent"];
const SLACK_APP_ID = /^A[0-9A-Z]{8,12}$/;
const KPI_KEYS = ["id", "title", "unit", "better", "target", "role", "primary", "measure", "schedule", "window"];
const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const CRON_FIELD = /^[\d*/,\-A-Za-z]+$/;
const ROUTINE_FILE = /^(.+)\.ya?ml$/;
const IDENTITY_KEYS = ["displayName", "handle", "slack"];
const BUDGET_KEYS = ["monthlyUsd", "alertAt"];
const MEASURE_KEYS = ["capability", "input"];
const MEMORY_KEYS = ["slice", "playbook"];

const fail = (message: string): never => {
  throw new BotEntryError(message);
};
const isObject = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);

function known(value: Record<string, unknown>, keys: readonly string[], where: string): void {
  const extra = Object.keys(value).filter((key) => !keys.includes(key));
  if (extra.length) fail(`${where}: unknown ${extra.length === 1 ? "key" : "keys"} ${extra.map((key) => `"${key}"`).join(", ")} (allowed: ${keys.join(", ")}).`);
}

const text = (value: unknown, where: string, max = 200): string => {
  if (typeof value !== "string" || value.trim().length === 0 || value.length > max) fail(`${where} must be text of 1 to ${max} characters.`);
  return value as string;
};

/**
 * Reads and validates `contributes.bots` of the package at `packageRoot` (DESIGN §2): known keys only, owner an email,
 * agents of this package with `promptMode: "append"` and an explicit `mcpServers`, routine files whose body is this
 * package's extension and one of the bot's agents, no channels or people, unique ids, budget and KPI rules. A package
 * without bots returns `{bots: []}`. Throws `BotEntryError` (code `invalid-request`).
 */
export function readExtensionBots(packageRoot: string): ExtensionBots {
  try {
    return read(packageRoot);
  } catch (error) {
    if (error instanceof AgentEntryError) throw new BotEntryError(error.message);
    throw error;
  }
}

function read(packageRoot: string): ExtensionBots {
  const declared = readExtensionAgents(packageRoot);
  const { identity, version } = declared;
  const root = declared.packageRoot;
  const manifest = JSON.parse(fs.readFileSync(path.join(root, "runtime-extension.json"), "utf8")) as Record<string, any>;
  const raw = manifest.contributes?.bots;
  if (raw === undefined) return { identity, version, packageRoot: root, bots: [] };
  if (!Array.isArray(raw)) return fail(`${identity}: contributes.bots must be a list.`);
  if (raw.length < 1 || raw.length > MAX_BOTS) fail(`${identity}: contributes.bots must hold 1 to ${MAX_BOTS} bots.`);
  const capabilities = new Set<string>(Array.isArray(manifest.contributes?.capabilities) ? (manifest.contributes.capabilities as unknown[]).filter((item): item is string => typeof item === "string") : []);
  const agents = new Map<string, AgentEntry>(declared.agents.map((agent) => [agent.id, agent]));
  const ids = new Set<string>();
  const agentOwner = new Map<string, string>();
  const routineIds = new Map<string, string>();
  const slackApps = new Map<string, string>();
  const bots = (raw as unknown[]).map((value) => {
    const bot = parseBot(value, { identity, root, capabilities, agents, agentOwner, routineIds, slackApps });
    if (ids.has(bot.id)) fail(`${identity}: bot "${bot.id}" repeats.`);
    ids.add(bot.id);
    return bot;
  });
  // A bot agent runs only as its bot (with the bot's labels, hence the broker's limits): no other agent's default
  // routine may start it.
  for (const entry of declared.agents) {
    if (agentOwner.has(entry.id) || entry.routine === undefined) continue;
    const file = ROUTINE_FILE.exec(entry.routine.split("/").at(-1)!);
    if (!file || !ROUTINE_ID_PATTERN.test(file[1]!)) continue;
    const parsed = parseRoutineFile(file[1]!, readPackageFile(root, entry.routine, `${identity}: agent "${entry.id}" routine`));
    if (!parsed.ok || !("extension" in parsed.routine.body)) continue;
    const started = parsed.routine.body.extension;
    const owner = started.id === identity ? agentOwner.get(started.agent) : undefined;
    if (owner !== undefined) fail(`${identity}: agent "${entry.id}" has the default routine "${entry.routine}", which starts agent "${started.agent}" of bot "${owner}"; only the bot's own routines may start it.`);
  }
  return { identity, version, packageRoot: root, bots };
}

interface Context {
  identity: string;
  root: string;
  capabilities: ReadonlySet<string>;
  agents: ReadonlyMap<string, AgentEntry>;
  agentOwner: Map<string, string>;
  routineIds: Map<string, string>;
  /** Slack app id to the bot that declares it: one bot per app (v3 C7). */
  slackApps: Map<string, string>;
}

function parseBot(value: unknown, context: Context): BotEntry {
  const { identity, root } = context;
  if (!isObject(value)) return fail(`${identity}: every bot must be an object.`);
  const id = typeof value.id === "string" ? value.id : "";
  if (!ENTRY_ID.test(id)) fail(`${identity}: bot id "${String(value.id)}" must be lower-case letters, digits, ".", "_" or "-" (up to 64 characters).`);
  const where = `${identity}: bot "${id}"`;
  known(value, BOT_KEYS, where);
  const title = text(value.title, `${where}: title`);
  const description = value.description === undefined ? "" : text(value.description, `${where}: description`, 2_000);
  const owner = typeof value.owner === "string" && EMAIL.test(value.owner) && value.owner.length <= 256 ? value.owner : fail(`${where}: owner must be an email address.`);

  // Agents of this package, each in at most one bot, each pinned to append mode and an explicit MCP server list.
  const agentIds = list(value.agents, ENTRY_ID, `${where}: agents`) ?? fail(`${where}: agents is required.`);
  if (agentIds.length < 1 || agentIds.length > MAX_BOT_AGENTS) fail(`${where}: agents must hold 1 to ${MAX_BOT_AGENTS} agents.`);
  for (const agentId of agentIds) {
    const entry = context.agents.get(agentId);
    if (!entry) return fail(`${where}: agent "${agentId}" is not declared in contributes.agents of ${identity}.`);
    const taken = context.agentOwner.get(agentId);
    if (taken !== undefined) fail(`${where}: agent "${agentId}" already belongs to bot "${taken}".`);
    context.agentOwner.set(agentId, id);
    if (entry.capability) fail(`${where}: agent "${agentId}" is a capability agent; a bot owns profile agents.`);
    if (entry.profile.promptMode !== "append") fail(`${where}: agent "${agentId}" must set promptMode "append", or the bot's prompt layer and memory block would be dropped.`);
    if (!Array.isArray(entry.profile.mcpServers)) fail(`${where}: agent "${agentId}" must set mcpServers (an empty list is fine); absent means every host server.`);
  }

  // Routine files: package-relative, parsed with the routine schema, bound to this package and this bot's agents.
  const routinePaths = list(value.routines, /^.{1,200}$/, `${where}: routines`) ?? fail(`${where}: routines is required.`);
  if (routinePaths.length > MAX_ROUTINES) fail(`${where}: routines has more than ${MAX_ROUTINES} entries.`);
  const routineAgents = new Set<string>();
  for (const relative of routinePaths) {
    checkPackagePath(root, relative, `${where}: routine`);
    const file = ROUTINE_FILE.exec(relative.split("/").at(-1)!);
    if (!file || !ROUTINE_ID_PATTERN.test(file[1]!)) fail(`${where}: routine "${relative}" must be a .yaml or .yml file whose name is a routine id.`);
    const routineId = file![1]!;
    const holder = context.routineIds.get(routineId);
    if (holder !== undefined) fail(`${where}: routine id "${routineId}" is already used${holder === id ? " in this bot" : ` by bot "${holder}"`}.`);
    context.routineIds.set(routineId, id);
    const parsed = parseRoutineFile(routineId, readPackageFile(root, relative, `${where}: routine "${relative}"`));
    if (!parsed.ok) return fail(`${where}: routine "${relative}": ${parsed.error}.`);
    const body = parsed.routine.body;
    if (!("extension" in body)) return fail(`${where}: routine "${relative}" must have an extension body.`);
    if (body.extension.id !== identity) fail(`${where}: routine "${relative}" starts extension ${body.extension.id}; a bot's routines start its own package, ${identity}.`);
    if (!agentIds.includes(body.extension.agent)) fail(`${where}: routine "${relative}" starts agent "${body.extension.agent}", which is not one of this bot's agents.`);
    routineAgents.add(body.extension.agent);
    if (parsed.routine.outputs.channels.length || parsed.routine.outputs.people.length) fail(`${where}: routine "${relative}" lists outputs.channels or outputs.people; no host route exists for them.`);
  }
  for (const agentId of agentIds) {
    const routine = context.agents.get(agentId)!.routine;
    if (routine !== undefined && !routinePaths.includes(routine)) fail(`${where}: agent "${agentId}" declares the default routine "${routine}", which is not in this bot's routines.`);
  }

  const bot: BotEntry = { id, title, description, owner, agents: agentIds, routines: routinePaths };
  if (value.identity !== undefined) {
    bot.identity = parseIdentity(value.identity, where);
    const slack = bot.identity.slack;
    if (slack) {
      if (!agentIds.includes(slack.agent)) fail(`${where}: identity.slack.agent "${slack.agent}" is not one of this bot's agents.`);
      // A Slack turn runs as `chat`; an agent a routine starts runs as `work`, with the tools of that role.
      if (routineAgents.has(slack.agent)) fail(`${where}: identity.slack.agent "${slack.agent}" is started by one of the bot's routines; Slack needs an agent of its own.`);
      const holder = context.slackApps.get(slack.appId);
      if (holder !== undefined) fail(`${where}: Slack app ${slack.appId} is already the app of bot "${holder}"; each bot has its own app.`);
      context.slackApps.set(slack.appId, id);
    }
  }
  if (value.memory !== undefined) {
    if (!isObject(value.memory)) return fail(`${where}: memory must be an object.`);
    known(value.memory, MEMORY_KEYS, `${where}: memory`);
    if (value.memory.slice !== undefined && value.memory.slice !== true) fail(`${where}: memory.slice can only be true in this version; a bot's memories always live in its slice.`);
    if (value.memory.playbook !== undefined && typeof value.memory.playbook !== "boolean") fail(`${where}: memory.playbook must be true or false.`);
    bot.memory = {
      ...(value.memory.slice !== undefined ? { slice: value.memory.slice as boolean } : {}),
      ...(value.memory.playbook !== undefined ? { playbook: value.memory.playbook as boolean } : {}),
    };
  }
  if (value.budget !== undefined) bot.budget = parseBudget(value.budget, where);
  if (value.kpis !== undefined) bot.kpis = parseKpis(value.kpis, where, context.capabilities);
  if (value.watches !== undefined) bot.watches = parseWatches(value.watches, where);
  return bot;
}

function parseIdentity(value: unknown, where: string): NonNullable<BotEntry["identity"]> {
  if (!isObject(value)) return fail(`${where}: identity must be an object.`);
  known(value, IDENTITY_KEYS, `${where}: identity`);
  const displayName = text(value.displayName, `${where}: identity.displayName`, 64);
  if (value.handle !== undefined && (typeof value.handle !== "string" || !ENTRY_ID.test(value.handle))) fail(`${where}: identity.handle must be lower-case letters, digits, ".", "_" or "-".`);
  const identity: NonNullable<BotEntry["identity"]> = { displayName, ...(value.handle !== undefined ? { handle: value.handle as string } : {}) };
  if (value.slack !== undefined) {
    if (!isObject(value.slack)) return fail(`${where}: identity.slack must be an object.`);
    known(value.slack, SLACK_KEYS, `${where}: identity.slack`);
    if (typeof value.slack.appId !== "string" || !SLACK_APP_ID.test(value.slack.appId)) fail(`${where}: identity.slack.appId must be a Slack app id (A followed by 8 to 12 upper-case letters or digits).`);
    if (typeof value.slack.agent !== "string" || !ENTRY_ID.test(value.slack.agent)) fail(`${where}: identity.slack.agent must be an agent id.`);
    identity.slack = { appId: value.slack.appId as string, agent: value.slack.agent as string };
  }
  return identity;
}

function parseWatches(value: unknown, where: string): NonNullable<BotEntry["watches"]> {
  if (!Array.isArray(value)) return fail(`${where}: watches must be a list.`);
  if (value.length > MAX_WATCHES) fail(`${where}: watches has more than ${MAX_WATCHES} entries.`);
  const seen = new Set<string>();
  return value.map((item) => {
    if (!isObject(item)) return fail(`${where}: every watches entry must be an object.`);
    known(item, WATCH_KEYS, `${where}: watches`);
    if (!(BOT_WATCH_KINDS as readonly unknown[]).includes(item.kind)) fail(`${where}: watches kind must be one of ${BOT_WATCH_KINDS.join(", ")}.`);
    if (typeof item.id !== "string" || !WATCH_ID.test(item.id)) fail(`${where}: watches id "${String(item.id)}" must look like <kind>:<id> with no spaces (up to 250 characters after the colon).`);
    if (seen.has(item.id as string)) fail(`${where}: watches id "${String(item.id)}" repeats.`);
    seen.add(item.id as string);
    return { kind: item.kind as BotWatchKind, id: item.id as string };
  });
}

function parseBudget(value: unknown, where: string): NonNullable<BotEntry["budget"]> {
  if (!isObject(value)) return fail(`${where}: budget must be an object.`);
  known(value, BUDGET_KEYS, `${where}: budget`);
  const monthly = value.monthlyUsd;
  if (typeof monthly !== "number" || !Number.isFinite(monthly) || monthly <= 0 || monthly > MAX_BUDGET_USD) fail(`${where}: budget.monthlyUsd must be above 0 and at most ${MAX_BUDGET_USD}.`);
  if (value.alertAt === undefined) return { monthlyUsd: monthly as number };
  const alertAt = value.alertAt;
  if (!Array.isArray(alertAt) || alertAt.length === 0 || alertAt.length > 32) return fail(`${where}: budget.alertAt must be a list of 1 to 32 numbers.`);
  alertAt.forEach((alert, index) => {
    if (typeof alert !== "number" || !Number.isFinite(alert) || alert <= 0 || alert > MAX_ALERT) fail(`${where}: budget.alertAt values must be above 0 and at most ${MAX_ALERT}.`);
    if (index > 0 && alert <= (alertAt[index - 1] as number)) fail(`${where}: budget.alertAt must be sorted ascending with no repeats.`);
  });
  return { monthlyUsd: monthly as number, alertAt: [...(alertAt as number[])] };
}

function parseKpis(value: unknown, where: string, capabilities: ReadonlySet<string>): BotKpi[] {
  if (!Array.isArray(value)) return fail(`${where}: kpis must be a list.`);
  if (value.length > MAX_KPIS) fail(`${where}: kpis has more than ${MAX_KPIS} entries.`);
  const ids = new Set<string>();
  const kpis = value.map((item): BotKpi => {
    if (!isObject(item)) return fail(`${where}: every KPI must be an object.`);
    const id = typeof item.id === "string" && ENTRY_ID.test(item.id) ? item.id : fail(`${where}: KPI id "${String(item.id)}" must be lower-case letters, digits, ".", "_" or "-".`);
    const at = `${where}: KPI "${id}"`;
    known(item, KPI_KEYS, at);
    if (ids.has(id)) fail(`${where}: KPI "${id}" repeats.`);
    ids.add(id);
    const unit = (KPI_UNITS as readonly unknown[]).includes(item.unit) ? (item.unit as BotKpi["unit"]) : fail(`${at}: unit must be one of ${KPI_UNITS.join(", ")}.`);
    if (item.better !== "up" && item.better !== "down") fail(`${at}: better must be "up" or "down".`);
    if (item.role !== "accountable" && item.role !== "context") fail(`${at}: role must be "accountable" or "context".`);
    if (item.primary !== undefined && typeof item.primary !== "boolean") fail(`${at}: primary must be true or false.`);
    if (item.role === "accountable" && item.primary !== true) fail(`${at}: the accountable KPI must also set primary: true.`);
    if (item.role === "context" && item.primary === true) fail(`${at}: a context KPI cannot be primary.`);
    if (item.target !== undefined && (typeof item.target !== "number" || !Number.isFinite(item.target))) fail(`${at}: target must be a number.`);
    if (!isObject(item.measure)) return fail(`${at}: measure must be an object with a capability.`);
    known(item.measure, MEASURE_KEYS, `${at}: measure`);
    const capability = item.measure.capability;
    if (typeof capability !== "string" || !capabilities.has(capability)) fail(`${at}: measure.capability "${String(capability)}" is not in this package's contributes.capabilities.`);
    if (item.measure.input !== undefined && !isObject(item.measure.input)) fail(`${at}: measure.input must be an object.`);
    const schedule = typeof item.schedule === "string" ? item.schedule : "";
    const fields = schedule.trim().split(/\s+/);
    if (fields.length !== 5 || !fields.every((field) => CRON_FIELD.test(field))) fail(`${at}: schedule must be a five-field cron expression.`);
    if (typeof item.window !== "string" || !/^\d{1,4}(h|d)$/.test(item.window)) fail(`${at}: window must look like 24h or 7d.`);
    try {
      kpiWindowMs(item.window as string);
    } catch {
      fail(`${at}: window must be above zero.`);
    }
    return {
      id,
      title: text(item.title, `${at}: title`),
      unit,
      better: item.better as "up" | "down",
      ...(item.target !== undefined ? { target: item.target as number } : {}),
      role: item.role as "accountable" | "context",
      ...(item.primary === true ? { primary: true } : {}),
      measure: { capability: capability as string, ...(item.measure.input !== undefined ? { input: { ...(item.measure.input as Record<string, unknown>) } } : {}) },
      schedule: schedule.trim(),
      window: item.window as string,
    };
  });
  if (kpis.length > 0 && kpis.filter((kpi) => kpi.role === "accountable").length !== 1) fail(`${where}: exactly one KPI must be accountable.`);
  return kpis;
}
