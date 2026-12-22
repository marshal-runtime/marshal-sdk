// The notebook (DESIGN-v4 §3, n9): a bot's standing picture, written only by the host from the ledger and the store. A
// session reads it in its prompt and never writes it. Pure and portable; the SDK host keeps it at `host/notebook.json`.

export const NOTEBOOK_NOTABLE_MAX = 10;
export const NOTEBOOK_ASKS_MAX = 50;
export const NOTEBOOK_TEXT_MAX = 600;

export interface OpenAsk {
  /** The Slack user the ask was made to. */
  person: string;
  text: string;
  at: string;
  /** The conversation key it was asked in. */
  key: string;
  status: "open" | "closed";
}

export interface NotebookRoutine {
  id: string;
  title: string;
  last?: { at: string; status: string; summary?: string };
}

export interface NotebookKpi {
  id: string;
  question: string;
  latest?: number;
  unit?: string;
  target?: number;
  asOf?: string;
}

export interface NotebookWorker {
  id: string;
  task: string;
  startedAt: string;
  /** The conversation key that asked for it. */
  askedBy?: string;
}

export interface NotableResult {
  at: string;
  source: string;
  summary: string;
}

export interface Notebook {
  version: 1;
  updatedAt: string;
  asks: OpenAsk[];
  routines: NotebookRoutine[];
  kpis: NotebookKpi[];
  workers: NotebookWorker[];
  notable: NotableResult[];
}

export const emptyNotebook = (now: string): Notebook => ({ version: 1, updatedAt: now, asks: [], routines: [], kpis: [], workers: [], notable: [] });

const clip = (text: string, max = NOTEBOOK_TEXT_MAX): string => {
  const flat = text.replace(/\s+/g, " ").trim();
  return [...flat].length > max ? `${[...flat].slice(0, max - 1).join("")}…` : flat;
};

const dayOf = (iso: string): string => iso.slice(0, 10);

/** The per-person rule: at most one ask per person per UTC day, asked or answered. */
export function canAsk(notebook: Notebook, person: string, now: string): boolean {
  return !notebook.asks.some((ask) => ask.person === person && dayOf(ask.at) === dayOf(now));
}

/**
 * Records an ask a composer attached to its reply (`slack.reply {ask}`). Refused (undefined) when this person was already asked
 * today; the host drops the `ask` and still sends the reply.
 */
export function recordAsk(notebook: Notebook, input: { person: string; text: string; key: string }, now: string): Notebook | undefined {
  if (!canAsk(notebook, input.person, now)) return undefined;
  const ask: OpenAsk = { person: input.person, text: clip(input.text), at: now, key: input.key, status: "open" };
  return { ...notebook, updatedAt: now, asks: [...notebook.asks, ask].slice(-NOTEBOOK_ASKS_MAX) };
}

/** A person's reply closes that person's open asks. */
export function closeAsks(notebook: Notebook, person: string, now: string): Notebook {
  if (!notebook.asks.some((ask) => ask.person === person && ask.status === "open")) return notebook;
  return { ...notebook, updatedAt: now, asks: notebook.asks.map((ask) => (ask.person === person && ask.status === "open" ? { ...ask, status: "closed" as const } : ask)) };
}

export function addNotable(notebook: Notebook, result: NotableResult, now: string): Notebook {
  return { ...notebook, updatedAt: now, notable: [...notebook.notable, { ...result, summary: clip(result.summary) }].slice(-NOTEBOOK_NOTABLE_MAX) };
}

/** What the host knows when it rebuilds the bot-level parts. Asks are kept from the previous notebook. */
export interface NotebookFacts {
  routines: readonly NotebookRoutine[];
  kpis: readonly NotebookKpi[];
  workers: readonly NotebookWorker[];
}

export function refreshNotebook(previous: Notebook, facts: NotebookFacts, now: string): Notebook {
  return { ...previous, updatedAt: now, routines: [...facts.routines], kpis: [...facts.kpis], workers: [...facts.workers] };
}

/** n9: one person's view of the notebook: their own open asks plus the bot-level facts, never anyone else's asks. */
export function notebookViewFor(notebook: Notebook, person: string | undefined): Notebook {
  return { ...notebook, asks: notebook.asks.filter((ask) => ask.status === "open" && person !== undefined && ask.person === person) };
}

/** The notebook as a prompt section's text, for the view of one person (apply {@link notebookViewFor} first). */
export function renderNotebook(view: Notebook, maxChars = 1_800): string {
  const lines: string[] = ["## Notebook (kept by the host; you never write it)"];
  if (view.asks.length) lines.push("Open asks to this person:", ...view.asks.map((ask) => `- ${ask.text} (asked ${dayOf(ask.at)})`));
  if (view.routines.length) lines.push("Routines:", ...view.routines.map((routine) => `- ${routine.title}${routine.last ? `: ${routine.last.status} at ${routine.last.at}${routine.last.summary ? `, ${routine.last.summary}` : ""}` : ": not run yet"}`));
  if (view.kpis.length) lines.push("KPIs:", ...view.kpis.map((kpi) => `- ${kpi.question}: ${kpi.latest === undefined ? "no value yet" : `${kpi.latest}${kpi.unit ? ` ${kpi.unit}` : ""}`}${kpi.target !== undefined ? ` (target ${kpi.target})` : ""}${kpi.asOf ? ` as of ${kpi.asOf}` : ""}`));
  if (view.workers.length) lines.push("Workers in flight:", ...view.workers.map((worker) => `- ${worker.task} (since ${worker.startedAt})`));
  if (view.notable.length) lines.push("Recent notable results:", ...view.notable.map((item) => `- ${dayOf(item.at)} ${item.source}: ${item.summary}`));
  if (lines.length === 1) lines.push("Nothing open.");
  const out = lines.join("\n");
  return out.length > maxChars ? `${out.slice(0, maxChars - 1)}…` : out;
}
