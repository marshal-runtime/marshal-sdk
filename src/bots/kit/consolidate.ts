import { listAll, scopeString, type BrainDescribe, type BrainMemory } from "../../memory.js";
import { untrusted } from "../../kit/call.js";
import { botMemoryStore, botPageScope, botSliceScope, botTierScope, type BotMemoryStore } from "../core/memory-slice.js";
import { isServerSetLink } from "../core/server-links.js";
import { checkPlaybook, DEFAULT_MAX_ROWS, MAX_AGE_MS, playbookKey, ROW_CHARS, serializePlaybook, sourceHashOf, type PlaybookPage } from "../core/playbook/index.js";
import type { BotHostContext } from "../host/plugins.js";
import type { ConsolidationReceipt, ConsolidationRow, LedgerRow } from "../types.js";
import { checkPlan, consumption, pageOf, PlanSchema, schemaProblems, unionLinks, type ListedRow, type Op, type Plan } from "./plan.js";
import { proposeTeam } from "./promotion.js";

/** The run-state key of the host's own consolidation notes (`kit/` is reserved: no bot session reads or writes it). */
export const CONSOLIDATE_STATE_KEY = "kit/consolidate";
/** Lists a bot's slice pages of this many rows, at most this many pages. */
const LIST_PAGE_ROWS = 200;
const LIST_MAX_PAGES = 20;
const LINKS_SHOWN = 8;

const coded = (message: string, code: string) => Object.assign(new Error(message), { code });
/** The desk gap for a page consolidation cannot trust (the job and the listing tell it once between them). */
export const pageBadGap = (bot: string, problem: string) => `The playbook page of ${bot} cannot be trusted (${problem}); consolidation is off until the owner checks the page row.`;

/** The consolidator's store for one bot: its slice route with the role that may write patterns and the page. */
export function consolidatorStore(context: BotHostContext, bot: string, describe: BrainDescribe | undefined): BotMemoryStore {
  const loaded = context.bots.get(bot);
  if (!loaded) throw new Error(`No bot ${bot} on this host.`);
  return botMemoryStore((capability, input) => context.host.invoke(capability, input), {
    workspace: context.config.workspace.name,
    bot,
    owner: loaded.entry.owner,
    role: "consolidator",
    now: () => context.now().getTime(),
    ...(describe ? { describe } : {}),
  });
}

/** What the slice holds now: every live row outside the page, classified, and whether the listing reached its end. */
export interface SliceRead {
  complete: boolean;
  /** Every live row of the slice outside the page, whole (not cut). */
  rows: BrainMemory[];
  /** Rows the read filter dropped because they are not readable by the owner alone. */
  dropped: number;
}

/** The bot's slice listed to its end (or to the page limit: then `complete` is false). */
export async function readSlice(store: BotMemoryStore, workspace: string, bot: string): Promise<SliceRead> {
  const before = store.foreignRows();
  const { memories, complete } = await listAll(store.route, { scopePrefix: scopeString(botSliceScope(workspace, bot)), limit: LIST_PAGE_ROWS }, { maxPages: LIST_MAX_PAGES });
  const seen = new Map<string, BrainMemory>();
  for (const row of memories) if (!row.retiredAt) seen.set(row.id, row);
  return { complete, rows: [...seen.values()], dropped: store.foreignRows() - before };
}

/** A slice row as the consolidator sees it, classified by its stored scope; rows outside the tiers and the bare slice are not listed. */
export function classify(rows: readonly BrainMemory[], workspace: string, bot: string): ListedRow[] {
  const scopes = { episode: scopeString(botTierScope(workspace, bot, "episode")), pattern: scopeString(botTierScope(workspace, bot, "pattern")), slice: scopeString(botSliceScope(workspace, bot)) };
  const page = scopeString(botPageScope(workspace, bot));
  const out: ListedRow[] = [];
  for (const row of rows) {
    if (row.scope === page || row.scope.startsWith(`${page}/`)) continue;
    const tier = row.scope === scopes.episode ? "episode" : row.scope === scopes.pattern ? "pattern" : row.scope === scopes.slice ? "legacy" : undefined;
    if (!tier) continue;
    out.push({
      id: row.id,
      tier,
      scope: row.scope,
      content: row.content.slice(0, ROW_CHARS),
      ...(row.content.length > ROW_CHARS ? { full: row.content } : {}),
      createdAt: row.createdAt,
      ...(row.updatedAt ? { updatedAt: row.updatedAt } : {}),
      ...(row.version !== undefined ? { version: row.version } : {}),
      links: row.links ?? [],
    });
  }
  return out;
}

/** The hash the skip check compares: every live row outside the page (tier scopes and the bare slice), by id and `updatedAt`. */
export const hashOfRows = (rows: readonly { id: string; updatedAt?: string }[]): string => sourceHashOf(rows);

/** Why a night's consolidation need not run, or undefined when it should. No model is asked. */
export function skipReason(input: { read: { id: string; updatedAt?: string }[]; page: { state: string; page?: PlaybookPage }; deferred: number; now: number }): string | undefined {
  const hash = hashOfRows(input.read);
  if (input.page.state === "none" && input.read.length === 0) return "the slice holds nothing to consolidate";
  const page = input.page.page;
  if (input.page.state === "ok" && page && page.sourceHash === hash && input.now - Date.parse(page.compiledAt) < MAX_AGE_MS && input.deferred === 0) {
    return "nothing changed since the playbook was compiled, and it is under 7 days old";
  }
  return undefined;
}

/** Appends a consolidation row to the ledger. */
export async function recordConsolidation(context: BotHostContext, row: Omit<ConsolidationRow, "v" | "kind" | "id" | "at" | "host" | "labels">): Promise<void> {
  const at = context.now().toISOString();
  const entry: ConsolidationRow = {
    ...row,
    v: 1,
    kind: "consolidation",
    id: `consolidation:${row.bot}:${row.phase}:${row.sessionId ?? "job"}:${at}`,
    at,
    host: context.hostId,
    labels: { bot: row.bot, botSource: "consolidate", botRole: "consolidator" },
  };
  await context.ledger.append([entry as LedgerRow]);
}

/** What one consolidator session was shown and may name: kept in host memory per session (the session cannot touch it). */
export interface RunRecord {
  bot: string;
  sessionId: string;
  startedAt: number;
  /** The rows of this run's listing (what the consolidator saw), by id. */
  rows: Map<string, ListedRow>;
  /** Every live row outside the page, for the hash the next night's skip check compares. */
  allRows: { id: string; updatedAt?: string }[];
  sourceHash: string;
  failures: number;
  closed: boolean;
}

interface ConsolidateState {
  deferred: number;
  /** The day (UTC) the deferred count was last updated, so a second listing the same night counts once. */
  day: string;
  nights: number;
  gapped: boolean;
}

const readState = async (context: BotHostContext, bot: string): Promise<ConsolidateState | undefined> => {
  const value = (await context.runState.get(bot, CONSOLIDATE_STATE_KEY)) as Partial<ConsolidateState> | undefined;
  return value && typeof value.deferred === "number" ? { deferred: value.deferred, day: String(value.day ?? ""), nights: Number(value.nights ?? 0), gapped: value.gapped === true } : undefined;
};

/** The deferred count of the last listing (0 when there is none): the skip check never skips while rows wait. */
export async function deferredOf(context: BotHostContext, bot: string): Promise<number> {
  return (await readState(context, bot))?.deferred ?? 0;
}

/**
 * `marshal.bots.memory.list`: every live pattern, the bare-slice rows, then live episodes oldest first, at most
 * {@link DEFAULT_MAX_ROWS}, each cut and wrapped untrusted; the previous page, the hash and what was left for another night.
 */
export async function listForConsolidator(
  context: BotHostContext,
  input: { bot: string; sessionId: string },
  describe: BrainDescribe | undefined,
  runs: Map<string, RunRecord>,
  /** A desk gap told once per bot and reason for the life of the host (the plugin's), so the job and the listing tell a bad page once. */
  gapOnce: (bot: string, reason: string, text: string) => Promise<unknown> = (bot, _reason, text) => context.gap(bot, text),
): Promise<Record<string, unknown>> {
  const { bot, sessionId } = input;
  // One listing per session: a second would reset the run's one-correction and one-plan rules.
  if (runs.has(sessionId)) throw coded("This consolidation has listed its rows already; it takes one plan through marshal.bots.memory.apply.", "listed");
  const workspace = context.config.workspace.name;
  const store = consolidatorStore(context, bot, describe);
  const read = await readSlice(store, workspace, bot);
  if (!read.complete) throw coded("The slice could not be listed to its end; nothing is consolidated tonight.", "list_incomplete");
  const page = await store.page();
  if (page.state === "bad") {
    await gapOnce(bot, "page-bad", pageBadGap(bot, page.problem));
    throw coded(`The playbook page cannot be used: ${page.problem}.`, "page_unreadable");
  }
  const listed = classify(read.rows, workspace, bot);
  const patterns = listed.filter((row) => row.tier === "pattern").sort((left, right) => left.createdAt.localeCompare(right.createdAt));
  const legacy = listed.filter((row) => row.tier === "legacy").sort((left, right) => left.createdAt.localeCompare(right.createdAt));
  const episodes = listed.filter((row) => row.tier === "episode").sort((left, right) => left.createdAt.localeCompare(right.createdAt));
  const shown: ListedRow[] = [...patterns, ...legacy, ...episodes].slice(0, DEFAULT_MAX_ROWS);
  const deferred = listed.length - shown.length;
  const allRows = listed.map((row) => ({ id: row.id, ...(row.updatedAt ? { updatedAt: row.updatedAt } : {}) }));
  const sourceHash = hashOfRows(allRows);
  runs.set(sessionId, { bot, sessionId, startedAt: context.now().getTime(), rows: new Map(shown.map((row) => [row.id, row])), allRows, sourceHash, failures: 0, closed: false });

  // A second night with rows left over is one desk gap; a night with none resets the count.
  const day = context.now().toISOString().slice(0, 10);
  const state = await readState(context, bot);
  let next: ConsolidateState = { deferred, day, nights: 0, gapped: false };
  if (deferred > 0) {
    const nights = state && state.deferred > 0 ? (state.day === day ? state.nights : state.nights + 1) : 1;
    next = { deferred, day, nights, gapped: state?.gapped === true };
    if (nights >= 2 && !next.gapped) {
      next.gapped = true;
      await context.gap(bot, `${bot}'s memory has ${deferred} more rows than one night's consolidation reads (${DEFAULT_MAX_ROWS}); the oldest wait for the next nights, and it has been more than one night.`);
    }
  }
  await context.runState.put(bot, CONSOLIDATE_STATE_KEY, next);
  if (read.dropped > 0 && !droppedTold.has(`${bot}`)) {
    droppedTold.add(bot);
    await context.gap(bot, `${read.dropped} rows in ${bot}'s memory slice are readable by more than the owner and were left out of consolidation; they need the owner's attention.`);
  }
  await recordConsolidation(context, { bot, phase: "list", sessionId, listed: shown.length, dropped: read.dropped, deferred, sourceHash });

  const row = (each: ListedRow) => ({
    id: each.id,
    text: untrusted("memory", each.content),
    createdAt: each.createdAt,
    links: each.links.filter((link) => !isServerSetLink(link)).slice(0, LINKS_SHOWN).map((link) => link.nodeId ?? link.path ?? link.sessionId ?? link.personId ?? ""),
  });
  return {
    patterns: shown.filter((each) => each.tier === "pattern").map(row),
    legacy: shown.filter((each) => each.tier === "legacy").map(row),
    episodes: shown.filter((each) => each.tier === "episode").map(row),
    deferred,
    sourceHash,
    previousPage:
      page.state === "ok"
        ? { compiledAt: page.page.compiledAt, rules: page.page.rules.map((rule) => ({ id: rule.id, text: untrusted("previous-rule", rule.text), cites: rule.cites, recurred: rule.recurred })) }
        : null,
  };
}

/** Bots a dropped-rows gap was raised for since this host started (one each, r4 N1). */
const droppedTold = new Set<string>();
/** Test hook: forgets which bots were told. */
export const resetDroppedGaps = () => droppedTold.clear();

const versions = (rows: ReadonlyMap<string, ListedRow>, ids: readonly string[]): Record<string, number | null> => Object.fromEntries(ids.map((id) => [id, rows.get(id)?.version ?? null]));

/** The answer to a create is the row the run meant: not retired, not one it listed, in the scope it asked for (r4 m5). */
function createdProblem(answer: BrainMemory, scope: string, record: RunRecord): string | undefined {
  if (!answer || typeof answer.id !== "string" || !answer.id) return "the Brain returned no id";
  if (answer.retiredAt) return "the Brain answered with a retired row";
  if (record.rows.has(answer.id)) return "the Brain answered with a row that already existed";
  if (answer.scope && answer.scope !== scope) return "the Brain answered with a row in another scope";
  return undefined;
}

/** Writes the page: create on the first compile, update by id after; reads it back and compares `compiledAt` (r4 N2). */
export async function writePage(store: BotMemoryStore, workspace: string, bot: string, page: PlaybookPage): Promise<string> {
  const content = serializePlaybook(page);
  const slice = scopeString(botSliceScope(workspace, bot));
  const read = await store.page();
  if (read.state === "bad") throw coded(`The playbook page cannot be used: ${read.problem}.`, "page_unreadable");
  let id: string;
  if (read.state === "ok") {
    id = read.row.id;
    await store.route.update({ id, scopes: [slice], content });
  } else {
    const made = await store.route.create({ content, category: "context", scope: scopeString(botPageScope(workspace, bot)), alwaysOn: false, links: [], key: playbookKey(workspace, bot) });
    id = made.id;
    // A keyed create whose row exists answers that row unchanged: write our page over it.
    if (made.retiredAt) throw coded("The page row exists but is retired.", "page_retired");
    if (made.content !== content) await store.route.update({ id, scopes: [slice], content });
  }
  const back = await store.page();
  if (back.state !== "ok" || back.page.compiledAt !== page.compiledAt || back.page.sourceHash !== page.sourceHash) {
    throw coded("The page read back is not the page just written (compiledAt differs).", "page_readback");
  }
  return id;
}

/**
 * `marshal.bots.memory.apply`: checks the plan deterministically; a first failed check returns the diagnostics for one
 * correction, a second writes nothing and raises a desk gap. A passing plan is applied in order (merges and promotes create
 * a private pattern that supersedes the first source, other sources are retired with a reason; a rehome copies and retires;
 * the page last), and a receipt without text goes to the ledger.
 */
export async function applyForConsolidator(
  context: BotHostContext,
  input: { bot: string; sessionId: string; plan: unknown },
  describe: BrainDescribe | undefined,
  runs: Map<string, RunRecord>,
): Promise<Record<string, unknown>> {
  const { bot, sessionId } = input;
  const record = runs.get(sessionId);
  if (!record) throw coded("Call marshal.bots.memory.list first: a plan is checked against the rows that listing returned.", "no_listing");
  if (record.closed) throw coded("This consolidation is closed; it takes one plan.", "closed");
  const workspace = context.config.workspace.name;
  const store = consolidatorStore(context, bot, describe);
  const now = context.now().getTime();

  if (context.memoryWritesBlocked?.(bot)) {
    record.closed = true;
    await recordConsolidation(context, { bot, phase: "refused", sessionId, reason: "memory writes are off: the Brain's signed-in person is not the bot's owner" });
    await context.gap(bot, `${bot}'s consolidation plan was not applied: the Brain's signed-in person is not the bot's owner, so its memory writes are off.`);
    return { applied: false, retry: false, diagnostics: ["writes: the bot's memory writes are off until the Brain's signed-in person is the owner"] };
  }

  const page = await store.page();
  if (page.state === "bad") {
    record.closed = true;
    await context.gap(bot, `The playbook page of ${bot} cannot be trusted (${page.problem}); the consolidation plan was not applied.`);
    return { applied: false, retry: false, diagnostics: [`page: ${page.problem}`] };
  }
  const previous = page.state === "ok" ? page.page : undefined;

  const parsed = PlanSchema.safeParse(input.plan);
  const checkContext = { rows: record.rows, sourceHash: record.sourceHash, now, ...(previous ? { previous } : {}) };
  const diagnostics = parsed.success ? checkPlan(parsed.data, checkContext) : schemaProblems(parsed.error);
  if (diagnostics.length > 0) {
    record.failures += 1;
    if (record.failures === 1) return { applied: false, retry: true, diagnostics };
    record.closed = true;
    await recordConsolidation(context, { bot, phase: "refused", sessionId, diagnostics: diagnostics.slice(0, 20) });
    await context.gap(bot, `${bot}'s consolidation plan failed its checks twice, so nothing was written tonight. First problem: ${diagnostics[0]}`);
    return { applied: false, retry: false, diagnostics };
  }
  const plan = (parsed as { data: Plan }).data;

  const slice = scopeString(botSliceScope(workspace, bot));
  const patternScope = scopeString(botTierScope(workspace, bot, "pattern"));
  const receipts: ConsolidationReceipt[] = [];
  /** Op index to the pattern it created. */
  const made = new Map<number, string>();
  const retired = new Set<string>();
  const createdRows: { id: string; updatedAt?: string }[] = [];
  const recurrences = new Map<string, number>();
  const { sources, byId } = consumption(plan);

  const retire = async (id: string, reason: string): Promise<boolean> => {
    const done = await store.route.delete({ id, scopes: [slice], reason });
    if (done) retired.add(id);
    return done;
  };

  // A retire whose newer row another op turns into a pattern runs after that op, so it can name the pattern.
  const waits = (op: Op) => op.op === "retire" && byId.has(op.newerId);
  const order = [...plan.ops.entries()].sort(([, left], [, right]) => Number(waits(left)) - Number(waits(right)));
  for (const [index, op] of order) {
    try {
      if (op.op === "merge" || op.op === "promote") {
        const taken = op.ids.map((id) => record.rows.get(id)!);
        const { links, dropped } = unionLinks(taken);
        // Re-homed patterns carry no graph link of their own (they were saved before the link rule; the Brain's provenance edges don't count): a merge of only such patterns keeps their exemption.
        const linkless = op.op === "merge" && taken.every((row) => row.tier === "pattern" && !row.links.some((link) => !isServerSetLink(link) && typeof link.nodeId === "string" && link.nodeId));
        const answer = await store.route.create({
          content: op.fact.trim(),
          category: "fact",
          scope: patternScope,
          alwaysOn: false,
          links,
          supersedes: op.ids[0]!,
          sessionId,
          ...(linkless ? { rehomed: true } : {}),
        });
        const problem = createdProblem(answer, patternScope, record);
        if (problem) throw coded(problem, "create_mismatch");
        made.set(index, answer.id);
        createdRows.push({ id: answer.id, ...(answer.updatedAt ? { updatedAt: answer.updatedAt } : {}) });
        recurrences.set(answer.id, op.ids.length);
        retired.add(op.ids[0]!);
        const kept: string[] = [];
        for (const id of op.ids.slice(1)) if (!(await retire(id, `${op.op === "merge" ? "merged" : "promoted"} into ${answer.id} by the nightly consolidation`))) kept.push(id);
        receipts.push({ op: index, kind: op.op, ok: true, ids: op.ids, created: answer.id, before: versions(record.rows, op.ids), after: { [answer.id]: answer.version ?? null }, ...(dropped ? { droppedLinks: dropped } : {}), ...(kept.length ? { notRetired: kept } : {}) });
      } else if (op.op === "rehome") {
        const row = record.rows.get(op.id)!;
        const answer = await store.route.create({
          content: `[re-homed] ${row.full ?? row.content}`.slice(0, 7_900),
          category: "fact",
          scope: patternScope,
          alwaysOn: false,
          links: row.links,
          rehomed: true,
          sessionId,
        });
        const problem = createdProblem(answer, patternScope, record);
        if (problem) throw coded(problem, "create_mismatch");
        made.set(index, answer.id);
        createdRows.push({ id: answer.id, ...(answer.updatedAt ? { updatedAt: answer.updatedAt } : {}) });
        const gone = await retire(op.id, `re-homed into ${answer.id} by the nightly consolidation`);
        receipts.push({ op: index, kind: "rehome", ok: true, ids: [op.id], created: answer.id, before: versions(record.rows, [op.id]), after: { [answer.id]: answer.version ?? null }, ...(gone ? {} : { notRetired: [op.id] }) });
      } else if (op.op === "retire") {
        const via = byId.get(op.newerId);
        let reason = `replaced by the newer row ${op.newerId} (nightly consolidation)`;
        if (via !== undefined) {
          const pattern = made.get(via);
          // The op that carries the newer row failed, so the pattern this retire points at was never written: the row stays.
          if (!pattern) throw coded(`the newer row ${op.newerId} was not carried into a pattern (op ${via} failed)`, "newer_failed");
          reason = `replaced by the newer row ${op.newerId}, now in ${pattern} (nightly consolidation)`;
        }
        await retire(op.id, reason);
        receipts.push({ op: index, kind: "retire", ok: retired.has(op.id), ids: [op.id], before: versions(record.rows, [op.id]) });
      }
    } catch (error) {
      const code = (error as { code?: unknown }).code;
      const ids = "ids" in op ? op.ids : "id" in op ? [op.id] : [];
      // A create that landed before a later step threw is still recorded, with the source rows that were not retired.
      const created = made.get(index);
      receipts.push({ op: index, kind: op.op, ok: false, ids, code: typeof code === "string" && code ? code : "failed", ...(created ? { created, notRetired: ids.filter((id) => !retired.has(id)) } : {}) });
    }
  }

  for (const [index, op] of plan.ops.entries()) {
    if (op.op !== "proposeTeam") continue;
    try {
      const asked = await proposeTeam(context, store, { bot, patternId: op.patternId, fact: op.fact, why: op.why, row: record.rows.get(op.patternId)! });
      receipts.push({ op: index, kind: "proposeTeam", ok: true, ids: [op.patternId], ...(asked ? { question: asked } : {}) });
    } catch (error) {
      const code = (error as { code?: unknown }).code;
      receipts.push({ op: index, kind: "proposeTeam", ok: false, ids: [op.patternId], code: typeof code === "string" && code ? code : "failed" });
    }
  }

  // The page, last. It cites real ids; a cite of a change that failed cannot be written.
  const failedOps = new Set(receipts.filter((receipt) => !receipt.ok).map((receipt) => receipt.op));
  let pageNote: string | undefined;
  let pageWritten = false;
  const unresolved = [...sources.keys()].filter((index) => failedOps.has(index));
  const citesFailed = unresolved.some((index) => plan.page.rules.some((rule) => rule.cites.some((cite) => (sources.get(index) ?? []).includes(cite))));
  const livePatterns = new Set([...record.rows.values()].filter((row) => row.tier === "pattern" && !retired.has(row.id)).map((row) => row.id));
  for (const id of made.values()) livePatterns.add(id);
  // The hash of the slice as this run left it: its own writes are in it, a row someone else wrote meanwhile is not, so it is read again next night.
  const fresh = createdRows.length ? await readSlice(store, workspace, bot).catch(() => undefined) : undefined;
  const freshAt = new Map((fresh?.rows ?? []).map((row) => [row.id, row.updatedAt]));
  const after = [...record.allRows.filter((row) => !retired.has(row.id)), ...createdRows.map((row) => ({ id: row.id, ...((freshAt.get(row.id) ?? row.updatedAt) ? { updatedAt: (freshAt.get(row.id) ?? row.updatedAt)! } : {}) }))];
  const sourceHash = hashOfRows(after);
  if (citesFailed) pageNote = "a rule cites a row whose change failed";
  else {
    const built = pageOf(plan, { ...checkContext, sourceHash }, (index) => made.get(index), recurrences);
    const problems = checkPlaybook(built, { livePatternIds: livePatterns, ...(previous ? { previous } : {}), now });
    if (problems.length) pageNote = problems[0]!;
    else {
      try {
        const id = await writePage(store, workspace, bot, built);
        pageWritten = true;
        receipts.push({ op: plan.ops.length, kind: "page", ok: true, ids: page.state === "ok" ? [page.row.id] : [], created: id, before: page.state === "ok" ? { [page.row.id]: page.row.version ?? null } : {} });
      } catch (error) {
        const code = (error as { code?: unknown }).code;
        pageNote = typeof code === "string" && code ? code : "page write failed";
        receipts.push({ op: plan.ops.length, kind: "page", ok: false, ids: [], code: pageNote });
      }
    }
  }
  record.closed = true;
  // These writes went through the slice route, not the host's memory tools, so the host's cache of the bot's slice is stale (E18 bug 6).
  context.host.memory?.invalidate(slice, { under: true });
  const failed = receipts.filter((receipt) => !receipt.ok);
  await recordConsolidation(context, { bot, phase: "apply", sessionId, receipts, sourceHash, ...(pageNote ? { reason: `page: ${pageNote}` } : {}) });
  if (failed.length > 0 || !pageWritten) {
    await context.gap(bot, `${bot}'s nightly consolidation did not finish cleanly: ${failed.length} change(s) failed${pageWritten ? "" : `, the playbook page was not written${pageNote ? ` (${pageNote})` : ""}`}.`);
  }
  return { applied: true, pageWritten, receipts, ...(pageNote ? { pageNote } : {}) };
}

