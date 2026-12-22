import { z } from "zod";

import type { BrainMemoryLink } from "../../memory-shapes.js";
import { isServerSetLink } from "../core/server-links.js";
import { buildPlaybook, checkPlaybook, credentialFormat, MAX_RULE_CHARS, type PlanRule, type PlaybookPage } from "../core/playbook/index.js";

/** The most changes (ops) one night's plan may make (the team routine's cap, za `memory-consolidation.md:11`). */
export const MAX_OPS = 20;
/** The most links a new pattern keeps: the union of its sources' links, most shared first (r4 m4). */
export const MAX_LINKS = 50;
/** The longest fact a merge or promote writes (the row cut `ROW_CHARS`). */
export const MAX_FACT_CHARS = 600;
const ID = z.string().min(1).max(200);

/** C11: the consolidator's one answer. Strict: a field the plan does not define is a failed check, not ignored. */
export const PlanSchema = z
  .object({
    ops: z
      .array(
        z.discriminatedUnion("op", [
          z.object({ op: z.literal("merge"), ids: z.array(ID).min(2).max(10), fact: z.string().min(1).max(MAX_FACT_CHARS) }).strict(),
          z.object({ op: z.literal("promote"), ids: z.array(ID).min(2).max(10), fact: z.string().min(1).max(MAX_FACT_CHARS) }).strict(),
          z.object({ op: z.literal("retire"), id: ID, newerId: ID }).strict(),
          z.object({ op: z.literal("proposeTeam"), patternId: ID, fact: z.string().min(1).max(MAX_FACT_CHARS), why: z.string().min(1).max(300) }).strict(),
          z.object({ op: z.literal("rehome"), id: ID }).strict(),
        ]),
      )
      .max(MAX_OPS),
    page: z
      .object({
        // `id` is accepted and ignored: the consolidator sees the previous rules with their ids and copies them back (E19, twice a night); the host numbers the rules, and `replaces` is what keeps one.
        rules: z.array(z.object({ id: z.string().max(200).optional(), replaces: z.string().min(1).max(200).nullable(), text: z.string().min(1).max(MAX_RULE_CHARS), cites: z.array(ID).min(1).max(20) }).strict()).max(40),
      })
      .strict(),
  })
  .strict();
export type Plan = z.infer<typeof PlanSchema>;
export type Op = Plan["ops"][number];

/** A row the consolidator was shown: its tier, and the text as shown (cut). `legacy` rows sit in the bare slice (written before tiers). */
export interface ListedRow {
  id: string;
  tier: "episode" | "pattern" | "legacy";
  scope: string;
  /** The text as shown to the consolidator (cut to `ROW_CHARS`). */
  content: string;
  /** The whole stored text when it is longer than the cut, for a re-home copy; never shown. */
  full?: string;
  createdAt: string;
  updatedAt?: string;
  version?: number;
  links: BrainMemoryLink[];
}

/** What a plan is checked against: the rows of this run's listing, the previous page, and the clock. */
export interface PlanContext {
  rows: ReadonlyMap<string, ListedRow>;
  sourceHash: string;
  previous?: PlaybookPage;
  now: number;
}

/** The problems with a plan the schema found, as lines that name a path and a message but never a value. */
export function schemaProblems(error: z.ZodError): string[] {
  return error.issues.slice(0, 12).map((issue) => `shape: ${issue.path.join(".") || "plan"}: ${issue.message}`);
}

const key = (link: BrainMemoryLink): string => JSON.stringify([link.nodeId ?? null, link.path ?? null, link.symbol ?? null, link.sessionId ?? null, link.personId ?? null]);

/**
 * The union of the sources' links, most shared first (ties keep first-seen order), capped; `dropped` counts the ones the cap cut.
 * Edges the Brain sets itself (every source shares its bot's) take no place under the cap.
 */
export function unionLinks(sources: readonly ListedRow[], cap = MAX_LINKS): { links: BrainMemoryLink[]; dropped: number } {
  const counts = new Map<string, { link: BrainMemoryLink; shared: number; order: number }>();
  for (const source of sources) {
    const seen = new Set<string>();
    for (const link of source.links) {
      if (isServerSetLink(link)) continue;
      const id = key(link);
      if (seen.has(id)) continue;
      seen.add(id);
      const held = counts.get(id);
      if (held) held.shared += 1;
      else counts.set(id, { link, shared: 1, order: counts.size });
    }
  }
  const ordered = [...counts.values()].sort((left, right) => right.shared - left.shared || left.order - right.order);
  return { links: ordered.slice(0, cap).map((entry) => entry.link), dropped: Math.max(0, ordered.length - cap) };
}

/**
 * The run or incident ids a text names, by their grammar: an Airflow run id (`scheduled__2026-…`), a UUID, `inc-…` or
 * `incident-…`, and a word `run`, `incident` or `session` followed by a token that carries a digit. A set of strings that are
 * ids, not a judgement of what a text means.
 */
export function runIdsIn(text: string): Set<string> {
  const found = new Set<string>();
  const add = (value: string | undefined) => {
    if (value && /\d/.test(value)) found.add(value.toLowerCase().replace(/[.:,;]+$/, ""));
  };
  // A spelling that is recognised is taken out of the text, so a word match does not read the front of it again as another id.
  let rest = text;
  for (const pattern of [
    /\b(?:scheduled|manual|backfill|dataset_triggered|asset_triggered)__\d{4}-\d{2}-\d{2}T[0-9:.+-]+/gi,
    /\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi,
    /\b(?:inc|incident)-[A-Za-z0-9][A-Za-z0-9_.-]*/gi,
  ]) {
    for (const match of rest.matchAll(pattern)) add(match[0]);
    rest = rest.replace(pattern, " ");
  }
  for (const match of rest.matchAll(/\b(?:run|incident|session)(?:[ _-]?id)?[\s:=#_-]+([A-Za-z0-9][A-Za-z0-9_.:-]{3,})/gi)) add(match[1]);
  return found;
}

/** What each op takes out of the live set. `byId` maps a row to the op that turns it into a new pattern; `retiredBy` to a plain retire. */
export function consumption(plan: Plan): { consumed: Set<string>; byId: Map<string, number>; sources: Map<number, string[]>; retiredBy: Map<string, number> } {
  const consumed = new Set<string>();
  const byId = new Map<string, number>();
  const sources = new Map<number, string[]>();
  const retiredBy = new Map<string, number>();
  plan.ops.forEach((op, index) => {
    if (op.op === "merge" || op.op === "promote") {
      sources.set(index, op.ids);
      for (const id of op.ids) {
        consumed.add(id);
        byId.set(id, index);
      }
    } else if (op.op === "rehome") {
      sources.set(index, [op.id]);
      consumed.add(op.id);
      byId.set(op.id, index);
    } else if (op.op === "retire") {
      consumed.add(op.id);
      retiredBy.set(op.id, index);
    }
  });
  return { consumed, byId, sources, retiredBy };
}

/** The placeholder a rule may cite for a pattern the plan itself creates. Padded to the width of a real id so the size check sees about the real size. */
export const placeholderFor = (opIndex: number, width: number): string => `pending:${opIndex}`.padEnd(Math.max(width, 12), "~");

/**
 * Builds the page the plan asks for. A cite of a row the plan merges, promotes or re-homes becomes what `resolve` gives
 * for that row's op (a real id once created, or a placeholder before); a cite of a plain retire stays as written, so it fails.
 */
export function pageOf(plan: Plan, context: PlanContext, resolve: (opIndex: number) => string | undefined, recurrences?: ReadonlyMap<string, number>): PlaybookPage {
  const { byId } = consumption(plan);
  const rules: PlanRule[] = plan.page.rules.map((rule) => ({
    replaces: rule.replaces,
    text: rule.text,
    cites: rule.cites.map((cite) => {
      const op = byId.get(cite);
      return op === undefined ? cite : (resolve(op) ?? cite);
    }),
  }));
  return buildPlaybook(rules, { sourceHash: context.sourceHash, now: context.now, ...(context.previous ? { previous: context.previous } : {}), ...(recurrences ? { recurrences } : {}) });
}

/**
 * The deterministic checks of C9/§2.4 before anything is written; diagnostics name ops and ids, never row text. An empty
 * list means the plan may be applied.
 */
export function checkPlan(plan: Plan, context: PlanContext): string[] {
  const problems: string[] = [];
  const { rows } = context;
  const live = (id: string) => rows.get(id);
  if (plan.ops.length > MAX_OPS) problems.push(`ops: ${plan.ops.length} changes, at most ${MAX_OPS} changes a night`);
  const { consumed, sources, retiredBy } = consumption(plan);
  const used = new Map<string, number>();
  const use = (id: string, index: number) => {
    const before = used.get(id);
    if (before !== undefined && before !== index) problems.push(`op ${index}: row ${id} is also used by op ${before}; a row takes part in one change`);
    used.set(id, index);
  };
  plan.ops.forEach((op, index) => {
    const at = `op ${index} (${op.op})`;
    const known = (id: string): ListedRow | undefined => {
      const row = live(id);
      if (!row) problems.push(`${at}: ${id} is not among the rows this run listed`);
      return row;
    };
    switch (op.op) {
      case "merge":
      case "promote": {
        if (new Set(op.ids).size !== op.ids.length) problems.push(`${at}: the same id twice`);
        const listed = op.ids.map((id) => known(id)).filter((row): row is ListedRow => row !== undefined);
        for (const id of op.ids) use(id, index);
        if (listed.some((row) => row.tier === "legacy")) problems.push(`${at}: a legacy row is re-homed with rehome, not merged`);
        if (op.op === "merge" && new Set(listed.map((row) => row.tier)).size > 1) problems.push(`${at}: the rows are of different tiers`);
        if (op.op === "promote") {
          if (listed.some((row) => row.tier !== "episode")) problems.push(`${at}: promote takes episodes only`);
          const ids = new Set<string>();
          for (const row of listed) for (const id of runIdsIn(row.content)) ids.add(id);
          if (ids.size < 2) problems.push(`${at}: the episodes' texts name ${ids.size} distinct run or incident id(s), at least 2 are needed`);
        }
        const format = credentialFormat(op.fact);
        if (format) problems.push(`${at}: the fact carries a ${format}`);
        break;
      }
      case "retire": {
        const row = known(op.id);
        use(op.id, index);
        const newer = known(op.newerId);
        if (op.id === op.newerId) problems.push(`${at}: a row is not newer than itself`);
        else if (row && newer) {
          // A newer row this plan merges, promotes or re-homes lives on in the pattern that op creates; the retire then points there.
          const chained = retiredBy.get(op.newerId);
          if (chained !== undefined) problems.push(`${at}: the newer row ${op.newerId} is itself retired by op ${chained}; name the row that replaces it instead`);
          if (!(Date.parse(newer.createdAt) > Date.parse(row.createdAt))) problems.push(`${at}: ${op.newerId} is not newer than ${op.id}`);
        }
        break;
      }
      case "rehome": {
        const row = known(op.id);
        use(op.id, index);
        if (row && row.tier !== "legacy") problems.push(`${at}: only a legacy row (saved before tiers) is re-homed`);
        break;
      }
      case "proposeTeam": {
        const row = known(op.patternId);
        if (row && row.tier !== "pattern") problems.push(`${at}: only a pattern is proposed to the team`);
        if (consumed.has(op.patternId)) problems.push(`${at}: the pattern is changed by this plan`);
        for (const [field, text] of [["fact", op.fact], ["why", op.why]] as const) {
          const format = credentialFormat(text);
          if (format) problems.push(`${at}: the ${field} carries a ${format}`);
        }
        break;
      }
    }
  });
  const livePatterns = new Set<string>([...rows.values()].filter((row) => row.tier === "pattern" && !consumed.has(row.id)).map((row) => row.id));
  const width = Math.max(0, ...[...rows.keys()].map((id) => id.length));
  const pending = new Set<string>();
  for (const index of sources.keys()) pending.add(placeholderFor(index, width));
  const page = pageOf(plan, context, (index) => (sources.has(index) ? placeholderFor(index, width) : undefined));
  problems.push(...checkPlaybook(page, { livePatternIds: new Set([...livePatterns, ...pending]), ...(context.previous ? { previous: context.previous } : {}), now: context.now }).map((line) => `page: ${line}`));
  return problems;
}
