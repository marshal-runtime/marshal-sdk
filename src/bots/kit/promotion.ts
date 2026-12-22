import { createHash } from "node:crypto";

import type { DecisionEntry } from "../../decisions.js";
import { scopeString, type BrainMemoryLink } from "../../memory.js";
import { PATTERN_CHANGED, PROMOTION_UNLINKED, promotionToken, workspaceScope, type BotMemoryStore } from "../core/memory-slice.js";
import type { BotHostContext } from "../host/plugins.js";
import type { ListedRow } from "./plan.js";

const DAY_MS = 86_400_000;
/** A question left unanswered this long closes as "Keep in the bot" (v3 §2.6). */
export const PROMOTION_EXPIRY_MS = 14 * DAY_MS;
/** Run-state prefix of the open promotion questions of a bot (`kit/` is reserved to the host). */
export const PROMOTION_STATE_PREFIX = "kit/promotion/";
/** A desk entry whose `ref` starts with this is a promotion question; the Slack front calls {@link settlePromotion} for its answer. */
export const PROMOTION_REF_PREFIX = "bot-promotion:";
export const PROMOTE_OPTION = "Promote";
export const KEEP_OPTION = "Keep in the bot";
/** Who answers a question the owner left open for 14 days. */
const EXPIRY_BY = "expiry after 14 days";
/** Who answers a question about a pattern version that a newer question replaced. */
const REPLACED_BY = "replaced by a newer question";

/** One open promotion: the pattern and the version the owner was asked about. */
export interface PendingPromotion {
  bot: string;
  patternId: string;
  /** {@link promotionToken} of the pattern when asked. */
  token: string;
  fact: string;
  why: string;
  questionId: string;
  askedAt: string;
  /** A desk gap was raised for an approved promotion that waits on blocked memory writes (once, not on every poll). */
  blockedTold?: boolean;
  /** A settle failed and the owner was told; later failures of this question are not told again. */
  failTold?: boolean;
  /** When this answer's settle first failed; a day of failures gives it up (`SETTLE_GIVE_UP_MS`). */
  firstFailedAt?: string;
}

/**
 * How long an approved answer keeps being retried after its first failed settle. The poll runs every 10 minutes, and most
 * failures are a Brain outage or an expired credential that nobody fixes overnight: a day rides those out. Given up, the
 * answer is dropped without a settled outcome, so the pattern can be asked about again at the same version.
 */
export const SETTLE_GIVE_UP_MS = 24 * 60 * 60 * 1000;

/** Run-state prefix of the settled promotions of a bot: what each pattern's last question ended as, so it is not asked again. */
export const SETTLED_STATE_PREFIX = "kit/promotion-settled/";

/**
 * How a pattern's promotion question ended. A promoted pattern is never proposed again; a kept or expired one only at a new
 * version; an unlinked one (approved, but no link the Brain could open) also when its links change, since a link may leave the
 * version as it was.
 */
export interface SettledPromotion {
  patternId: string;
  token: string;
  outcome: "promoted" | "kept" | "expired" | "unlinked";
  /** For `unlinked`: the pattern's links when it was settled. */
  links?: string;
  at: string;
}

/** What a pattern links to, the same whether it was read by `get` or by a listing (targets only, in a fixed order). */
const linksOf = (links: readonly BrainMemoryLink[] | undefined): string =>
  createHash("sha256").update(JSON.stringify((links ?? []).map((link) => link.nodeId ?? link.path ?? "").filter(Boolean).sort())).digest("hex").slice(0, 24);

const hashOf = (patternId: string) => createHash("sha256").update(patternId).digest("hex").slice(0, 24);
const stateKey = (patternId: string): string => `${PROMOTION_STATE_PREFIX}${hashOf(patternId)}`;
const settledKey = (patternId: string): string => `${SETTLED_STATE_PREFIX}${hashOf(patternId)}`;

const markSettled = (context: BotHostContext, bot: string, pending: Pick<PendingPromotion, "patternId" | "token">, outcome: SettledPromotion["outcome"], links?: string) =>
  context.runState.put(bot, settledKey(pending.patternId), { patternId: pending.patternId, token: pending.token, outcome, ...(links === undefined ? {} : { links }), at: context.now().toISOString() } satisfies SettledPromotion);

const settledOf = async (context: BotHostContext, bot: string, patternId: string): Promise<SettledPromotion | undefined> => {
  const value = (await context.runState.get(bot, settledKey(patternId))) as Partial<SettledPromotion> | undefined;
  return value && value.patternId === patternId && typeof value.token === "string" && typeof value.outcome === "string" ? (value as SettledPromotion) : undefined;
};

/** Questions being settled now: the Slack button and the poll can hand over the same answer at once, and `promote` is a Brain round trip. */
const settling = new Set<string>();
const refOf = (workspace: string, bot: string, patternId: string, token: string): string => `${PROMOTION_REF_PREFIX}${workspace}/${bot}:${patternId}:${token}`;

const isPending = (value: unknown): value is PendingPromotion => {
  const pending = value as Partial<PendingPromotion> | null | undefined;
  return !!pending && typeof pending.bot === "string" && typeof pending.patternId === "string" && typeof pending.token === "string" && typeof pending.questionId === "string" && typeof pending.askedAt === "string";
};

/**
 * Asks the owner, on the bot's desk route, whether a pattern should become a team memory. The question records the pattern's
 * id and version, so an answer binds to what was shown. Asked once per pattern version: returns the question id, or undefined
 * when that version's question is open or settled, the pattern was promoted already, or an answer that waited was settled now.
 */
export async function proposeTeam(
  context: BotHostContext,
  store: BotMemoryStore,
  input: { bot: string; patternId: string; fact: string; why: string; row: Pick<ListedRow, "version" | "updatedAt" | "createdAt"> & { links?: readonly BrainMemoryLink[] } },
): Promise<string | undefined> {
  const { bot, patternId, fact, why } = input;
  const token = promotionToken(input.row);
  const key = stateKey(patternId);
  const settled = await settledOf(context, bot, patternId);
  const relinked = settled?.outcome === "unlinked" && settled.links !== linksOf(input.row.links);
  if (settled && (settled.outcome === "promoted" || (settled.token === token && !relinked))) return undefined;
  const held = await context.runState.get(bot, key);
  if (isPending(held)) {
    const entry = context.host.decisions.get(held.questionId);
    // An answer nobody has settled yet is settled first; its pattern is not asked about again tonight.
    if (entry?.status === "answered") {
      await settlePromotion(context, () => store, entry);
      return undefined;
    }
    if (entry && held.token === token) return undefined;
    // The question about an older version is closed on the desk, so an answer to it is not silently dropped later.
    if (entry && entry.status === "open") {
      await context.runState.delete(bot, key);
      await context.host.decisions.answer({ questionId: entry.id, choice: 1, text: KEEP_OPTION, route: "bot-kit", by: { name: REPLACED_BY } });
    }
  }
  const entry = await context.host.decisions.record({
    kind: "question",
    text: [
      `${bot} proposes a fact for the whole team (from its pattern ${patternId}):`,
      "",
      fact.trim(),
      "",
      `Why: ${why.trim()}`,
      "",
      `${PROMOTE_OPTION} saves it as a team memory in the workspace; ${KEEP_OPTION} leaves it in the bot's own memory. No answer in 14 days keeps it in the bot.`,
    ].join("\n"),
    options: [{ title: PROMOTE_OPTION }, { title: KEEP_OPTION }],
    recommendedIndex: 1,
    defaultTaken: KEEP_OPTION,
    ref: refOf(context.config.workspace.name, bot, patternId, token),
    to: [`bot:${bot}`],
  });
  const pending: PendingPromotion = { bot, patternId, token, fact: fact.trim(), why: why.trim(), questionId: entry.id, askedAt: context.now().toISOString() };
  await context.runState.put(bot, key, pending);
  return entry.id;
}

/** The result of looking at one answered promotion question. */
export type Settled =
  | { settled: false; reason: string }
  | { settled: true; promoted: false; reason: string }
  | { settled: true; promoted: true; teamMemoryId: string }
  | { settled: true; promoted: false; reason: "changed"; reasked?: string };

/** Open promotions of a bot. */
export async function pendingPromotions(context: BotHostContext, bot: string): Promise<{ key: string; pending: PendingPromotion }[]> {
  const found: { key: string; pending: PendingPromotion }[] = [];
  for (const key of await context.runState.list(bot, PROMOTION_STATE_PREFIX)) {
    const value = await context.runState.get(bot, key);
    if (isPending(value)) found.push({ key, pending: value });
  }
  return found;
}

/**
 * What an answer to a promotion question does. `Promote` re-reads the pattern: when its version is not the one the owner saw,
 * the question is asked again (with the pattern as it is now) and nothing is written; otherwise the team memory is written
 * with the owner's credential through the slice route's one outside write (scope `workspace:<ws>`, `audience: "team"`,
 * category `fact`, those of the pattern's links the Brain can open, the pattern id in the text; a pattern with none is kept in the bot and the owner is told). Anything else keeps the
 * pattern where it is. The Slack front calls this with the desk entry of an answer it received; the host's poll calls it for
 * answers that came another way. Safe to call twice, also at once: a question being settled is skipped by a second call
 * (the host is one process under its lock), and a settled question has no pending record left.
 */
export async function settlePromotion(context: BotHostContext, store: (bot: string) => BotMemoryStore, entry: DecisionEntry): Promise<Settled> {
  if (entry.kind !== "question" || !entry.ref?.startsWith(PROMOTION_REF_PREFIX)) return { settled: false, reason: "not a promotion question" };
  if (entry.status !== "answered" || !entry.answer) return { settled: false, reason: "not answered yet" };
  if (settling.has(entry.id)) return { settled: false, reason: "this answer is being settled now" };
  settling.add(entry.id);
  try {
    return await settleHeld(context, store, entry);
  } finally {
    settling.delete(entry.id);
  }
}

async function settleHeld(context: BotHostContext, store: (bot: string) => BotMemoryStore, entry: DecisionEntry): Promise<Settled> {
  const target = entry.to?.find((route) => route.startsWith("bot:"));
  const bot = target?.slice("bot:".length);
  if (!bot || !context.bots.has(bot)) return { settled: false, reason: "no such bot" };
  const found = (await pendingPromotions(context, bot)).find(({ pending }) => pending.questionId === entry.id);
  if (!found) return { settled: false, reason: "no open promotion for this question" };
  const { key, pending } = found;
  const promote = entry.answer!.choice === 0 || entry.answer!.text === PROMOTE_OPTION;
  if (!promote) {
    await markSettled(context, bot, pending, entry.answer!.by?.name === EXPIRY_BY ? "expired" : "kept");
    await context.runState.delete(bot, key);
    return { settled: true, promoted: false, reason: "kept in the bot" };
  }
  if (context.memoryWritesBlocked?.(bot)) {
    if (!pending.blockedTold) {
      await context.gap(bot, `A promotion for ${bot} waits: the Brain's signed-in person is not the bot's owner, so its memory writes are off.`);
      await context.runState.put(bot, key, { ...pending, blockedTold: true } satisfies PendingPromotion);
    }
    return { settled: false, reason: "memory writes are off" };
  }
  const own = store(bot);
  const pattern = await own.route.get?.({ id: pending.patternId });
  if (!pattern) {
    await context.runState.delete(bot, key);
    await context.gap(bot, `A promotion for ${bot} was approved, but its pattern ${pending.patternId} is gone; nothing was shared.`);
    return { settled: true, promoted: false, reason: "pattern gone" };
  }
  const reask = async (): Promise<Settled> => {
    await context.runState.delete(bot, key);
    const reasked = await proposeTeam(context, own, { bot, patternId: pending.patternId, fact: pending.fact, why: `${pending.why} (the pattern changed after the first question; it reads differently now)`, row: pattern });
    return { settled: true, promoted: false, reason: "changed", ...(reasked ? { reasked } : {}) };
  };
  if (promotionToken(pattern) !== pending.token) return reask();
  // The pattern's own links only: the Brain's traverse starts from a memory's links, and a link to the private pattern is no
  // node it can start from, so the team row could not be opened (E19, finding 16). The pattern's id stays in the text.
  const links: BrainMemoryLink[] = [...pattern.links];
  try {
    const team = await own.promote({ patternId: pending.patternId, expect: pending.token, content: `${pending.fact}\n\n(From the bot ${bot}, pattern ${pending.patternId}.)`.slice(0, 7_900), links });
    // Written over the bot's route, not the host's memory tools: the team scope's cached rows are read again on the next turn.
    context.host.memory?.invalidate(scopeString(workspaceScope(context.config.workspace.name)));
    await markSettled(context, bot, pending, "promoted");
    await context.runState.delete(bot, key);
    return { settled: true, promoted: true, teamMemoryId: team.id };
  } catch (error) {
    if ((error as { code?: unknown }).code === PATTERN_CHANGED) return reask();
    if ((error as { code?: unknown }).code === PROMOTION_UNLINKED) {
      // Told first, so the owner hears that the pattern needs a link even when the bookkeeping after it fails.
      await context.gap(bot, `A promotion for ${bot} was approved, but pattern ${pending.patternId} has no link the Brain can open, so nothing was shared. Link it to the DAG, table or file it is about; the next consolidation can propose it again.`);
      await markSettled(context, bot, pending, "unlinked", linksOf(pattern.links));
      await context.runState.delete(bot, key);
      return { settled: true, promoted: false, reason: "no link the Brain can open" };
    }
    throw error;
  }
}

/**
 * The host's poll: settles answered promotion questions the front did not hand over, and closes those open for more than
 * 14 days as `Keep in the bot` (an answer on the desk, by the host).
 */
export async function pollPromotions(context: BotHostContext, bot: string, store: (bot: string) => BotMemoryStore): Promise<number> {
  let settled = 0;
  for (const { key, pending } of await pendingPromotions(context, bot)) {
    const entry = context.host.decisions.get(pending.questionId);
    if (!entry) {
      await context.runState.delete(bot, key);
      continue;
    }
    if (entry.status === "answered") {
      // One answer that cannot be settled (the Brain down, a write refused) does not hold up the others; the owner hears of it once.
      try {
        const result = await settlePromotion(context, store, entry);
        if (result.settled) settled += 1;
      } catch (error) {
        const why = error instanceof Error ? error.message : String(error);
        context.log(`bot-kit: the promotion of ${bot} pattern ${pending.patternId} could not be settled: ${why}`);
        try {
          // The record as it is now: the settle may have deleted it or flagged it before it failed.
          const now = await context.runState.get(bot, key);
          if (!isPending(now)) continue;
          // An unreadable stamp (a hand-edited state file) counts from now, so the answer is still given up a day later.
          const firstFailedAt = now.firstFailedAt && Number.isFinite(Date.parse(now.firstFailedAt)) ? now.firstFailedAt : context.now().toISOString();
          if (context.now().getTime() - Date.parse(firstFailedAt) >= SETTLE_GIVE_UP_MS) {
            // Told before the record goes, so the owner hears of it whenever it goes.
            await context.gap(bot, `An approved promotion for ${bot} (pattern ${now.patternId}) could not be settled for a day and was dropped: ${why}. Nothing was shared; the next consolidation may propose it again.`);
            await context.runState.delete(bot, key);
            settled += 1;
            continue;
          }
          if (!now.failTold) await context.gap(bot, `An approved promotion for ${bot} (pattern ${now.patternId}) could not be settled: ${why}. It is tried again on every poll for a day.`);
          await context.runState.put(bot, key, { ...now, failTold: true, firstFailedAt } satisfies PendingPromotion);
        } catch (inner) {
          context.log(`bot-kit: could not record the failed promotion of ${bot} pattern ${pending.patternId}: ${inner instanceof Error ? inner.message : String(inner)}`);
        }
      }
      continue;
    }
    if (context.now().getTime() - Date.parse(pending.askedAt) >= PROMOTION_EXPIRY_MS) {
      await context.host.decisions.answer({ questionId: entry.id, choice: 1, text: KEEP_OPTION, route: "bot-kit", by: { name: EXPIRY_BY } });
      await markSettled(context, bot, pending, "expired");
      await context.runState.delete(bot, key);
      settled += 1;
    }
  }
  return settled;
}
