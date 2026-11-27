// Extract of zygstinct apps/agent-server/src/tasks/result.ts at 854edecba: only AskValue.
import { z } from "zod";

export const ASK_STATUSES = ["done", "partial", "not_done"] as const;

/**
 * What an ask is for, the worker's own judgment of it: `answer` (they get information: a figure, a read, a page) or `change` (something is set up, changed or
 * removed for them: a wakeup, a routine, a trigger, a saved rule, an old schedule retired). A change is done only when a server receipt of this task shows it.
 */
export const ASK_KINDS = ["answer", "change"] as const;

export const MAX_ASK_EVIDENCE = 4;

/**
 * `wakeup`: the id of the wakeup this task set for this ask's next step (from that call's answer); only an ask that names one is covered by it.
 * `evidence`: what shows the ask is done, by ids the task holds: the id a changing call answered with (a wakeup, trigger or routine id), a file path it left,
 * or a query ref. tasks/asks.ts (askStanding) checks each against the stored result and its server receipts.
 */
const Ask = z.strictObject({
  ask: z.string().min(1).max(160),
  status: z.enum(ASK_STATUSES),
  kind: z.enum(ASK_KINDS).optional(),
  evidence: z.array(z.string().min(1).max(160)).max(MAX_ASK_EVIDENCE).optional(),
  next: z.string().max(200).optional(),
  wakeup: z.string().max(60).optional(),
});

/** One parsed ask (a worker's result or a chat turn's `<asks>` block). */
export type AskValue = z.infer<typeof Ask>;

type Repairs = string[];

const text = (value: unknown): string | null => (typeof value === "string" ? value : typeof value === "number" && Number.isFinite(value) ? String(value) : null);

const LONE_SURROGATE = /[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/g;

/** Cuts to `max` UTF-16 units without leaving half of a surrogate pair, and replaces any other lone surrogate. */
const cut = (value: string, max: number): string => {
  const sliced = value.slice(0, max);
  const last = sliced.charCodeAt(sliced.length - 1);
  return (last >= 0xd800 && last <= 0xdbff && value.length > max ? sliced.slice(0, -1) : sliced).replace(LONE_SURROGATE, "\ufffd");
};

/** An optional short text: coerced and cut, or dropped when it is not text. */
function optional(value: unknown, max: number, path: string, repairs: Repairs): string | undefined {
  if (value === undefined) return undefined;
  const raw = text(value);
  if (raw === null || raw === "") { repairs.push(path); return undefined; }
  if (typeof value !== "string" || raw.length > max) repairs.push(path);
  return cut(raw, max);
}
