import { createHash } from "node:crypto";

import type { Charter, CharterKpi } from "./charter.js";

/**
 * The bot store (DESIGN-v4 §5): a bot's live definition, versioned, in two parts under one root per bot. `host/` is written
 * only by the host (a seed copy, the factory, an owner's click, the one-time import); no session tool or credential can
 * write it. `state/` is the session-writable run state of v3 (`marshal.bots.state.*`) and is not part of this store.
 *
 * Keys are relative to the bot's root, so the same layout lives on the SDK host (a folder) and on zyg-agents (a bucket prefix).
 */
export const botStoreKeys = (bot: string) => ({
  bot,
  charter: "host/charter.json",
  soul: "host/soul.md",
  history: (version: number) => `host/history/${version}.json`,
  proposal: (id: string) => `host/proposals/${id}.json`,
  routine: (id: string) => `host/routines/${id}.json`,
  /** Named in the layout, written by later steps (V3 and V4), not by V2. */
  reserved: ["host/kpis/", "host/notebook.json", "host/people/"] as readonly string[],
});

/** The SDK host's root for a bot: `<stateRoot>/bots/<id>/`, beside the Slack store (`host/slack/`) and the run state (`state/`). */
export const sdkBotRoot = (stateRoot: string, bot: string): string => `${stateRoot.replace(/\/+$/, "")}/bots/${bot}`;

/** zyg-agents' prefix for a bot in the records bucket (V5 implements the bucket side; V2 only names it). */
export const zygAgentsBotPrefix = (bot: string): string => `wakes/bots/${bot}/`;

export type ChangeSource =
  | { kind: "seed" }
  | { kind: "import" }
  | { kind: "factory"; slackTs?: string }
  | { kind: "click"; slackTs?: string; proposalId?: string };

/** What a version holds: the charter without its soul (a seed names a file; the store keeps the text in `soul`). */
export interface BotSnapshot {
  charter: Omit<Charter, "soul">;
  soul: string;
}

export interface StoredBot extends BotSnapshot {
  version: number;
  updatedBy: string;
  updatedAt: string;
}

export interface HistoryRow {
  version: number;
  by: string;
  at: string;
  source: ChangeSource;
  before: BotSnapshot | null;
  after: BotSnapshot;
}

export interface BotChange {
  charter?: Omit<Charter, "soul">;
  soul?: string;
}

export interface WriteOptions {
  expectedVersion: number;
  by: string;
  source: ChangeSource;
}

export type ProposalKind = "soul" | "kpi" | "charter" | "routine";

export interface Proposal {
  id: string;
  kind: ProposalKind;
  /** The exact new value the card showed: the soul text, the KPI list, the whole charter (without soul) or a routine record. */
  after: unknown;
  why: string;
  by: string;
  digest: string;
  baseVersion: number;
  status: "open" | "applied" | "declined";
  createdAt: string;
  appliedVersion?: number;
}

export interface ImportedRoutine {
  id: string;
  title: string;
  schedules?: string[];
  timezone?: string;
  events?: string[];
  manual?: boolean;
  /** The agent's task text, kept as the routine's own note (never system text). */
  task: string;
  tier: "tier1";
  importedFrom: { package: string; routine: string; agent: string };
  version: 1;
}

export class BotStoreError extends Error {
  constructor(
    readonly code: "conflict" | "refused" | "not-found" | "invalid",
    message: string,
  ) {
    super(message);
    this.name = "BotStoreError";
  }
}

export interface BotStore {
  read(bot: string): StoredBot | undefined;
  write(bot: string, change: BotChange, options: WriteOptions): HistoryRow;
  propose(bot: string, input: { kind: ProposalKind; after: unknown; why: string; by: string }): Proposal;
  readProposal(bot: string, id: string): Proposal | undefined;
  apply(bot: string, proposalId: string, digest: string, options: { clicker: string }): HistoryRow;
  decline(bot: string, proposalId: string, options: { clicker: string }): Proposal;
  history(bot: string): HistoryRow[];
  routines(bot: string): ImportedRoutine[];
}

/** Stable JSON: object keys sorted, so a digest does not depend on key order. */
export function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (value !== null && typeof value === "object") {
    const entries = Object.entries(value as Record<string, unknown>)
      .filter(([, item]) => item !== undefined)
      .sort(([left], [right]) => (left < right ? -1 : 1));
    return `{${entries.map(([key, item]) => `${JSON.stringify(key)}:${canonicalJson(item)}`).join(",")}}`;
  }
  return JSON.stringify(value) ?? "null";
}

/** The sha256 a proposal is pinned by: of the exact value the owner was shown. */
export const proposalDigest = (after: unknown): string => createHash("sha256").update(canonicalJson(after)).digest("hex");

export type { Charter, CharterKpi };
