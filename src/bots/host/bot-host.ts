import fs from "node:fs";
import path from "node:path";

import type { QueryFn } from "../../agent-port.js";
import type { JobHandler, JobRequest } from "../../automations.js";
import { readExtensionAgents } from "../../agent-entries.js";
import { FilePersonRoute, type PersonRoute } from "../../decisions.js";
import { createMarshalHost, type MarshalHost, type MarshalHostOptions } from "../../host.js";
import type { BrainDescribe } from "../../memory.js";
import { readPackageManifest } from "../../onboarding.js";
import type { SessionRecord } from "../../session-store.js";
import {
  BotRoute,
  type BotMemoryStore,
  botMemoryStores,
  buildReportCard,
  evaluateBudget,
  filterKnowledgeResult,
  FileLedgerStore,
  FileRunStateStore,
  ledgerMonth,
  monthToDate,
  parseKpiMeasurement,
  readExtensionBots,
} from "../core/index.js";
import { BOT_LABEL, BOT_ROLE_LABEL, BOT_ROLES, type BotEntry, type BotRole, type BudgetRow, type ControlRow, type CostRow, type KpiRow, type LedgerRow, type LedgerStore, type MonthToDate, type ReportCard, type RunStateStore } from "../types.js";
import { charterEntry } from "../core/charter.js";
import { CHARTER_ROLE_ASBOT, CHARTER_TASK_LABEL, charterReadRoots, charterRoleFor, replyCapOf, isCharterRole, type CharterRole, type CharterSessionInfo, type ProfileSurface } from "../core/charter-roles.js";
import { charterPromptLayer, preferencesVisible } from "../core/charter-prompt.js";
import { notebookViewFor, renderNotebook } from "../core/notebook.js";
import { sdkBotRoot } from "../core/bot-store.js";
import { resolveProfiles } from "./charter-host.js";
import { botToolsPlugin } from "./bot-tools.js";
import { kpiMeasureInput } from "../core/kpi.js";
import { breakerState, noteStart, type SessionStart } from "../core/loop-breaker.js";
import { NotebookStore, readPerson } from "./notebook-store.js";
import { configPathProblems, type BotsConfig } from "./config.js";
import { importSeed, readCharterSeed } from "./charter-seed.js";
import { FileBotStore } from "./file-bot-store.js";
import { createBotsProvider, type BotsApi } from "./capabilities.js";
import { claudeLaunchOptions } from "./claude-launch.js";
import { BASE_BOT_TOOLS, botBroker, botCanUseTool, charterBroker, prepareBotEnvironment, type BotSessionInfo } from "./guards.js";
import { acquireHostLock } from "./host-lock.js";
import { BOT_LAYER_MAX_CHARS, botPromptLayer } from "./prompt-layer.js";
import { hostCommandPorts } from "./slack/ports.js";
import { slackFrontPlugin, type SlackFrontOptions, type SlackFrontPlugin } from "./slack/front.js";
import { botKitPlugin } from "../kit/plugin.js";
import { mergePluginMaps, pluginMemoryWriters, pluginToolRules, type BotHostContext, type BotHostPlugin } from "./plugins.js";
import { BOT_JOBS, reconcileBots, setBotEnabled, type LoadedBot, type ReconcileResult } from "./reconcile.js";

/** The Slack front's options in the default plugin list (exported so a test can see `memoryFilter`). */
export function defaultSlackFrontOptions(config: BotsConfig): SlackFrontOptions {
  return { settingsOf: (bot) => config.slack?.[bot], ports: hostCommandPorts, memoryFilter: true };
}

/**
 * The plugins every bot host runs (v3 §6): one line per lane. Each brings its automations, jobs, operations, broker
 * rules and reserved state through `BotHostPlugin`, so the shared host files stay as they are.
 */
export const DEFAULT_BOT_HOST_PLUGINS: readonly ((options: BotHostOptions) => BotHostPlugin | undefined)[] = [
  // The Slack front (lane S): on only when bots.json has a `slack` entry. `memoryFilter`: every bot session reads Brain
  // memories only as team rows or its own slice (recall, the memory block and top-level knowledge.* answers), and nested
  // knowledge.* calls are refused, so a colleague on `slack.<bot>.allow` never sees the owner's private rows (r4 N5).
  (options) => (options.config.slack ? slackFrontPlugin(defaultSlackFrontOptions(options.config)) : undefined),
  // The memory kit (lane M): nightly consolidation, the playbook page, team promotion.
  (options) => botKitPlugin({ schedule: options.config.consolidate?.schedule }),
];

/** One bot as this host runs it. */
export interface HostedBot extends LoadedBot {
  capabilities: ReadonlySet<string>;
  /** Time limit of each of the bot's agents, minutes. */
  timeouts: ReadonlyMap<string, number | undefined>;
  outDir: string;
  stateDir: string;
  /** The package root as bots.json names it (extension configuration is keyed by it). */
  configRoot: string;
  /** v4 charter bots: the `bots.json` profile the charter names. */
  charterProfile?: string;
}

export interface BotHostOptions {
  config: BotsConfig;
  log?: (line: string) => void;
  /** How often a tripped bot's breaker is looked at again (default 5 minutes); tests shorten it. */
  breakerRecheckMs?: number;
  /** Test hooks: every turn on this instead of Claude; a fake clock; no Brain kit. */
  query?: QueryFn;
  now?: () => Date;
  kit?: false;
  /** Default: the config's `overrides.scheduler`, else true. */
  startScheduler?: boolean;
  env?: NodeJS.ProcessEnv;
  /** Replaces `DEFAULT_BOT_HOST_PLUGINS` (tests). */
  plugins?: readonly BotHostPlugin[];
  /** More capability providers on the host (tests: a stand-in Brain). */
  providerSources?: MarshalHostOptions["providerSources"];
}

export interface BotHost {
  readonly host: MarshalHost;
  readonly bots: ReadonlyMap<string, HostedBot>;
  readonly ledger: LedgerStore;
  readonly runState: RunStateStore;
  readonly api: BotsApi;
  readonly removedEnv: readonly string[];
  readonly plugins: readonly BotHostPlugin[];
  reconcile(): Promise<ReconcileResult>;
  dispose(): Promise<void>;
}

const HOUR_MS = 3_600_000;
const LIVENESS_MS = 60_000;

/** The previous month's first instant: month-to-date reads that month too (a session crossing the boundary). */
function previousMonthStart(now: Date): string {
  return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - 1, 1)).toISOString();
}

function loadBots(config: BotsConfig, log: (line: string) => void): Map<string, HostedBot> {
  const bots = new Map<string, HostedBot>();
  for (const packageRoot of config.packages) {
    const declared = readExtensionBots(packageRoot);
    const manifest = readPackageManifest(packageRoot);
    const agents = readExtensionAgents(packageRoot);
    for (const declaredEntry of declared.bots) {
      const owner = config.overrides?.owner?.[declaredEntry.id];
      const owned = owner ? { ...declaredEntry, owner } : declaredEntry;
      // bots.json overrides the manifest's `memory.playbook` (v3 §2.5 owner controls).
      const playbook = config.memory?.[owned.id]?.playbook;
      const entry = playbook === undefined ? owned : { ...owned, memory: { ...owned.memory, playbook } };
      if (bots.has(entry.id)) throw new Error(`Bot id "${entry.id}" is declared by ${bots.get(entry.id)!.identity} and ${declared.identity}; bot ids are unique per host.`);
      const timeouts = new Map(agents.agents.filter((agent) => entry.agents.includes(agent.id)).map((agent) => [agent.id, agent.profile.limits?.timeoutMinutes]));
      bots.set(entry.id, {
        entry,
        identity: declared.identity,
        version: declared.version,
        packageRoot: declared.packageRoot,
        capabilities: new Set(manifest.capabilities),
        timeouts,
        configRoot: packageRoot,
        outDir: path.join(config.outRoot, entry.id),
        stateDir: path.join(config.stateRoot, "bots", entry.id, "state"),
      });
      log(`bot ${entry.id} (${declared.identity}@${declared.version}): ${entry.agents.length} agents, ${entry.routines.length} routines, ${entry.kpis?.length ?? 0} KPIs`);
    }
  }
  loadCharterBots(config, log, bots);
  return bots;
}

/**
 * v4 charter-only bots (DESIGN-v4 §2, §5): each seed folder in `bots.json` `charters` is copied into the store on first start,
 * and the store's charter (the seed is ignored afterwards) becomes a bot with no agents and no routines. Its KPI measures
 * are capabilities of the listed packages.
 */
function loadCharterBots(config: BotsConfig, log: (line: string) => void, bots: Map<string, HostedBot>): void {
  if (!config.charters?.length) return;
  const capabilities = new Set([...bots.values()].flatMap((bot) => [...bot.capabilities]));
  for (const packageRoot of config.packages) for (const name of readPackageManifest(packageRoot).capabilities) capabilities.add(name);
  const store = new FileBotStore(config.stateRoot, { creators: config.creators });
  for (const dir of config.charters) {
    const seed = readCharterSeed(dir);
    const { stored } = importSeed(store, seed, log);
    const entry = charterEntry(stored.charter);
    if (bots.has(entry.id)) throw new Error(`Bot id "${entry.id}" is declared by ${bots.get(entry.id)!.identity} and by the charter in ${dir}; bot ids are unique per host.`);
    if (!config.profiles?.[stored.charter.profile]) throw new Error(`charter "${entry.id}": profile "${stored.charter.profile}" is not in bots.json profiles.`);
    for (const kpi of entry.kpis ?? []) if (!capabilities.has(kpi.measure.capability)) throw new Error(`charter "${entry.id}": KPI "${kpi.id}" measures ${kpi.measure.capability}, which no listed package provides.`);
    bots.set(entry.id, {
      // `overrides.owner` (a test knob) does not apply to charter bots: the store's owner is the one the click check uses.
      entry,
      identity: "charter",
      charterProfile: stored.charter.profile,
      version: String(stored.version),
      packageRoot: dir,
      capabilities,
      timeouts: new Map(),
      configRoot: dir,
      outDir: path.join(config.outRoot, entry.id),
      stateDir: path.join(config.stateRoot, "bots", entry.id, "state"),
    });
    log(`bot ${entry.id} (charter v${stored.version}): no agents, no routines, ${entry.kpis?.length ?? 0} measured KPIs`);
  }
}

/**
 * The bot host (DESIGN §12): a Marshal SDK host that runs the bots of the listed packages on HostAutomations, with the
 * read-only guards of §10, the ledger and budget of §5-§6, the pause switch of §7, KPI jobs and the report card of §8,
 * and Claude on the token file of §12.
 */
export async function createBotHost(options: BotHostOptions): Promise<BotHost> {
  const release = acquireHostLock(options.config.stateRoot);
  try {
    const botHost = await startBotHost(options);
    return {
      ...botHost,
      async dispose() {
        try {
          await botHost.dispose();
        } finally {
          release();
        }
      },
    };
  } catch (error) {
    release();
    throw error;
  }
}

async function startBotHost(options: BotHostOptions): Promise<BotHost> {
  const { config } = options;
  const log = options.log ?? (() => undefined);
  const now = options.now ?? (() => new Date());
  const removedEnv = prepareBotEnvironment(options.env ?? process.env);
  if (removedEnv.length) log(`removed ${removedEnv.join(", ")} from the environment: bots run on the subscription token only`);
  for (const [key, value] of Object.entries(config.overrides ?? {})) log(`WARNING test override ${key} applied: ${JSON.stringify(value)}`);

  const bots = loadBots(config, log);
  for (const name of Object.keys(config.memory ?? {})) if (!bots.has(name)) throw new Error(`bots.json: memory.${name}: no bot "${name}" on this host.`);
  // N6: a bot session's native Read reaches the workspace and its own output folder; nothing the host keeps secret may sit there.
  const pathProblems = configPathProblems(config, [config.workspace.root, ...[...bots.values()].map((bot) => bot.outDir)]);
  if (pathProblems.length) throw new Error(`bots.json: ${pathProblems.join(" ")}`);
  const plugins: BotHostPlugin[] = [...(options.plugins ?? DEFAULT_BOT_HOST_PLUGINS.map((make) => make(options)).filter((plugin): plugin is BotHostPlugin => plugin !== undefined))];
  // v4: the charter bots' own tools (routines, workers, KPIs, the soul) and the owner's clicks; they need the Slack front for cards.
  if (!options.plugins && config.charters?.length) plugins.push(botToolsPlugin({ config, slack: () => plugins.find((plugin): plugin is SlackFrontPlugin => plugin.id === "slack-front") }));
  const toolRules = pluginToolRules(plugins, BASE_BOT_TOOLS, new Set([...bots.values()].flatMap((bot) => [...bot.capabilities])));
  const reserved = plugins.flatMap((plugin) => plugin.reservedStatePrefixes ?? []);
  /** Plugins whose start failed: their units are removed and their operations answer that they are off. */
  const offline = new Set<string>();
  const active = () => plugins.filter((plugin) => !offline.has(plugin.id));
  const operationPlugin = new Map(plugins.flatMap((plugin) => Object.keys(plugin.operations ?? {}).map((name) => [name, plugin.id] as const)));
  /** Answers from the bot's own slice route, already filtered there; the knowledge filter skips them. An exact set of names the host serves, so a bot package's own `marshal.bots.memory.*` capability stays filtered. */
  const sliceReads: ReadonlySet<string> = new Set(["marshal.tool.recall", ...[...operationPlugin.keys()].filter((name) => name.startsWith("marshal.bots.memory."))]);
  /** The bot's own capabilities a session of each role may call: all for `work`, what active plugins grant otherwise. */
  const capabilitiesFor = (bot: HostedBot, role: BotRole): ReadonlySet<string> =>
    role === "work" ? bot.capabilities : new Set(active().flatMap((plugin) => plugin.roleCapabilities?.(bot, role) ?? []).filter((name) => bot.capabilities.has(name)));
  for (const directory of [config.stateRoot, config.outRoot]) fs.mkdirSync(directory, { recursive: true });
  fs.mkdirSync(config.claude.configDir, { recursive: true, mode: 0o700 });
  for (const bot of bots.values()) fs.mkdirSync(bot.outDir, { recursive: true });

  const ledger = new FileLedgerStore(config.stateRoot);
  const runState = new FileRunStateStore(config.stateRoot);
  const hostId = `bots:${config.workspace.name}`;
  const indexFile = path.join(config.stateRoot, "bot-host", "reconcile.json");

  // Paused state and month-to-date, rebuilt from the ledger at start (DESIGN §6, §7).
  const paused = new Map<string, boolean>();
  // Every month file: a pause from an earlier month must survive a restart in a later one.
  for (const row of (await ledger.query({ kinds: ["control"], since: "1970-01-01T00:00:00.000Z" })) as ControlRow[]) paused.set(row.bot, row.action === "pause");
  const spend = new Map<string, MonthToDate>();
  const budgetOf = (bot: HostedBot) => config.overrides?.budgetUsd?.[bot.entry.id] ?? bot.entry.budget?.monthlyUsd;

  let host: MarshalHost | undefined;
  const sessionOf = (id: string | undefined): SessionRecord | undefined => (id && host ? host.sessions.get(id) : undefined);
  const botNameOf = (session: SessionRecord | undefined): string | undefined => {
    const name = session?.labels?.bot;
    return name && bots.has(name) ? name : undefined;
  };
  const roleOf = (session: SessionRecord | undefined): BotRole | undefined => {
    if (!botNameOf(session)) return undefined;
    const label = session?.labels?.[BOT_ROLE_LABEL];
    // An unknown role label gets the narrowest role, never the widest: chat (no memory or state writes).
    // Since M3 the consolidator writes patterns and pages, so it is not the narrowest.
    if (bots.get(botNameOf(session)!)?.identity === "charter") {
      // A charter bot's session without a charter role label gets the narrowest role (its calls are all refused, see charterRoleOf).
      return label !== undefined && isCharterRole(label) ? CHARTER_ROLE_ASBOT[label] : "chat";
    }
    return label === undefined ? "work" : (BOT_ROLES as readonly string[]).includes(label) ? (label as BotRole) : "chat";
  };
  /** v4: the charter role of a charter bot's session (its `botRole` label); undefined for v3 package bots. */
  const charterRoleOf = (session: SessionRecord | undefined): CharterRole | undefined => {
    const name = botNameOf(session);
    const label = session?.labels?.[BOT_ROLE_LABEL];
    return name ? charterRoleFor(bots.get(name)?.identity === "charter", label) : undefined;
  };
  const profiles = new Map<string, ProfileSurface>();
  const slackPlugin = (): SlackFrontPlugin | undefined => plugins.find((plugin): plugin is SlackFrontPlugin => plugin.id === "slack-front");
  const charterInfoOf = (session: SessionRecord | undefined): CharterSessionInfo | undefined => {
    const role = charterRoleOf(session);
    const name = botNameOf(session);
    if (!role || !name) return undefined;
    const bot = bots.get(name)!;
    const conversation = slackPlugin()?.conversationOf(session?.id);
    const task = session?.labels?.[CHARTER_TASK_LABEL];
    // Fail closed: a profile that is not resolved yet (or unknown) has an empty surface.
    const profile = profiles.get(bot.charterProfile ?? "") ?? { id: bot.charterProfile ?? "", capabilities: new Map(), composerCapabilities: new Set<string>() };
    return {
      bot: name,
      role,
      profile,
      ...(task ? { taskCapabilities: new Set(task.split(",").map((item) => item.trim()).filter(Boolean)) } : {}),
      ...(conversation ? { conversation: { key: conversation.key, owner: conversation.owner } } : {}),
      ...(session?.labels?.dryRun === "1" ? { dryRun: true } : {}),
      readRoots: charterReadRoots(role, [config.workspace.root, bot.outDir]),
    };
  };
  const infoOf = (session: SessionRecord | undefined): BotSessionInfo | undefined => {
    const name = botNameOf(session);
    if (!name) return undefined;
    const bot = bots.get(name)!;
    const role = roleOf(session)!;
    const charterRole = charterRoleOf(session);
    if (charterRole) return { bot: name, role, ownCapabilities: new Set(), readRoots: charterReadRoots(charterRole, [config.workspace.root, bot.outDir]) };
    return { bot: name, role, ownCapabilities: capabilitiesFor(bot, role), // A Slack chat turn reads the workspace only: the bot's output folder holds its desk and findings (r4 N9, review of #197).
      readRoots: role === "chat" ? [config.workspace.root] : [config.workspace.root, bot.outDir] };
  };
  const botOfSessionId = (id: string | undefined) => infoOf(sessionOf(id));

  /** M5.1: the starts of the last day per bot, kept in `host/session-starts.json`; all kinds of session count together. */
  const startsFile = (name: string) => path.join(sdkBotRoot(config.stateRoot, name), "host", "session-starts.json");
  const readStarts = (name: string): SessionStart[] => {
    try {
      const parsed = JSON.parse(fs.readFileSync(startsFile(name), "utf8")) as unknown; // SF-4: rows are checked below
      return Array.isArray(parsed) ? parsed.filter((row): row is SessionStart => typeof row?.id === "string" && typeof row?.at === "string") : [];
    } catch {
      return [];
    }
  };
  const lastTripNotice = new Map<string, number>();
  const noteSessionStart = (name: string, id: string) => {
    const starts = readStarts(name);
    if (starts.some((start) => start.id === id)) return;
    fs.mkdirSync(path.dirname(startsFile(name)), { recursive: true, mode: 0o700 });
    fs.writeFileSync(startsFile(name), JSON.stringify(noteStart(starts, id, now())), { mode: 0o600 });
    syncHeld(name);
  };
  /** Whether the bot's breaker is tripped now, from the starts on disk (so a restart while tripped keeps its routines off). */
  const heldNow = (name: string): boolean => breakerState(readStarts(name), now()).tripped;
  /** What the last reconcile was told, to see a flip; and the one recheck timer a tripped bot has. */
  const heldApplied = new Set<string>();
  const rechecks = new Map<string, NodeJS.Timeout>();
  /** Takes a tripped bot's routine units out and puts them back when it clears, one log line each way; re-arms itself while tripped. */
  const syncHeld = (name: string) => {
    const tripped = heldNow(name);
    clearTimeout(rechecks.get(name));
    rechecks.delete(name);
    if (tripped !== heldApplied.has(name)) {
      if (tripped) heldApplied.add(name);
      else heldApplied.delete(name);
      log(`bot ${name}: the loop breaker ${tripped ? "tripped: its routine fires and non-owner starts are held" : "cleared: its routines run again"}`);
      void reconcileRef?.().catch(() => undefined);
    }
    if (tripped) rechecks.set(name, setTimeout(() => syncHeld(name), options.breakerRecheckMs ?? 5 * 60_000).unref());
  };
  const startsAllowed = (name: string, isOwner: boolean): { ok: true } | { ok: false; reason: string } => {
    if (isOwner) return { ok: true };
    const state = breakerState(readStarts(name), now());
    if (!state.tripped) return { ok: true };
    const reason = `${name} started ${state.count} sessions in the last ${state.window} (the limit is ${state.limit}); it holds new conversations from others until that passes. The owner is never held.`;
    // The owner is asked once an hour, in the style of the Slack front's caps.
    if (now().getTime() - (lastTripNotice.get(name) ?? 0) >= HOUR_MS) {
      lastTripNotice.set(name, now().getTime());
      void gap(name, `${reason} Write to the bot yourself to carry on, or wait.`);
    }
    return { ok: false, reason };
  };
  const reloadCharter = async (name: string) => {
    const stored = charterStore.read(name);
    const bot = bots.get(name);
    if (!stored || !bot) return;
    bots.set(name, { ...bot, entry: charterEntry(stored.charter), version: String(stored.version), charterProfile: stored.charter.profile });
    await reconcileRef?.();
  };
  const charterOfSessionId = (id: string | undefined) => charterInfoOf(sessionOf(id));
  const charterStore = new FileBotStore(config.stateRoot, { creators: config.creators });
  /** A charter session's prompt layer: role text, soul from the store, the bot section, and for a composer the notebook (its person's asks only) and, in that person's DM, their preferences. */
  const charterLayerOf = (session: SessionRecord, role: Exclude<CharterRole, "consolidator">) => {
    const name = botNameOf(session)!;
    const stored = charterStore.read(name);
    if (!stored) return undefined;
    const conversation = slackPlugin()?.conversationOf(session.id);
    const root = sdkBotRoot(config.stateRoot, name);
    // Asks show only in a DM session (n9): a thread or channel session holds more than one person's text.
    const person = conversation && conversation.key === `dm:${conversation.user}` ? conversation.user : undefined;
    const notebook = role === "composer" ? renderNotebook(notebookViewFor(new NotebookStore(root, now).read(), person)) : undefined;
    const preferences = role === "composer" && preferencesVisible(conversation?.key, conversation?.user) && conversation?.user ? readPerson(root, conversation.user)?.preferences : undefined;
    return charterPromptLayer({ role, charter: stored.charter, soul: stored.soul, soulVersion: stored.version, ...(notebook ? { notebook } : {}), ...(preferences?.length ? { preferences } : {}), replyCap: replyCapOf(stored.charter.replyMaxChars ?? config.slack?.[name]?.replyMaxChars) });
  };
  /** Bots whose Brain caller is not their owner (r4 N9.2): no memory writes for their sessions. */
  const ownerMismatch = new Set<string>();

  /** Host-originated desk entries go to the bot's own route. */
  const gap = async (bot: string, text: string) => {
    if (!host) return undefined;
    try {
      return await host.decisions.record({ kind: "gap", text, to: [`bot:${bot}`] });
    } catch (error) {
      log(`desk gap for ${bot} failed: ${error instanceof Error ? error.message : String(error)}`);
      return undefined;
    }
  };
  const lastTokenGap = new Map<string, number>();
  const tokenGap = (bot: string, reason: string) => {
    const at = now().getTime();
    if (at - (lastTokenGap.get(bot) ?? 0) < HOUR_MS) return;
    lastTokenGap.set(bot, at);
    void gap(bot, `Claude token missing or expired; ${bots.get(bot)?.entry.identity?.displayName ?? bot} runs fail until it is refreshed. ${reason}`);
  };

  // Every row, not the newest per id: a cost row restates its session's running total, and month-to-date splits it by month.
  const ledgerRows = async (bot: string, since: string) => ledger.query({ label: { key: "bot", value: bot }, since, every: true });
  const refreshSpend = async (bot: HostedBot): Promise<MonthToDate> => {
    const at = now();
    const rows = await ledgerRows(bot.entry.id, previousMonthStart(at));
    const mtd = monthToDate(rows, bot.entry.id, ledgerMonth(at.toISOString()));
    spend.set(bot.entry.id, mtd);
    return mtd;
  };
  const accountableOf = async (bot: HostedBot) => {
    const kpi = bot.entry.kpis?.find((each) => each.role === "accountable");
    if (!kpi) return undefined;
    const rows = (await ledger.query({ kinds: ["kpi"], label: { key: "bot", value: bot.entry.id }, since: previousMonthStart(now()) })) as KpiRow[];
    const last = rows.filter((row) => row.kpi === kpi.id && row.test !== true).at(-1);
    return { kpi: kpi.id, value: last?.value ?? null, ...(kpi.target !== undefined ? { target: kpi.target } : {}), ...(last ? { asOf: last.asOf } : {}) };
  };

  /** One budget check at a time per bot, so two sessions going idle together cannot both send the same notice. */
  const budgetChain = new Map<string, Promise<void>>();
  const checkBudget = (bot: HostedBot): Promise<void> => {
    const next = (budgetChain.get(bot.entry.id) ?? Promise.resolve()).then(() => checkBudgetNow(bot));
    budgetChain.set(bot.entry.id, next.catch(() => undefined));
    return next;
  };
  /** DESIGN §6: report the highest newly crossed threshold; the desk entry first, then the row (at-least-once). */
  const checkBudgetNow = async (bot: HostedBot) => {
    const budgetUsd = budgetOf(bot);
    const mtd = await refreshSpend(bot);
    if (!budgetUsd) return;
    const reported = (await ledger.query({ kinds: ["budget"], label: { key: "bot", value: bot.entry.id }, since: previousMonthStart(now()) })) as BudgetRow[];
    const notice = evaluateBudget({ bot: bot.entry, budgetUsd, mtd, reported });
    if (!notice) return;
    const entry = await gap(bot.entry.id, notice.text);
    if (!entry) return;
    await ledger.append([{ ...notice.row, at: now().toISOString(), host: hostId, deskEntryId: entry.id } as BudgetRow]);
    log(`bot ${bot.entry.id}: budget notice at ${notice.threshold} (${entry.id})`);
  };

  const rootOf = (session: SessionRecord): string => {
    let current = session;
    for (let depth = 0; current.parentId && depth < 32; depth += 1) {
      const parent = sessionOf(current.parentId);
      if (!parent) break;
      current = parent;
    }
    return current.id;
  };

  /** DESIGN §5.3: a cost row per bot session on each idle or failure (cumulative usage, the backend's own cost). */
  const onSessionEvent = (type: "session.idle" | "session.failed", payload: Record<string, unknown>) => {
    const session = sessionOf(typeof payload.sessionId === "string" ? payload.sessionId : undefined);
    const name = botNameOf(session);
    if (!session || !name) return;
    const bot = bots.get(name)!;
    const usage = session.usage as SessionRecord["usage"] & { costUnknownTurns?: number };
    const row: CostRow = {
      v: 1,
      kind: "cost",
      id: session.id,
      at: now().toISOString(),
      host: hostId,
      ...(session.labels.automation ? { automationId: session.labels.automation } : {}),
      labels: { ...session.labels },
      sessionId: session.id,
      rootSessionId: rootOf(session),
      model: session.model ?? "unknown",
      costUsd: usage.costUsd,
      inputTokens: usage.inputTokens,
      outputTokens: usage.outputTokens,
      cacheReadTokens: usage.cacheReadTokens,
      cacheWriteTokens: usage.cacheWriteTokens,
      costUnknownTurns: usage.costUnknownTurns ?? 0,
    };
    // A login failure is told by structure (Fable r2 M7): an API error that used no tokens.
    const tokens = usage.inputTokens + usage.outputTokens + usage.cacheReadTokens + usage.cacheWriteTokens;
    if (payload.outcome === "error" && (payload.apiErrorStatus === 401 || (payload.terminalReason === "api_error" && tokens === 0))) {
      tokenGap(name, `The last run ended with an API error before any tokens (${String(payload.terminalReason ?? payload.apiErrorStatus)}).`);
    }
    void ledger
      .append([row])
      .then(() => checkBudget(bot))
      .catch((error: unknown) => log(`bot ${name}: ledger or budget: ${error instanceof Error ? error.message : String(error)}`));
    if (pluginContext) {
      for (const plugin of active()) {
        try {
          plugin.onSessionEvent?.(type, payload, session, pluginContext);
        } catch (error) {
          log(`plugin ${plugin.id} session event: ${error instanceof Error ? error.message : String(error)}`);
        }
      }
    }
  };

  const findKpi = (request: JobRequest) => {
    const input = request.automation.job?.input ?? {};
    const bot = bots.get(String(input.bot ?? ""));
    if (!bot) throw new Error(`No bot ${String(input.bot)} on this host.`);
    return { bot, kpiId: typeof input.kpi === "string" ? input.kpi : undefined };
  };

  const jobs: Record<string, JobHandler> = {
    /** DESIGN §8: call the KPI's capability, validate the measurement, write a kpi row; no model computes a KPI. */
    [BOT_JOBS.kpi]: async (request) => {
      const { bot, kpiId } = findKpi(request);
      const kpi = bot.entry.kpis?.find((each) => each.id === kpiId);
      if (!kpi) throw new Error(`Bot ${bot.entry.id} has no KPI ${String(kpiId)}.`);
      const asOf = request.at.toISOString();
      let measured: { value: number | null; sampleSize: number; error?: string };
      let failure: string | undefined;
      try {
        const output = await host!.invoke(kpi.measure.capability, kpiMeasureInput(kpi.measure, bot.entry.id, kpi.id, kpi.window, asOf));
        const parsed = parseKpiMeasurement(output);
        measured = { value: parsed.value, sampleSize: parsed.sampleSize, ...(parsed.error ? { error: parsed.error } : {}) };
      } catch (error) {
        failure = error instanceof Error ? error.message : String(error);
        measured = { value: null, sampleSize: 0, error: failure.slice(0, 500) };
      }
      const labels = { ...(request.automation.labels ?? {}) };
      const previous = ((await ledger.query({ kinds: ["kpi"], label: { key: "bot", value: bot.entry.id }, since: previousMonthStart(request.at) })) as KpiRow[])
        .filter((row) => row.kpi === kpi.id && row.test !== true)
        .at(-1);
      await ledger.append([
        { v: 1, kind: "kpi", id: `${bot.entry.id}:${kpi.id}:${asOf}`, at: now().toISOString(), host: hostId, automationId: request.automation.id, labels, bot: bot.entry.id, kpi: kpi.id, window: kpi.window, asOf, ...measured } as KpiRow,
      ]);
      if (measured.value === null && previous?.value === null) await gap(bot.entry.id, `KPI ${kpi.id} failed twice in a row: ${String(measured.error ?? "no value")}`);
      if (failure) throw new Error(`KPI ${kpi.id}: ${failure}`);
    },
    [BOT_JOBS.reportCard]: async (request) => {
      const { bot } = findKpi(request);
      const card = await reportCardOf(bot, 14);
      fs.writeFileSync(path.join(bot.outDir, "report-card.md"), card.markdown);
      fs.writeFileSync(path.join(bot.outDir, "report-card.json"), JSON.stringify(card.data, null, 1));
    },
    [BOT_JOBS.budgetDaily]: async (request) => checkBudget(findKpi(request).bot),
  };

  let pluginContext: BotHostContext | undefined;
  // A plugin job or operation called while the host is starting (a schedule due at restart) waits for the context.
  let contextReady!: (context: BotHostContext) => void;
  let contextFailed!: (error: unknown) => void;
  const contextPromise = new Promise<BotHostContext>((resolve, reject) => {
    contextReady = resolve;
    contextFailed = reject;
  });
  contextPromise.catch(() => undefined);
  const contextOf = (): Promise<BotHostContext> => contextPromise;
  for (const plugin of plugins) {
    for (const [name, handler] of Object.entries(plugin.jobs ?? {})) {
      if (name in jobs) throw new Error(`Bot host plugin ${plugin.id}: job ${name} repeats.`);
      jobs[name] = async (request) => handler(request, await contextOf());
    }
  }
  const pluginOperations = mergePluginMaps(plugins, (plugin) => plugin.operations);

  const reportCardOf = async (bot: HostedBot, days: number): Promise<ReportCard> => {
    const at = now();
    const since = new Date(Math.min(Date.parse(previousMonthStart(at)), at.getTime() - (days + 1) * 86_400_000)).toISOString();
    const budgetUsd = budgetOf(bot);
    return buildReportCard({ bot: bot.entry, rows: await ledgerRows(bot.entry.id, since), now: at, days, ...(budgetUsd ? { budgetUsd } : {}) });
  };

  const requireBot = (name: string): HostedBot => {
    const bot = bots.get(name);
    if (!bot) throw new Error(`No bot ${name || "(none)"} on this host.`);
    return bot;
  };

  let reconcileRef: (() => Promise<ReconcileResult>) | undefined;
  const setPaused = async (name: string, value: boolean, by: string) => {
    const bot = requireBot(name);
    await ledger.append([{ v: 1, kind: "control", id: `${name}:${now().toISOString()}`, at: now().toISOString(), host: hostId, labels: { bot: name }, bot: name, action: value ? "pause" : "resume", by } as ControlRow]);
    paused.set(name, value);
    // A resume goes through reconcile, so a routine whose file says `enabled: false` stays off.
    const changed = value ? await setBotEnabled(host!.automations, bot.entry.id, false) : ((await reconcileRef?.())?.updated.length ?? 0);
    log(`bot ${name} ${value ? "paused" : "resumed"} by ${by} (${changed} automations)`);
    return { bot: name, paused: value };
  };

  const api: BotsApi = {
    botOfSession: (id) => botNameOf(sessionOf(id)),
    list: async () =>
      Promise.all(
        [...bots.values()].map(async (bot) => {
          const mtd = await refreshSpend(bot);
          const budgetUsd = budgetOf(bot);
          const accountable = await accountableOf(bot);
          const automations = host!.automations
            .list()
            .filter((automation) => automation.labels?.bot === bot.entry.id)
            .map((automation) => ({ id: automation.id, source: automation.labels?.botSource, enabled: automation.enabled, trigger: automation.trigger.type }));
          return {
            id: bot.entry.id,
            title: bot.entry.title,
            owner: bot.entry.owner,
            extension: bot.identity,
            version: bot.version,
            valid: true,
            paused: paused.get(bot.entry.id) === true,
            agents: bot.entry.agents,
            routines: bot.entry.routines,
            kpis: (bot.entry.kpis ?? []).map((kpi) => kpi.id),
            monthToDateUsd: mtd.spentUsd,
            costUnknownTurns: mtd.costUnknownTurns,
            ...(budgetUsd ? { budgetUsd } : {}),
            ...(accountable ? { accountableKpi: accountable } : {}),
            automations,
          };
        }),
      ),
    self: async (name) => {
      const bot = requireBot(name);
      const mtd = await refreshSpend(bot);
      const budgetUsd = budgetOf(bot);
      const accountable = await accountableOf(bot);
      return { bot: name, monthToDateUsd: mtd.spentUsd, costUnknownTurns: mtd.costUnknownTurns, ...(budgetUsd ? { budgetUsd } : {}), ...(accountable ? { accountableKpi: accountable } : {}) };
    },
    history: async (name, query) => {
      requireBot(name);
      const rows = await ledger.query({ label: { key: "bot", value: name }, ...(query.kinds ? { kinds: query.kinds } : {}), ...(query.since ? { since: query.since } : {}), ...(query.until ? { until: query.until } : {}) });
      return rows.slice(-query.limit);
    },
    reportCard: async (name, days) => reportCardOf(requireBot(name), days),
    pause: (name, by) => setPaused(name, true, by),
    resume: (name, by) => setPaused(name, false, by),
    runNow: async (name, target) => {
      requireBot(name);
      if (paused.get(name)) throw new Error(`Bot ${name} is paused; resume it first.`);
      if ("job" in target && !/^(kpi:[a-z0-9][a-z0-9_.-]{0,63}|[a-z][a-zA-Z0-9]{0,63})$/.test(target.job)) throw new Error(`${target.job} is not a bot job (kpi:<id>, reportCard, budgetDaily or a plugin job).`);
      const source = "routine" in target ? `routine:${target.routine}` : target.job;
      const automation = host!.automations
        .list()
        .filter((each) => each.labels?.bot === name && each.labels?.botSource === source)
        .sort((left, right) => Number(left.labels?.botTrigger ?? 0) - Number(right.labels?.botTrigger ?? 0))[0];
      if (!automation) throw new Error(`Bot ${name} has no ${"routine" in target ? `routine ${target.routine}` : `job ${target.job}`}.`);
      // Only job automations run as jobs: an event automation (a Slack turn) needs the event that starts it.
      if ("job" in target && !automation.job) throw new Error(`${target.job} of ${name} is not a job.`);
      const started = await host!.automations.runNow(automation.id);
      if ("routine" in target) return { sessionIds: [started] };
      // A job runs to the end inside runNow; its failure is only the automation's lastError, so pass it on.
      const failure = host!.automations.get(automation.id)?.lastError;
      if (failure) throw new Error(`Job ${target.job} of ${name} failed: ${failure}`);
      return { sessionIds: [], job: automation.id };
    },
    state: {
      get: (bot, key) => runState.get(bot, key),
      put: (bot, key, value) => runState.put(bot, key, value),
      delete: (bot, key) => runState.delete(bot, key),
      list: (bot, prefix) => runState.list(bot, prefix),
    },
  };

  // Agent extensions the plugins bring (the kit's consolidator): loaded and resolvable for automations, though no bot lists them.
  const pluginExtensions = plugins.flatMap((plugin) => plugin.agentExtensions ?? []);
  const packages = new Map([...[...bots.values()].map((bot) => [bot.identity, bot.packageRoot] as const), ...pluginExtensions.map((extension) => [extension.identity, extension.packageRoot] as const)]);
  const timeoutMinutesOf = (session: SessionRecord) => {
    const name = botNameOf(session);
    const agent = session.labels?.agent;
    return name && agent ? bots.get(name)!.timeouts.get(agent) : undefined;
  };

  /** A capability's full descriptor, for the Brain extension's `memory.create` fields (which authorship step it offers). */
  const describeCapability: BrainDescribe = async (name) => {
    const found = (await host!.search(name, 5, undefined, { name, detail: "full" })) as { matches?: { capability?: { name?: string; inputSchema?: { properties?: Record<string, unknown> } } }[] } | undefined;
    return found?.matches?.find((match) => match.capability?.name === name)?.capability;
  };

  /** A plugin prompt line that did not fit the layer, told once per bot, role and line. */
  const droppedTold = new Set<string>();
  const layerOf = (bot: HostedBot, role: BotRole, monthToDateUsd: number, budgetUsd: number | undefined) =>
    botPromptLayer({
      displayName: bot.entry.identity?.displayName ?? bot.entry.title,
      owner: bot.entry.owner,
      monthToDateUsd,
      ...(budgetUsd ? { budgetUsd } : {}),
      role,
      // The Slack front's own gate (front.ts enabledFor): a manifest Slack identity plus host settings.
      ...(bot.entry.identity?.slack !== undefined && config.slack?.[bot.entry.id] !== undefined ? { speaks: true } : {}),
      lines: active().flatMap((plugin) => plugin.promptLines?.(bot, role) ?? []),
      onDropped: (line) => {
        const key = `${bot.entry.id}\u0000${role}\u0000${line}`;
        if (droppedTold.has(key)) return;
        droppedTold.add(key);
        log(`bot ${bot.entry.id}: a prompt line for its ${role} sessions did not fit the ${BOT_LAYER_MAX_CHARS}-character bot layer and is left out (${line.slice(0, 60)}...)`);
      },
    });
  /** The owner's playbook switch, live: the bot's entry changes and reconcile adds or removes its consolidation units. */
  const setPlaybook = async (name: string, enabled: boolean) => {
    const bot = requireBot(name);
    bots.set(name, { ...bot, entry: { ...bot.entry, memory: { ...bot.entry.memory, playbook: enabled } } });
    const result = await reconcileRef?.();
    log(`bot ${name} playbook ${enabled ? "on" : "off"} (${(result?.created.length ?? 0) + (result?.updated.length ?? 0) + (result?.deleted.length ?? 0)} automations changed)`);
  };

  let memoryStores: ReturnType<typeof botMemoryStores> | undefined;
  const openingTold = new Set<string>();
  const hostOptions: MarshalHostOptions = {
    workspacePath: config.workspace.root,
    workspaceName: config.workspace.name,
    stateRoot: path.join(config.stateRoot, "host"),
    runtimeRoot: path.join(config.stateRoot, "runtime"),
    worktreeRoot: path.join(config.stateRoot, "worktrees"),
    host: { id: hostId, kind: "bot-host" },
    labels: {},
    extensions: [...config.packages, ...pluginExtensions.map((extension) => extension.packageRoot)].map((packageRoot) => {
      const bot = [...bots.values()].find((each) => each.configRoot === packageRoot);
      return {
        packageRoot,
        configuration: bot
          ? {
              bot: bot.entry.id,
              stateDir: bot.stateDir,
              outDir: bot.outDir,
              workspaceRoot: config.workspace.root,
              ...(process.env.CLOUDSDK_CONFIG ? { cloudsdkConfig: process.env.CLOUDSDK_CONFIG } : {}),
              ...(config.overrides?.fixtures?.[bot.entry.id] ? { fixtures: config.overrides.fixtures[bot.entry.id] } : {}),
            }
          : undefined,
      };
    }),
    ...(options.kit === false
      ? {}
      : {
          kit: {
            parts: ["brain", "memory"],
            brain: {
              ...(config.brain?.credentialsFile ? { credentialsFile: config.brain.credentialsFile } : {}),
              ...(config.brain?.packageRoot ? { packageRoot: config.brain.packageRoot } : {}),
            },
          },
          memory: {
            store: (memoryStores = botMemoryStores((capability, input) => host!.invoke(capability, input), {
              workspace: config.workspace.name,
              botOf: botNameOf,
              roleOf,
              ownerOf: (name) => bots.get(name)!.entry.owner,
              describe: describeCapability,
              playbookOf: (name) => bots.get(name)?.entry.memory?.slice !== false && bots.get(name)?.entry.memory?.playbook !== false,
              onOpeningProblem: (name, reason) => {
                log(`bot ${name}: playbook page not used (${reason})`);
                // The work and chat stores each notice a bad page: the desk hears it once per bot and host start.
                if (openingTold.has(name)) return;
                openingTold.add(name);
                void gap(name, `${bots.get(name)?.entry.title ?? name}'s playbook page is not shown to its sessions: ${reason}. The owner should check the page row in the bot's slice.`);
              },
            })),
          },
        }),
    browser: false,
    repoRules: false,
    ...(options.query ? { query: options.query } : { provider: { id: "claude", engine: "agent-sdk" } }),
    // A bot session's runtime answers lose the memories it may not see (a `knowledge.*` answer carries every memory the owner's credential reads).
    toolCall: async (session, call, next) => {
      const result = await next();
      const name = botNameOf(session);
      if (!name || call.tool !== "runtime_exec") return result;
      // The slice route already filters the bot's own memory reads (v3 N1): its rows carry no scope or access, so the
      // knowledge filter would drop every one. Only a direct operation call is exempt; a TypeScript block stays filtered.
      if (call.args.targetType === "operation" && typeof call.args.target === "string" && sliceReads.has(call.args.target)) return result;
      const workspaceScope = `workspace:${config.workspace.name}`;
      return filterKnowledgeResult(result, { workspaceScope, slice: `${workspaceScope}/bot=${name}`, owner: bots.get(name)!.entry.owner });
    },
    permissions: {
      broker: charterBroker(charterOfSessionId, botBroker(botOfSessionId, log, toolRules, (name) => ownerMismatch.has(name), pluginMemoryWriters(plugins)), log, (name) => ownerMismatch.has(name), pluginMemoryWriters(plugins)),
      canUseTool: botCanUseTool(botOfSessionId, config.workspace.root, log),
    },
    providerSources: [
      ...(options.providerSources ?? []),
      () =>
        createBotsProvider(api, pluginOperations, {
          reserved,
          roleOf: (id) => roleOf(sessionOf(id)),
          charterRoleOf: (id) => charterRoleOf(sessionOf(id)),
          context: contextOf,
          hasBot: (name) => bots.has(name),
          offline: (name) => (offline.has(operationPlugin.get(name) ?? "") ? `${name} is off: its plugin ${operationPlugin.get(name)} did not start.` : undefined),
          memoryBlocked: (bot) => (bot === undefined ? ownerMismatch.size > 0 : ownerMismatch.has(bot)),
        }),
    ],
    prompt: {
      session: (session: SessionRecord) => {
        const name = botNameOf(session);
        if (!name) return undefined;
        const bot = bots.get(name)!;
        noteSessionStart(name, session.id);
        const charterRole = charterRoleOf(session);
        if (charterRole && charterRole !== "consolidator") return charterLayerOf(session, charterRole);
        const budgetUsd = budgetOf(bot);
        return layerOf(bot, roleOf(session)!, spend.get(name)?.spentUsd ?? 0, budgetUsd);
      },
    } as MarshalHostOptions["prompt"],
    launchOptionsFor: claudeLaunchOptions({
      tokenFile: config.claude.tokenFile,
      configDir: config.claude.configDir,
      timeoutMinutesOf,
      botOf: infoOf,
      cwd: config.workspace.root,
      now,
      log,
      onTokenProblem: (reason, session) => {
        const name = botNameOf(session);
        log(`claude token: ${reason}`);
        if (name) tokenGap(name, reason);
      },
    }),
    automations: {
      jobs,
      extensions: { resolve: (identity: string) => (packages.has(identity) ? { packageRoot: packages.get(identity)! } : undefined) },
      ledger,
      ledgerHost: hostId,
      outcomeAware: true,
      timezone: "UTC",
      ...(options.now ? { now: options.now } : {}),
      start: options.startScheduler ?? config.overrides?.scheduler ?? true,
      inputFor: async ({ automation }) => {
        const name = automation.labels?.bot;
        const bot = name ? bots.get(name) : undefined;
        if (!bot) return undefined;
        const mtd = spend.get(bot.entry.id) ?? (await refreshSpend(bot));
        const budgetUsd = budgetOf(bot);
        const accountable = await accountableOf(bot);
        return {
          bot: {
            monthToDateUsd: Math.round(mtd.spentUsd * 100) / 100,
            ...(budgetUsd ? { budgetUsd } : {}),
            costUnknownTurns: mtd.costUnknownTurns,
            ...(accountable ? { accountableKpi: { value: accountable.value, target: accountable.target ?? null, asOf: accountable.asOf ?? null } } : {}),
          },
        };
      },
    },
    onSessionEvent,
    log,
  };
  if (config.link) {
    hostOptions.link = {
      token: fs.readFileSync(config.link.tokenFile, "utf8").trim(),
      ...(config.link.bind ? { bind: config.link.bind } : {}),
      ...(config.link.port !== undefined ? { port: config.link.port } : {}),
      files: { output: config.outRoot },
    };
  }

  host = await createMarshalHost(hostOptions);
  const created = host;
  // Fail closed until the owner check has run: a routine firing between reconcile and the check must not write memories as the wrong person.
  const ownerPending = () => [...bots.values()].filter((bot) => !config.overrides?.owner?.[bot.entry.id]);
  for (const bot of ownerPending()) ownerMismatch.add(bot.entry.id);
  /** The Slack mirror wraps a bot's desk route (the route keeps its id); other plugins see the file route as is. */
  const wrapDeskRoute = (bot: string, inner: PersonRoute): PersonRoute =>
    plugins.reduce<PersonRoute>((route, plugin) => ("wrapDeskRoute" in plugin ? (plugin as SlackFrontPlugin).wrapDeskRoute(bot, route, log) : route), inner);
  /** N9.2: the Brain caller (knowledge.schema's `cloud.caller`) must be the bot's owner; otherwise one desk gap and no memory writes. */
  const checkOwners = async (running: MarshalHost) => {
    const pending = ownerPending();
    if (!pending.length) return;
    let caller: string | undefined;
    try {
      // The Brain extension reports the signed-in person in its cloud report ({ cloud: { status, caller }, result }), not at the top level.
      const schema = (await running.invoke("knowledge.schema", {})) as { cloud?: { caller?: unknown } } | undefined;
      const reported = schema?.cloud?.caller;
      caller = typeof reported === "string" && reported.trim() ? reported.trim().toLowerCase() : undefined;
    } catch (error) {
      log(`owner check: knowledge.schema failed (${error instanceof Error ? error.message : String(error)})`);
    }
    for (const bot of pending) {
      if (caller === bot.entry.owner.trim().toLowerCase()) {
        ownerMismatch.delete(bot.entry.id);
        log(`owner check: ${bot.entry.id} matched`);
        continue;
      }
      log(`owner check: ${bot.entry.id} mismatched (caller ${caller === undefined ? "unknown" : "other"}); memory writes blocked`);
      await gap(bot.entry.id, `The Brain signs in as ${caller ?? "an unknown caller"}, not as the owner ${bot.entry.owner}; ${bot.entry.title} makes no memory writes until they match.`);
    }
  };
  const reconcile = async () => {
    const result = await reconcileBots(created.automations, [...bots.values()], (name) => paused.get(name) === true, indexFile, active());
    log(`reconcile: ${result.created.length} created, ${result.updated.length} updated, ${result.deleted.length} deleted, ${result.kept.length} kept`);
    return result;
  };
  try {
    // Routes are added once the host exists (Fable r2 m2): one per bot, each over a file desk in its output folder.
    for (const bot of bots.values()) {
      await created.decisions.addRoute(
        new BotRoute(bot.entry.id, wrapDeskRoute(bot.entry.id, new FilePersonRoute(path.join(bot.outDir, "desk"), { id: `bot:${bot.entry.id}:file` })), (id) => botNameOf(sessionOf(id))),
      );
    }
    for (const bot of bots.values()) await refreshSpend(bot);
    pluginContext = {
      host: created,
      bots,
      config,
      ledger,
      runState,
      api,
      hostId,
      now,
      log,
      gap,
      session: sessionOf,
      botOfSession: (id) => botNameOf(sessionOf(id)),
      roleOfSession: (id) => roleOf(sessionOf(id)),
      isPaused: (name) => paused.get(name) === true,
      setPlaybook,
      memoryWritesBlocked: (name) => ownerMismatch.has(name),
      reconcile: async () => void (await reconcile()),
      reloadCharter,
      startsAllowed,
      breakerHeld: heldNow,
      profileOf: (name) => profiles.get(bots.get(name)?.charterProfile ?? ""),
    };
    reconcileRef = reconcile;
    // The profiles' surfaces and the composer's `low`-risk floor (n1): a bad profile fails the start, before any session runs.
    for (const [id, surface] of await resolveProfiles(config, created as never)) profiles.set(id, surface);
    for (const plugin of plugins) plugin.prepare?.(pluginContext);
    await reconcile();
    // A restart while tripped starts with the routines off (breakerHeld reads the starts on disk); keep looking until it clears.
    for (const name of bots.keys()) if (heldNow(name)) syncHeld(name);
    contextReady(pluginContext);
    for (const plugin of plugins) {
      try {
        await plugin.start?.(pluginContext);
      } catch (error) {
        const reason = error instanceof Error ? error.message : String(error);
        offline.add(plugin.id);
        log(`plugin ${plugin.id} did not start: ${reason}`);
        for (const bot of bots.values()) await gap(bot.entry.id, `The bot host's ${plugin.id} part did not start, so it is off until the host restarts: ${reason.slice(0, 300)}`);
      }
    }
    if (offline.size) await reconcile();
    // Start-time check of the prompt layer, so a plugin line that no longer fits is logged once per bot, not found by a missing rule.
    for (const bot of bots.values()) for (const role of ["work", "chat"] as const) layerOf(bot, role, spend.get(bot.entry.id)?.spentUsd ?? 0, budgetOf(bot));
    // Without a Brain (no kit, no `knowledge.schema`) a bot makes no memory writes anyway, so there is no caller to compare.
    if (options.kit !== false || created.extensions.some((extension) => extension.capabilities.includes("knowledge.schema"))) await checkOwners(created);
    else ownerMismatch.clear();
    // Which step of the authorship ladder each bot's memory writes reach (P9), once at start; a failure only means it is not known.
    if (memoryStores) {
      for (const bot of bots.values()) {
        const [store] = memoryStores({ labels: { [BOT_LABEL]: bot.entry.id } } as unknown as SessionRecord) as BotMemoryStore[];
        void store!.step().then(
          (step) => log(`bot ${bot.entry.id}: memory authorship step ${step}`),
          (error: unknown) => log(`bot ${bot.entry.id}: memory authorship step unknown (${error instanceof Error ? error.message : String(error)})`),
        );
      }
    }
  } catch (error) {
    contextFailed(error);
    // A half-started host still runs its scheduler and link: stop it before the lock is released.
    await created.dispose().catch(() => undefined);
    throw error;
  }

  const writeLiveness = () => {
    try {
      fs.writeFileSync(
        path.join(config.outRoot, "host.json"),
        JSON.stringify({ pid: process.pid, runId: created.runId, startedAt, at: now().toISOString(), bots: [...bots.keys()].map((id) => ({ id, valid: true, paused: paused.get(id) === true })) }, null, 1),
      );
    } catch (error) {
      log(`liveness: ${error instanceof Error ? error.message : String(error)}`);
    }
  };
  const startedAt = now().toISOString();
  writeLiveness();
  const liveness = setInterval(writeLiveness, LIVENESS_MS);
  liveness.unref();

  return {
    host: created,
    bots,
    ledger,
    runState,
    api,
    removedEnv,
    plugins,
    reconcile,
    async dispose() {
      clearInterval(liveness);
      for (const timer of rechecks.values()) clearTimeout(timer);
      rechecks.clear();
      for (const plugin of active()) {
        try {
          await plugin.stop?.();
        } catch (error) {
          log(`plugin ${plugin.id} stop: ${error instanceof Error ? error.message : String(error)}`);
        }
      }
      await created.dispose();
    },
  };
}

export type { BotEntry, LedgerRow };
