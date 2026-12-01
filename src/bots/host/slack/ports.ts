import type { ReportCardData } from "../../types.js";
import type { BotHostContext } from "../plugins.js";
import type { SlackCommandPorts } from "./commands.js";

/** Where a bot's extension keeps its incidents in run state; the `/<bot> incidents` command lists id and state only. */
export const INCIDENT_PREFIX = "ext/incidents/";

const usd = (value: unknown) => (typeof value === "number" ? `$${value.toFixed(2)}` : "n/a");

/** The `/<bot>` commands' data, read from the running host: no model, no session, $0. */
export function hostCommandPorts(context: BotHostContext): SlackCommandPorts {
  return {
    async status(bot) {
      const row = (await context.api.list()).find((item) => item.id === bot);
      if (!row) return `${bot}: not on this host`;
      const budget = typeof row.budgetUsd === "number" ? ` of ${usd(row.budgetUsd)}` : "";
      const kpi = row.accountableKpi as { value?: number | null; target?: number | null } | undefined;
      const accountable = kpi ? ` · accountable KPI ${kpi.value ?? "n/a"}${kpi.target != null ? ` (target ${kpi.target})` : ""}` : "";
      return `owner ${String(row.owner)} · ${row.paused ? "paused" : "running"} · ${usd(row.monthToDateUsd)}${budget} this month${accountable}`;
    },
    async kpis(bot) {
      const card = (await context.api.reportCard(bot, 7)) as unknown as { data: ReportCardData };
      const accountable = card.data.accountable;
      const lines = accountable ? [`${accountable.title}: ${accountable.value ?? "n/a"}${accountable.target != null ? ` (target ${accountable.target})` : ""}`] : [];
      const today = card.data.days.at(-1);
      for (const [name, value] of Object.entries(today?.context ?? {})) lines.push(`${name}: ${value ?? "n/a"}`);
      return lines.length ? lines.join("\n") : "No KPI values yet.";
    },
    async incidents(bot) {
      const keys = await context.runState.list(bot, INCIDENT_PREFIX);
      if (!keys.length) return "No incidents.";
      const lines: string[] = [];
      for (const key of keys.slice(0, 20)) {
        const value = (await context.runState.get(bot, key)) as { state?: unknown } | undefined;
        lines.push(`${key.slice(INCIDENT_PREFIX.length)}: ${typeof value?.state === "string" ? value.state : "unknown"}`);
      }
      return lines.join("\n");
    },
    pause: async (bot, by) => void (await context.api.pause(bot, by)),
    resume: async (bot, by) => void (await context.api.resume(bot, by)),
  };
}
