/**
 * A step question as it reaches the server that holds the key: from a page, a phone or an extension, so nothing about it is trusted. Every server reads it with
 * this one function. A server with a list of fields of its own refuses or drops what the hands learned to send since, and they get worse without an error.
 */
import type { StepQuestion } from "./decide.js";
import type { Control } from "./driver.js";

const MAX = { words: 4_000, line: 400, id: 80, url: 2_000, text: 4_000, controls: 120, options: 12, steps: 40, values: 12 } as const;

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);
const cut = (value: unknown, max: number): string => (typeof value === "string" ? value.slice(0, max) : "");
const lines = (value: unknown): string[] => (Array.isArray(value) ? value : []).map((line) => cut(line, MAX.line)).filter(Boolean).slice(-MAX.steps);
const records = (value: unknown, max: number): Record<string, unknown>[] => (Array.isArray(value) ? value : []).filter(isRecord).slice(0, max);

function controlOf(raw: Record<string, unknown>): Control[] {
  const ref = cut(raw.ref, MAX.id);
  if (!ref) return [];
  const [value, state] = [cut(raw.value, MAX.line), cut(raw.state, MAX.line)];
  const options = (Array.isArray(raw.options) ? raw.options : []).slice(0, MAX.options).map((option) => cut(option, MAX.line)).filter(Boolean);
  return [{
    ref,
    role: cut(raw.role, MAX.id) || "generic",
    label: cut(raw.label, MAX.line),
    ...(value ? { value } : {}),
    ...(state ? { state } : {}),
    ...(typeof raw.on === "boolean" ? { on: raw.on } : {}),
    ...(options.length ? { options } : {}),
    ...(raw.takesText === true ? { takesText: true } : {}),
    ...(raw.secret === true ? { secret: true } : {}),
  }];
}

/** The question with every part cut to size, or undefined when it is none. A picture is left out: it is only for hands that run where the key is. */
export function readStepQuestion(raw: unknown): StepQuestion | undefined {
  if (!isRecord(raw)) return undefined;
  const { from } = raw;
  const words = cut(raw.words, MAX.words);
  if ((from !== "goal" && from !== "heard" && from !== "during") || !words.trim()) return undefined;
  const look = isRecord(raw.look) ? raw.look : {};
  const [goal, earlier, field, said, pointing] = [cut(raw.goal, MAX.words), cut(raw.earlier, MAX.words), cut(raw.field, MAX.id), cut(raw.said, MAX.words), cut(raw.pointing, MAX.line)];
  const lately = lines(raw.lately);
  return {
    from,
    words,
    ...(goal ? { goal } : {}),
    ...(typeof raw.finished === "boolean" ? { finished: raw.finished } : {}),
    ...(earlier ? { earlier } : {}),
    ...(field ? { field } : {}),
    done: lines(raw.done),
    ...(lately.length ? { lately } : {}),
    ...(said ? { said } : {}),
    ...(pointing ? { pointing } : {}),
    values: records(raw.values, MAX.values).flatMap((value) => (cut(value.name, MAX.id) ? [{ name: cut(value.name, MAX.id), about: cut(value.about, MAX.line), ...(cut(value.aloud, MAX.line) ? { aloud: cut(value.aloud, MAX.line) } : {}) }] : [])),
    look: { url: cut(look.url, MAX.url), title: cut(look.title, MAX.line), text: cut(look.text, MAX.text), controls: records(look.controls, MAX.controls).flatMap(controlOf) },
  };
}
