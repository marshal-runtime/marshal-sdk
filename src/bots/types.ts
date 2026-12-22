import type { TurnOutcomeKind } from "../agent-port.js";

/**
 * Bots (`contributes.bots`): an owned, named binding over agents and routine files a package already declares, with an
 * owner, display fields, a memory slice, a budget, KPIs, a ledger partition and a pause switch. The runtime checks only
 * the envelope; `readExtensionBots` (core) validates the meaning; the bot host (host) runs them on HostAutomations.
 *
 * This file is the contract between the core (Lane A) and the host (Lane B). Only the core's owner changes it.
 */

/** Labels every bot automation and session carries (host labels and launch labels). */
export const BOT_LABEL = "bot";
export const BOT_EXTENSION_LABEL = "botExtension";
export const BOT_VERSION_LABEL = "botVersion";

/**
 * A bot session's role (v3 C7), carried as a label: `work` (the bot's own routines, the default when absent), `chat`
 * (a Slack turn) or `consolidator` (the host kit's nightly memory run). The broker's allow-list is chosen by it.
 */
export const BOT_ROLE_LABEL = "botRole";
export const BOT_ROLES = ["work", "chat", "consolidator"] as const;
export type BotRole = (typeof BOT_ROLES)[number];

/** The memory tiers of a bot's slice (v3 §2.1): child scopes with a pinned Brain category; no slice row is a decision. */
export const BOT_MEMORY_TIERS = { episode: "context", pattern: "fact", page: "fact" } as const;
export type BotMemoryTier = keyof typeof BOT_MEMORY_TIERS;

/** Graph kinds a bot may declare it watches (v3 §1.2, the `watches` edge). */
export const BOT_WATCH_KINDS = ["airflow_dag", "dbt_model", "table"] as const;
export type BotWatchKind = (typeof BOT_WATCH_KINDS)[number];

export const KPI_UNITS = ["ratio", "percent", "count", "minutes", "usd"] as const;
export type KpiUnit = (typeof KPI_UNITS)[number];

/** The default budget thresholds, as fractions of `monthlyUsd`. Past the last one a notice comes every further +0.5. */
export const DEFAULT_ALERT_AT = [0.5, 0.8, 1.0] as const;

export interface BotEntry {
  id: string;
  title: string;
  description: string;
  /** The owner's email: decisions, questions and budget notices go to the bot's route for this person. */
  owner: string;
  /** Agent ids of this package (each with `promptMode: "append"` and an explicit `mcpServers`). */
  agents: string[];
  /** Package-relative routine files (`<id>.yaml`); the routine id is the filename without its extension. */
  routines: string[];
  identity?: {
    displayName: string;
    handle?: string;
    /** The bot's own Slack app (v3 §3.1): only the public app id; tokens live in the host's config. `agent` answers Slack turns. */
    slack?: { appId: string; agent: string };
  };
  /**
   * Default `{slice: true, playbook: true}`: the bot's memories live in `workspace:<ws>/bot=<id>`; `playbook: false`
   * turns off the nightly consolidation and the playbook page (v3 §2.5).
   */
  memory?: { slice?: boolean; playbook?: boolean };
  budget?: { monthlyUsd: number; alertAt?: number[] };
  kpis?: BotKpi[];
  /** Graph nodes the bot watches (v3 §1.2), at most 64; ids as the graph names them (`airflow_dag:<id>`). */
  watches?: { kind: BotWatchKind; id: string }[];
}

export interface BotKpi {
  id: string;
  title: string;
  unit: KpiUnit;
  better: "up" | "down";
  target?: number;
  /** Exactly one KPI per bot is `accountable` and `primary`; every other one is `context`. */
  role: "accountable" | "context";
  primary?: boolean;
  /** A capability of this package that returns a `KpiMeasurement`. */
  measure: { capability: string; input?: Record<string, unknown> };
  /** Five-field cron, UTC (the routine cron rule). */
  schedule: string;
  /** `^\d{1,4}(h|d)$`, e.g. `24h`, `7d`. */
  window: string;
}

/** One package's bots, validated against its agents and routines. */
export interface ExtensionBots {
  identity: string;
  version: string;
  packageRoot: string;
  bots: BotEntry[];
}

export class BotEntryError extends Error {
  readonly code = "invalid-request";
}

/** What a KPI measure capability returns. `sampleSize` is the number of rows actually read. */
export interface KpiMeasurement {
  value: number | null;
  sampleSize: number;
  asOf: string;
  detail?: Record<string, unknown>;
  error?: string;
}

/** How a run's root turn ended: from the session's structured outcome, never from text. */
export type RunOutcome = TurnOutcomeKind;

// ---------------------------------------------------------------------------------------------------------------------
// Ledger: append-only, one durable record per bot and automation. Rows carry the automation's labels, so the engine
// writes fire and run rows without knowing about bots.

export interface LedgerBase {
  v: 1;
  kind: string;
  id: string;
  at: string;
  host: string;
  automationId?: string;
  labels?: Record<string, string>;
}

/** `skipped`: a host job that ended before any model turn because nothing changed (the consolidation skip, v3 §2.4). */
export type JobOutcome = RunOutcome | "skipped";

export interface FireRow extends LedgerBase {
  kind: "fire";
  trigger: string;
  decision: "go" | "hold" | "skip";
}

export interface RunRow extends LedgerBase {
  kind: "run";
  trigger: string;
  state: "started" | "finished" | "failed";
  outcome?: JobOutcome;
  /** The backend result's subtype (`error_max_turns`, `error_max_budget_usd`, ...) when the turn ended in error. */
  subtype?: string;
  /** The backend's terminal reason (e.g. `api_error`) when it gave one: a login failure is keyed on this, not on text. */
  terminalReason?: string;
  /** The HTTP status of an API error, when the backend gave one. */
  apiErrorStatus?: number;
  /** False when a turn of the run ended without a result (cut off), so its cost is not known. */
  costKnown?: boolean;
  agent?: string;
  sessionId?: string;
  finishedAt?: string;
  error?: string;
}

/**
 * A session's cumulative usage, restated on each idle. `costUsd` is the backend's own figure (`SessionUsage.costUsd`),
 * which is API-equivalent on a subscription too. Cut-off turns have tokens but no result, hence no cost: they are counted
 * in `costUnknownTurns`.
 */
export interface CostRow extends LedgerBase {
  kind: "cost";
  sessionId: string;
  rootSessionId: string;
  model: string;
  costUsd: number;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  costUnknownTurns: number;
}

export interface KpiRow extends LedgerBase {
  kind: "kpi";
  bot: string;
  kpi: string;
  value: number | null;
  sampleSize: number;
  window: string;
  asOf: string;
  error?: string;
  /** n2: a routine-reported value; it carries evidence ids. Measured rows have neither. */
  source?: "reported";
  evidence?: string[];
  /** A test value measured for a KPI proposal (as the bot, kpi role); it is not part of the KPI's history. */
  test?: true;
}

export interface BudgetRow extends LedgerBase {
  kind: "budget";
  bot: string;
  /** `YYYY-MM`, UTC. */
  month: string;
  budgetUsd: number;
  threshold: number;
  spentUsd: number;
  deskEntryId: string;
}

export interface ControlRow extends LedgerBase {
  kind: "control";
  bot: string;
  action: "pause" | "resume";
  by: string;
}

/** One change of a consolidation, as the receipt keeps it: ids and versions, never text. */
export interface ConsolidationReceipt {
  op: number;
  kind: "merge" | "promote" | "retire" | "rehome" | "proposeTeam" | "page";
  ok: boolean;
  /** The rows the change took (its sources, the retired row, the page's old row). */
  ids: string[];
  /** The row it created or wrote. */
  created?: string;
  before?: Record<string, number | null>;
  after?: Record<string, number | null>;
  /** Links the cap of 50 cut from a new pattern. */
  droppedLinks?: number;
  /** Source rows the change meant to retire that were not retired (already gone, or a step after the create failed). */
  notRetired?: string[];
  /** The desk question a `proposeTeam` asked. */
  question?: string;
  /** Why it failed: the error code (`bot_write_refused`, `pattern_changed`, ...). */
  code?: string;
}

/** The nightly memory consolidation's own record (v3 §2.4): what was listed, what was written, why a night did nothing. */
export interface ConsolidationRow extends LedgerBase {
  kind: "consolidation";
  bot: string;
  phase: "list" | "apply" | "refused" | "skipped" | "failed" | "noplan" | "promotion" | "restore";
  sessionId?: string;
  /** What the listing showed, and what it dropped (not the owner's alone) or left for another night. */
  listed?: number;
  dropped?: number;
  deferred?: number;
  sourceHash?: string;
  receipts?: ConsolidationReceipt[];
  /** A skipped or failed night's reason; a refused plan's check names (never row text). A `restore` row: the row id and version. */
  reason?: string;
  /** Who asked, for a `restore` the owner ran by hand. */
  by?: string;
  diagnostics?: string[];
}

export type LedgerRow = FireRow | RunRow | CostRow | KpiRow | BudgetRow | ControlRow | ConsolidationRow;
export type LedgerKind = LedgerRow["kind"];

export interface LedgerQuery {
  kinds?: LedgerKind[];
  /** Rows whose `labels[key] === value`, or (for kpi, budget and control rows) whose `bot === value` when key is `bot`. */
  label?: { key: string; value: string };
  automationId?: string;
  /** ISO time, inclusive. Also picks the month files read; without it, every month file is read. */
  since?: string;
  /** ISO time, exclusive. Without it, every month file from `since` on is read. */
  until?: string;
  limit?: number;
  /**
   * Every matching row, not only the newest per `(kind, id)`. Cost rows restate a session's running total under one id,
   * so `monthToDate` and `buildReportCard` need every one of them to split a session's cost across days and months.
   */
  every?: boolean;
}

export interface LedgerStore {
  append(rows: readonly LedgerRow[]): Promise<void>;
  /** The newest row per `(kind, id)` (every row with `every`) over every month file in range, oldest first. */
  query(q: LedgerQuery): Promise<LedgerRow[]>;
}

// ---------------------------------------------------------------------------------------------------------------------
// Run state: bot-scoped, shared by the bot's agents, atomic per key.

/** `^[a-z0-9][a-z0-9._/-]{0,127}$`; an optional `<agent>/` prefix namespaces a key. */
export const RUN_STATE_KEY = /^[a-z0-9][a-z0-9._/-]{0,127}$/;
export const RUN_STATE_MAX_VALUE_BYTES = 256 * 1024;
export const RUN_STATE_MAX_KEYS = 500;

export interface RunStateStore {
  get(bot: string, key: string): Promise<unknown | undefined>;
  put(bot: string, key: string, value: unknown): Promise<void>;
  delete(bot: string, key: string): Promise<void>;
  list(bot: string, prefix?: string): Promise<string[]>;
}

// ---------------------------------------------------------------------------------------------------------------------
// Budget: report-only. The core computes; the host writes the desk entry first, then the budget row.

export interface MonthToDate {
  bot: string;
  month: string;
  spentUsd: number;
  costUnknownTurns: number;
  /** Spend per agent (from the root session's run row), for the notice text. */
  byAgent: Record<string, number>;
  runs: number;
}

/** A threshold newly crossed: the highest one only. The host records `text` as a desk gap, then appends `row`. */
export interface BudgetNotice {
  threshold: number;
  text: string;
  /** The row to append once the desk entry exists (`deskEntryId` filled by the host). */
  row: Omit<BudgetRow, "deskEntryId" | "at" | "host">;
}

// ---------------------------------------------------------------------------------------------------------------------
// Report card.

export interface ReportCardDay {
  day: string;
  accountable?: { value: number | null; target?: number };
  context: Record<string, number | null>;
  /** `failed` counts every run that ended failed; `cancelled` and `error` split those by outcome (a subset of failed). */
  runs: { finished: number; skipped: number; failed: number; cancelled: number; error: number };
  costUsd: number;
  costPerCompletedRunUsd: number | null;
  costUnknownTurns: number;
}

export interface ReportCardData {
  bot: string;
  generatedAt: string;
  days: ReportCardDay[];
  monthToDate: MonthToDate;
  budgetUsd?: number;
  accountable?: { kpi: string; title: string; value: number | null; target?: number; asOf?: string; changeOverWindow?: number | null };
  /** Always "API-equivalent, reported by the backend". */
  costBasis: string;
}

export interface ReportCard {
  markdown: string;
  data: ReportCardData;
}
