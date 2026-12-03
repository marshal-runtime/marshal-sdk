import { readExtensionAgents, readPackageFile } from "../../agent-entries.js";
import { parseRoutineFile } from "../../routine-file.js";
import { BotStoreError, type ImportedRoutine } from "../core/bot-store.js";
import { CHARTER_TEXT_MAX_CHARS, type Charter, type CharterKpi } from "../core/charter.js";
import { BotEntryError, type BotEntry, type ExtensionBots } from "../types.js";
import type { FileBotStore } from "./file-bot-store.js";

const slug = (value: string): string => value.toLowerCase().replace(/[^a-z0-9._-]+/g, "-").replace(/^[^a-z0-9]+/, "").replace(/-+$/, "").slice(0, 64) || "package";

/** A v3 bot's KPIs as charter KPIs: the title becomes the question, the accountable KPI is the primary one. */
function charterKpis(entry: BotEntry): CharterKpi[] {
  return (entry.kpis ?? []).map((kpi) => ({
    id: kpi.id,
    question: kpi.title,
    unit: kpi.unit,
    better: kpi.better,
    ...(kpi.target !== undefined ? { target: kpi.target } : {}),
    ...(kpi.role === "accountable" ? { primary: true } : {}),
    measure: { capability: kpi.measure.capability, ...(kpi.measure.input ? { input: kpi.measure.input } : {}) },
  }));
}

export interface ImportResult {
  imported: boolean;
  routines: string[];
}

/**
 * The one-time import of a v3 bot (DESIGN-v4 §5, m10): its owner, identity and KPIs become a charter, and each routine file
 * becomes one `host/routines/<rid>.json` whose task is the routine's agent's task text, tier1. It runs only when the store
 * has no charter, and records `source.kind: "import"`. Charters that start as charters never get routines. The budget, the
 * agents and the Slack agent are not carried (reserved or replaced by the host's roles).
 */
export function importV3Bot(declared: ExtensionBots, entry: BotEntry, store: FileBotStore, by = "import"): ImportResult {
  if (store.read(entry.id)) return { imported: false, routines: [] };
  const agents = new Map(readExtensionAgents(declared.packageRoot).agents.map((agent) => [agent.id, agent]));
  const routines: ImportedRoutine[] = entry.routines.map((file) => {
    const id = file.split("/").at(-1)!.replace(/\.ya?ml$/, "");
    const parsed = parseRoutineFile(id, readPackageFile(declared.packageRoot, file, `${declared.identity}: routine ${file}`));
    if (!parsed.ok) throw new BotEntryError(`${declared.identity}: routine ${file}: ${parsed.error}.`);
    if (!("extension" in parsed.routine.body)) throw new BotEntryError(`${declared.identity}: routine ${file} has no extension body.`);
    const agentId = parsed.routine.body.extension.agent;
    const agent = agents.get(agentId);
    if (!agent) throw new BotEntryError(`${declared.identity}: routine ${file} starts unknown agent "${agentId}".`);
    const task = agent.task ? readPackageFile(declared.packageRoot, agent.task, `${declared.identity}: agent "${agentId}" task`) : agent.description;
    const triggers = parsed.routine.triggers;
    // zyg-agents' event objects are data this host ignores; only named events are imported.
    const namedEvents = triggers.events.filter((event): event is string => typeof event === "string");
    return {
      id,
      title: parsed.routine.title,
      ...(triggers.schedules.length ? { schedules: [...triggers.schedules], timezone: triggers.timezone } : {}),
      ...(namedEvents.length ? { events: namedEvents } : {}),
      manual: triggers.manual,
      task,
      tier: "tier1" as const,
      importedFrom: { package: declared.identity, routine: file, agent: agentId },
      version: 1 as const,
    };
  });
  const charter: Omit<Charter, "soul"> = {
    id: entry.id,
    owner: entry.owner,
    identity: { displayName: entry.identity?.displayName ?? entry.title, ...(entry.identity?.handle ? { handle: entry.identity.handle } : {}), ...(entry.identity?.slack ? { slack: { appId: entry.identity.slack.appId } } : {}) },
    ...(entry.description ? { purpose: entry.description.slice(0, CHARTER_TEXT_MAX_CHARS) } : {}),
    kpis: charterKpis(entry),
    profile: slug(declared.identity),
    senders: [],
  };
  // Routines first, charter last: the charter is the commit, so a crash in between lets the import run again (an existing routine file is fine).
  for (const routine of routines) store.putRoutine(entry.id, routine);
  try {
    store.write(entry.id, { charter, soul: "" }, { expectedVersion: 0, by, source: { kind: "import" } });
  } catch (error) {
    if (error instanceof BotStoreError && error.code === "conflict") return { imported: false, routines: [] };
    throw error;
  }
  return { imported: true, routines: routines.map((routine) => routine.id) };
}
