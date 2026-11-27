import { brandAnswersSchema, BRAND_ANSWER_KEYS, type AnswerSource, type BrandAnswerKey, type BrandAnswers } from "./answers.js";

/**
 * A place Marley can read a brand's ready-made intake from. The transport (a service call, a signed handoff, a file) lives in
 * the adapter; everything after `fetch` is the same: validate, store as unconfirmed answers, let the owner confirm.
 * An adapter maps its own format onto `BrandAnswers` and returns the result. It never writes to Marley's database.
 */
export interface ImportSource {
  /** Stable id stored with the import, for example `zyg-intake`. */
  readonly id: string;
  /** What the owner sees on the card, for example "Zyg". */
  readonly label: string;
  /**
   * For a source that reads one fixed brand per Marley brand: the id of the source's brand that is linked to this Marley brand by
   * configuration, or null when this Marley brand is not linked (the source is then off for it). When present it is the only authority:
   * the import route sends this id, refuses a different id from the request body, and never lets the owner pick one.
   * A source without it chooses the brand itself (a demo source) or lets the owner pick from a `choose` list.
   */
  boundBrandId?(marleyBrandId: string): string | null;
  fetch(request: ImportRequest): Promise<ImportOutcome>;
}

export interface ImportRequest {
  /** The signed-in owner's verified email. The adapter uses it to find the owner's brand at the source. */
  ownerEmail: string;
  /** Set when the owner picked one of the candidates of an earlier `choose` outcome, or on a refresh. */
  externalBrandId?: string;
}

export interface ImportCandidate {
  externalBrandId: string;
  /** A short name for the owner to recognise, for example the brand name. */
  label: string;
  /** When that brand's intake was last saved or submitted, ISO 8601. */
  updatedAt?: string;
}

export interface ImportRecord {
  externalBrandId: string;
  /** When the source last saved this intake, ISO 8601. */
  externalUpdatedAt: string;
  /** Already mapped to Marley's field names. Checked against `brandAnswersSchema` before anything is stored. */
  answers: unknown;
}

export type ImportFailure = "not_found" | "not_submitted" | "forbidden" | "unavailable";

export type ImportOutcome =
  | { ok: true; record: ImportRecord }
  | { ok: false; reason: ImportFailure }
  | { ok: false; reason: "choose"; candidates: ImportCandidate[] };

export type NormalizedImport = { ok: true; answers: BrandAnswers; keys: BrandAnswerKey[] } | { ok: false; message: string };

type Row = Record<string, unknown>;
/** A selling point is one line in the editor, so a line break inside an imported one is folded into a space before it is stored. */
const oneLine = (row: Row): Row =>
  Array.isArray(row.usps) ? { ...row, usps: row.usps.map((usp) => (usp && typeof usp === "object" && typeof (usp as Row).claim === "string" ? { ...(usp as Row), claim: ((usp as Row).claim as string).replace(/\s+/g, " ").trim() } : usp)) } : row;
const restamp = (source: unknown): AnswerSource => (source === "DETECTED" ? "DETECTED" : "IMPORTED");
/** Restamps every `source` at every depth of a list row (a product's own claims carry one), so no nested row stays USER. */
const restampDeep = (value: unknown): unknown =>
  Array.isArray(value)
    ? value.map(restampDeep)
    : value && typeof value === "object"
      ? Object.fromEntries(Object.entries(value as Row).map(([key, inner]) => [key, key === "source" && typeof inner === "string" ? restamp(inner) : restampDeep(inner)]))
      : value;

/**
 * Checks what an adapter returned and fixes who vouches for it: whatever the source says, nothing arrives as `USER`.
 * A field or list row the source calls USER becomes IMPORTED, and DETECTED stays DETECTED. Only the owner, on Marley, makes a
 * value USER. Fields outside the schema make the whole import fail (the schema is strict), so a changed source cannot slip data in.
 */
export function normalizeImported(answers: unknown): NormalizedImport {
  const parsed = brandAnswersSchema.safeParse(answers);
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    return { ok: false, message: issue ? `${issue.path.map(String).join(".") || "answers"}: ${issue.message}` : "The imported answers are not valid." };
  }
  const out: Record<string, { value: unknown; source: AnswerSource }> = {};
  for (const key of BRAND_ANSWER_KEYS) {
    const field = (parsed.data as Record<string, { value: unknown; source: AnswerSource } | undefined>)[key];
    if (!field) continue;
    const rows = key === "products" && Array.isArray(field.value) ? field.value.map((row) => (row && typeof row === "object" ? oneLine(row as Row) : row)) : field.value;
    const value = Array.isArray(rows)
      ? rows.map(restampDeep)
      : rows;
    out[key] = { value, source: restamp(field.source) };
  }
  const normalized = out as BrandAnswers;
  return { ok: true, answers: normalized, keys: Object.keys(out) as BrandAnswerKey[] };
}
