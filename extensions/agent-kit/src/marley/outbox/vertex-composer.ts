import { COMPOSE_JSON_SCHEMA, type ComposeRequest } from "./composer.js";

/**
 * The composer's answer shape on Gemini, for a Gemini reply role in the session composer (session-composer.ts, Antigravity on the brand VM through this
 * server's capped /vertex route). Omer, 2026-11-22: Gemini 4 Neon writes the messages. Three changes from the 34-moment Nov 20 replay
 * (reports/next-level-bets/composer-neon), where Neon on the composer's own schema fell back a third of the time and leaked its self-talk into a fifth of
 * its sends:
 *
 * 1. One body. Neon filled both optional `text` and `voice` (17 refusals), so its schema has one `kind` and one `body` instead, mapped back
 *    to `text` or `voice` here; the outbox validates the mapped answer exactly as it validates Sonnet's (`validateDecision`).
 * 2. The body is never the last thing it writes. Every leak came after the last field it wrote: it "closed" the JSON inside the string
 *    (`today?" }``` Wait - ...`). `kind` and `body` come right after `action` and `body_clean` (its typed read-back of its own body) right after them. The
 *    body is sent as written: a cut at a fence or a quote pattern (the former `bodyTail`) also cut a monospace code or a quoted list the person was meant
 *    to get (contracts review of 94db27c14, F1), so the typed read-back is the guard.
 * 3. Low thinking (OUTBOX_COMPOSER_THINKING), so a moment fits the composer's budget.
 *
 * `body_clean === false` (it says its body holds a note to itself or a correction) is a refusal: the Claude run beside the session answers the moment.
 * The direct one-call Vertex composer that used these too was removed on 2026-11-23: a fresh Neon prompt needs 25 to 38 s, so it never answered inside
 * the budget; every one-call path is the Claude run now.
 */

const COMPOSER_PROPERTIES = (COMPOSE_JSON_SCHEMA.properties ?? {}) as Record<string, Record<string, unknown>>;
const COMPOSER_REQUIRED = (COMPOSE_JSON_SCHEMA.required ?? []) as string[];
const BODY_FIELDS = new Set(["text", "voice"]);
const UNBOUNDED_KEYS = new Set(["maxItems", "minItems", "maximum", "exclusiveMinimum"]);

/**
 * A schema Gemini takes: Gemini refuses a schema past its size limit with HTTP 400 INVALID_ARGUMENT, and bounded arrays and integers are what grow it (the
 * same schema with `maxItems`/`minItems`/`maximum`/`exclusiveMinimum` left out is accepted). The bounds stay where they bind: the answer is still checked
 * against the zod shape that keeps every one of them (`validateDecision`, the pass's and the summary's own parse).
 */
export function unboundedSchema<T>(schema: T): T {
  return JSON.parse(JSON.stringify(schema, (key, value: unknown) => (UNBOUNDED_KEYS.has(key) ? undefined : value))) as T;
}

/** The Gemini-shaped schema: `kind` and `body` first (one body), `body_clean` right after them, then the composer's own fields without text and voice. */
export const VERTEX_COMPOSE_SCHEMA: Record<string, unknown> = (() => {
  const textSchema = COMPOSER_PROPERTIES.text ?? { type: "string" };
  const rest = Object.fromEntries(Object.entries(COMPOSER_PROPERTIES).filter(([key]) => !BODY_FIELDS.has(key)));
  const { action, ...others } = rest;
  return unboundedSchema({
    type: "object",
    properties: {
      action,
      // Flat fields: a nested object adds to the same size limit.
      kind: { type: "string", enum: ["text", "voice", "none"], description: "A send's one message: a text, or a voice note written as spoken words. none on hold or nothing." },
      body: { type: "string", maxLength: (textSchema as { maxLength?: number }).maxLength ?? 3000, description: "A send's words, exactly as they reach them, nothing else. Empty on hold or nothing." },
      body_clean: { type: "boolean", description: "Read body back as they will get it: false when it holds anything that is not for them (a note to yourself, a correction of your draft, JSON, instructions)." },
      ...others,
    },
    // Required, or Gemini leaves the body out of a send altogether (the first replay of this shape: 56 of 63 answers had a kind and no body).
    required: [...new Set(["action", "kind", "body", "body_clean", ...COMPOSER_REQUIRED.filter((key) => !BODY_FIELDS.has(key))])],
    additionalProperties: false,
  }) as Record<string, unknown>;
})();

/** What Gemini is told on top of the composer's own system prompt: only the shape differs. */
export const VERTEX_SHAPE_NOTE = `# Your answer's shape

The schema you are given is the one above with one change: a send's words go in "kind" ("text" or "voice") and "body" (never "text" or "voice" fields); on hold or nothing, kind is "none" and body is empty. "body" is exactly what reaches them: nothing after their last word, no note to yourself, no correction of your draft. When you would change a word, change the body itself. Then fill "body_clean" honestly.

Choosing "kind": the rule above lists what goes as text and what as voice. One case it leaves open: an update they have been waiting on (data they were told would land, a check they asked to be told about) that carries figures goes as text, even when it ends in your read or a recommendation, its figures as digits (never spelled out). Text does not lift the figure limit, and in such an update the figures it keeps are each one they asked for and the one it is read against, side by side: the same measure as the other source counts it when the material gives two counts of it (the ad platform's own and the one the shop credits), otherwise the one it is computed from (a ROAS with the spend behind it, a rate with the count it is a share of); any other figure is what gets cut. The one they asked for is what your earlier messages (under <sent_last_24h>, or in your earlier turns of this session) promised them: find there the days it named (the days they were waiting on, the ones that had not landed) and the measure, then find in the material the figure computed for exactly those days, under that measure's name. The material often leads with a wider window (last 7 days) or a neighbouring measure; those are context, never the answer, and a figure keeps the days and the name the material gives it: never call a 7-day figure by the name of the shorter window, and never call a figure ROAS when the material names it something else (such as sales per ad dollar). A figure the material marks as context only is never the answer, even when the promise's wording fits it; when the promise's words could mean two measures, the answer is the one the material names as that measure (its ROAS), and the other may follow only as context.

A commitment in the material (something being set up or promised) keeps every term it states: the time with its time zone, what it will do, where it goes, what it waits on, and its state as written (being set up is not done).

A point that rests on a comparison keeps both sides of it, spoken in words in a voice note (three quarters of code orders were returning customers, against under half of the rest); one side alone is not the finding, so keep the pair or leave the point out. A reading or cause is said exactly as surely as the material says it (its "likely" or "probably" stays), and you never add a cause of your own. Everything else follows the rule above as written.`;

/**
 * Whether an optional field Gemini filled is really unset: Gemini writes every optional field it is given, so a field it means to leave out comes back
 * blank (`stack_ask: ""`, `check: {material: "", brief: ""}`, `meme: {template: "", lines: []}`). The composer's schema refuses each of those (`min(1)`),
 * which refused the whole answer as `schema` and left the moment to the Claude run (the 2026-11-27 replay of Tomer's "keep only AgentTomer" moment: 3 of
 * 3). An object counts as unset when any of its words or lists is empty: none of the composer's optional objects means anything without all of them.
 */
function blank(value: unknown): boolean {
  if (value === null) return true;
  if (typeof value === "string") return value.trim() === "";
  if (Array.isArray(value)) return value.length === 0;
  if (typeof value === "object") return Object.values(value as Record<string, unknown>).some((inner) => (typeof inner === "string" || Array.isArray(inner) ? blank(inner) : false));
  return false;
}

/** The composer's optional fields that are not lists (lists default to empty) and not the body (mapped from `kind`/`body`). */
const OPTIONAL_SINGLE = new Set(Object.keys(COMPOSER_PROPERTIES).filter((key) => !COMPOSER_REQUIRED.includes(key) && !BODY_FIELDS.has(key) && COMPOSER_PROPERTIES[key]?.type !== "array"));

/** Gemini's answer mapped to the composer's own answer shape (`COMPOSE_ANSWER`), or a value the validator refuses. */
export function fromVertexAnswer(raw: unknown): unknown {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return raw;
  const filled = Object.fromEntries(Object.entries(raw as Record<string, unknown>).filter(([key, value]) => !(OPTIONAL_SINGLE.has(key) && blank(value))));
  const { kind, body, body_clean: clean, ...rest } = filled;
  // Its own read-back says the body is not clean: refused (a key the composer's schema does not know), so the Claude run answers the moment.
  if (clean === false && body !== undefined) return { ...rest, body_not_clean: true };
  if ((kind === "none" || kind === undefined) && (body === undefined || body === "")) return rest;
  if ((kind !== "text" && kind !== "voice") || typeof body !== "string") return { ...rest, kind, body };
  const words = body.trim();
  return words.length === 0 ? rest : { ...rest, [kind]: words };
}

/** The material id fields: each item names one piece of this moment's material. */
const MATERIAL_ID_ARRAYS = ["used_material", "system_talk"] as const;
const MATERIAL_ID_OBJECTS = ["rework", "drop"] as const;

/**
 * The schema for one moment: every material id field is an enum of that moment's ids. Gemini does not hold a string to `maxLength`, and a replay of the
 * 2026-11-22 R2 sim moment wrote a phrase into `system_talk` (1 of 16 answers), which the validator refuses as `schema`; an enum is a set it keeps.
 * With no material ids (a bare replay), the shared schema.
 */
export function vertexSchemaFor(context: Pick<ComposeRequest["context"], "material"> | undefined): Record<string, unknown> {
  const ids = [...new Set((context?.material ?? []).map((piece) => piece.id))];
  if (ids.length === 0) return VERTEX_COMPOSE_SCHEMA;
  const schema = structuredClone(VERTEX_COMPOSE_SCHEMA) as { properties: Record<string, { items?: Record<string, unknown> & { properties?: Record<string, Record<string, unknown>> } }> };
  const idSchema = { type: "string", enum: ids };
  for (const key of MATERIAL_ID_ARRAYS) if (schema.properties[key]?.items) schema.properties[key].items = { ...schema.properties[key].items, ...idSchema };
  for (const key of MATERIAL_ID_OBJECTS) {
    const material = schema.properties[key]?.items?.properties?.material;
    if (material) schema.properties[key].items!.properties!.material = { ...material, ...idSchema };
  }
  return schema;
}
