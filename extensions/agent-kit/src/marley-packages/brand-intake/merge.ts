import type { AnswerSource, BrandAnswerKey, BrandAnswers } from "./answers.js";
import { BRAND_ANSWER_KEYS } from "./answers.js";

type AnyField = { value: unknown; source: AnswerSource };

/** JSON text with object keys sorted at every depth, so a value read back from Postgres (jsonb reorders keys) equals the one that was written. */
const canonical = (value: unknown): string =>
  JSON.stringify(value, (_key, inner) =>
    inner && typeof inner === "object" && !Array.isArray(inner) ? Object.fromEntries(Object.entries(inner as Record<string, unknown>).sort(([x], [y]) => (x < y ? -1 : x > y ? 1 : 0))) : inner,
  );

const isEqual = (a: unknown, b: unknown): boolean => canonical(a) === canonical(b);

/** A list field's rows lose their own `source` at every depth (a product's claims have one too), so the field's source describes all of them. */
function withoutItemSources(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(withoutItemSources);
  if (value && typeof value === "object") return Object.fromEntries(Object.entries(value).filter(([key]) => key !== "source").map(([key, inner]) => [key, withoutItemSources(inner)]));
  return value;
}

export interface MergeOptions {
  /** Who is writing. USER is the owner on the website; DETECTED and IMPORTED are machine writers. */
  as: AnswerSource;
  /** Fields to remove. Only a USER write may clear. */
  clear?: readonly BrandAnswerKey[];
}

/**
 * Applies `incoming` to `current` field by field and returns a new object (inputs are not changed).
 * A key present in `incoming` replaces that field; an absent key is left alone.
 * A USER write stamps every field it writes USER and drops the rows' own sources.
 * A DETECTED or IMPORTED write never replaces a field whose source is USER, and stamps the fields it does write with its own source.
 */
export function mergeAnswers(current: BrandAnswers, incoming: BrandAnswers, options: MergeOptions): BrandAnswers {
  const next: Record<string, AnyField> = { ...(current as Record<string, AnyField>) };
  for (const key of BRAND_ANSWER_KEYS) {
    const field = (incoming as Record<string, AnyField | undefined>)[key];
    if (!field) continue;
    const existing = next[key];
    if (options.as !== "USER" && existing?.source === "USER") continue;
    next[key] = { value: options.as === "USER" ? withoutItemSources(field.value) : field.value, source: options.as };
  }
  if (options.as === "USER") for (const key of options.clear ?? []) delete next[key];
  return next as BrandAnswers;
}

/** True when the two answer sets are the same, ignoring key order. */
export function sameAnswers(a: BrandAnswers, b: BrandAnswers): boolean {
  const keys = new Set([...Object.keys(a), ...Object.keys(b)]);
  for (const key of keys) {
    if (!isEqual((a as Record<string, unknown>)[key], (b as Record<string, unknown>)[key])) return false;
  }
  return true;
}
