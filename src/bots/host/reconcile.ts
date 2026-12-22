import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";

import type { AutomationInput, HostAutomations } from "../../automations.js";
import { parseRoutineFile, routineAutomations } from "../../routine-file.js";
import { BOT_ROLE_LABEL, type BotEntry } from "../types.js";
import { HOST_UNIT_SOURCES, type BotHostPlugin } from "./plugins.js";

/** One bot as the host loaded it from its package. */
export interface LoadedBot {
  entry: BotEntry;
  identity: string;
  version: string;
  packageRoot: string;
}

/** Job ids the bot host registers (C3). */
export const BOT_JOBS = { kpi: "bot.kpi", reportCard: "bot.reportCard", budgetDaily: "bot.budgetDaily" } as const;
export const REPORT_CARD_SCHEDULE = "0 6 * * *";
export const BUDGET_DAILY_SCHEDULE = "10 6 * * *";

interface IndexEntry {
  bot: string;
  source: string;
  triggerIndex: number;
  signature: string;
}

interface Unit {
  bot: string;
  source: string;
  triggerIndex: number;
  signature: string;
  input: AutomationInput;
}

export interface ReconcileResult {
  created: string[];
  updated: string[];
  deleted: string[];
  kept: string[];
}

const sha = (...parts: (string | Buffer)[]) => {
  const hash = createHash("sha256");
  for (const part of parts) hash.update(part).update("\u0000");
  return hash.digest("hex");
};

/** The labels every automation and session of a bot carries (DESIGN §2); `botSource`/`botTrigger` find it again without the index. */
export function botLabels(bot: LoadedBot, source: string, triggerIndex: number): Record<string, string> {
  return { bot: bot.entry.id, botExtension: bot.identity, botVersion: bot.version, botSource: source, botTrigger: String(triggerIndex) };
}

/**
 * Every automation one bot declares: its routines' triggers, a job per KPI, the report card and the daily budget check,
 * then each plugin's units (labelled with their `botRole`).
 */
export function declaredUnits(bot: LoadedBot, enabled: boolean, plugins: readonly BotHostPlugin[] = []): Unit[] {
  const units: Unit[] = [];
  for (const file of bot.entry.routines) {
    const absolute = path.join(bot.packageRoot, file);
    const bytes = fs.readFileSync(absolute);
    const id = path.basename(file).replace(/\.ya?ml$/, "");
    const parsed = parseRoutineFile(id, bytes.toString("utf8"));
    if (!parsed.ok) throw new Error(`${bot.identity}: routine ${file}: ${parsed.error}`);
    const source = `routine:${id}`;
    routineAutomations(parsed.routine).forEach((input, triggerIndex) => {
      units.push({
        bot: bot.entry.id,
        source,
        triggerIndex,
        signature: sha(bytes, String(triggerIndex), bot.version),
        input: { ...input, labels: botLabels(bot, source, triggerIndex), enabled: parsed.routine.enabled && enabled },
      });
    });
  }
  for (const kpi of bot.entry.kpis ?? []) {
    const source = `kpi:${kpi.id}`;
    units.push({
      bot: bot.entry.id,
      source,
      triggerIndex: 0,
      signature: sha(JSON.stringify(kpi), bot.version),
      input: {
        name: `${bot.entry.identity?.displayName ?? bot.entry.id} KPI ${kpi.id}`,
        job: { id: BOT_JOBS.kpi, input: { bot: bot.entry.id, kpi: kpi.id } },
        triggerType: "schedule",
        schedule: kpi.schedule,
        timezone: "UTC",
        labels: botLabels(bot, source, 0),
        enabled,
      } as AutomationInput,
    });
  }
  for (const [source, job, schedule] of [
    ["reportCard", BOT_JOBS.reportCard, REPORT_CARD_SCHEDULE],
    ["budgetDaily", BOT_JOBS.budgetDaily, BUDGET_DAILY_SCHEDULE],
  ] as const) {
    units.push({
      bot: bot.entry.id,
      source,
      triggerIndex: 0,
      signature: sha(source, schedule, bot.version),
      input: {
        name: `${bot.entry.identity?.displayName ?? bot.entry.id} ${source}`,
        job: { id: job, input: { bot: bot.entry.id } },
        triggerType: "schedule",
        schedule,
        timezone: "UTC",
        labels: botLabels(bot, source, 0),
        enabled,
      } as AutomationInput,
    });
  }
  const taken = new Set(units.map((unit) => keyOf(unit.bot, unit.source, unit.triggerIndex)));
  for (const plugin of plugins) {
    for (const unit of plugin.units?.(bot, enabled) ?? []) {
      if (HOST_UNIT_SOURCES.test(unit.source)) throw new Error(`Plugin ${plugin.id}: source ${unit.source} is one of the host's own.`);
      const key = keyOf(bot.entry.id, unit.source, unit.triggerIndex);
      if (taken.has(key)) throw new Error(`Plugin ${plugin.id}: source ${unit.source} trigger ${unit.triggerIndex} of bot ${bot.entry.id} is already taken.`);
      taken.add(key);
      units.push({
        bot: bot.entry.id,
        source: unit.source,
        triggerIndex: unit.triggerIndex,
        signature: unit.signature,
        // A paused bot's unit is off whatever the plugin set: the pause switch does not depend on each plugin.
        input: { ...unit.input, enabled: unit.input.enabled !== false && enabled, labels: { ...unit.labels, ...botLabels(bot, unit.source, unit.triggerIndex), [BOT_ROLE_LABEL]: unit.role } },
      });
    }
  }
  return units;
}

const keyOf = (bot: string, source: string, triggerIndex: number) => `${bot}\u0000${source}\u0000${triggerIndex}`;

function readIndex(file: string): Record<string, IndexEntry> {
  try {
    const value = JSON.parse(fs.readFileSync(file, "utf8")) as unknown;
    return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, IndexEntry>) : {};
  } catch {
    return {};
  }
}

/**
 * DESIGN C3. Makes the host's automations match the declared bots: the same unit with the same signature is kept (its
 * enabled flag set to `routine.enabled && !paused`), a changed one is replaced (its run history lives in the ledger),
 * a new one is created, and any bot automation no declaration owns is deleted. Units are found by their labels, so a
 * lost index recreates nothing twice. Idempotent across restarts.
 */
export async function reconcileBots(
  automations: HostAutomations,
  bots: readonly LoadedBot[],
  paused: (bot: string) => boolean,
  indexFile: string,
  plugins: readonly BotHostPlugin[] = [],
): Promise<ReconcileResult> {
  const index = readIndex(indexFile);
  const result: ReconcileResult = { created: [], updated: [], deleted: [], kept: [] };
  const existing = new Map<string, string>();
  for (const automation of automations.list()) {
    const labels = automation.labels ?? {};
    if (!labels.bot) continue;
    const key = keyOf(labels.bot, labels.botSource ?? "", Number(labels.botTrigger ?? -1));
    if (existing.has(key)) {
      await automations.delete(automation.id);
      delete index[automation.id];
      result.deleted.push(automation.id);
      continue;
    }
    existing.set(key, automation.id);
  }
  const claimed = new Set<string>();
  for (const bot of bots) {
    for (const unit of declaredUnits(bot, !paused(bot.entry.id), plugins)) {
      const key = keyOf(unit.bot, unit.source, unit.triggerIndex);
      const id = existing.get(key);
      const current = id ? automations.get(id) : undefined;
      if (current && index[current.id]?.signature === unit.signature) {
        claimed.add(current.id);
        if (current.enabled !== (unit.input.enabled !== false)) {
          await automations.update(current.id, { enabled: unit.input.enabled !== false });
          result.updated.push(current.id);
        } else result.kept.push(current.id);
        continue;
      }
      if (current) {
        await automations.delete(current.id);
        delete index[current.id];
        result.deleted.push(current.id);
      }
      const created = await automations.create(unit.input, "bot-host");
      index[created.id] = { bot: unit.bot, source: unit.source, triggerIndex: unit.triggerIndex, signature: unit.signature };
      claimed.add(created.id);
      result.created.push(created.id);
    }
  }
  for (const id of existing.values()) {
    if (claimed.has(id) || !automations.get(id)) continue;
    await automations.delete(id);
    delete index[id];
    result.deleted.push(id);
  }
  for (const id of Object.keys(index)) if (!automations.get(id)) delete index[id];
  fs.mkdirSync(path.dirname(indexFile), { recursive: true });
  const temporary = `${indexFile}.tmp-${process.pid}`;
  fs.writeFileSync(temporary, JSON.stringify(index, null, 1));
  fs.renameSync(temporary, indexFile);
  return result;
}

/** Sets every automation of a bot enabled or not (the pause switch, DESIGN §7). A run already in flight is not cancelled. */
export async function setBotEnabled(automations: HostAutomations, bot: string, enabled: boolean): Promise<number> {
  let changed = 0;
  for (const automation of automations.list()) {
    if (automation.labels?.bot !== bot || automation.enabled === enabled) continue;
    await automations.update(automation.id, { enabled });
    changed += 1;
  }
  return changed;
}
