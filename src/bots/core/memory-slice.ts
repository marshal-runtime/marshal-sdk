import {
  brainCapabilityRoute,
  companyBrainStores,
  errorCodeOf,
  listAll,
  NOT_FOUND_CODES,
  scopeString,
  type BrainCall,
  type BrainDescribe,
  type BrainMemory,
  type BrainMemoryLink,
  type BrainMemoryRoute,
  type MemoryOptions,
  type MemoryStore,
} from "../../memory.js";
import type { SessionRecord } from "../../session-store.js";
import { BOT_LABEL, BOT_MEMORY_TIERS, BOT_ROLE_LABEL, BOT_ROLES, type BotMemoryTier, type BotRole } from "../types.js";
import { MAX_RULE_CHARS, parsePlaybook, PLAYBOOK_SHOWN_MAX_BYTES, shownBytes, type PlaybookPage } from "./playbook/index.js";
import {
  BOT_FENCE_REFUSAL,
  BOT_LINK_REFUSAL,
  BOT_OPENING_TIMEOUT_MS,
  BOT_ROLE_REFUSAL,
  BOT_SLICE_REFUSAL,
  BOT_WRITE_REFUSAL,
  BOT_WRITE_REFUSED,
  DEFAULT_WRITE_TIER,
  inBotSlice,
  isBotScope,
  normalizeNodeId,
  ownerOnlyAccess,
  PATTERN_CHANGED,
  PROMOTION_UNLINKED,
  promotionToken,
  renderPlaybook,
  rowVisibility,
  sliceScopes,
  storedLinks,
  sliceTierOf,
  WRITABLE_TIERS,
  workspaceScope,
  botPageScope,
  botSliceScope,
  botTierScope,
  type BotAuthorStep,
} from "./slice-rules.js";

// The runtime-free rules live in slice-rules.ts (also the portable bot entry's); every name that was exported here still is.
export {
  BOT_FENCE_REFUSAL,
  BOT_LINK_REFUSAL,
  BOT_OPENING_TIMEOUT_MS,
  BOT_ROLE_REFUSAL,
  BOT_SLICE_REFUSAL,
  BOT_WRITE_REFUSAL,
  BOT_WRITE_REFUSED,
  botPageScope,
  botSliceScope,
  botTierScope,
  isBotScope,
  normalizeNodeId,
  ownerOnlyAccess,
  PATTERN_CHANGED,
  PROMOTION_UNLINKED,
  promotionToken,
  renderPlaybook,
  workspaceScope,
  type BotAuthorStep,
};

const refuse = (message = BOT_SLICE_REFUSAL) => Object.assign(new Error(message), { code: "invalid-request" });

/** What the page scope holds: nothing, exactly one owner-only row that is a valid `bot-playbook/v1`, or something to distrust. */
export type PageRead = { state: "none" } | { state: "ok"; row: BrainMemory; page: PlaybookPage } | { state: "bad"; problem: string };

interface SliceContext {
  call: BrainCall;
  workspace: string;
  bot: string;
  owner: string;
  role: BotRole;
  now: () => number;
  /** Told once per store (a host start) when the playbook page cannot be trusted. */
  onOpeningProblem?: (reason: string) => void;
  /** The owner's playbook switch, asked on every `opening`: off shows no page (default on). */
  playbookOn?: () => boolean;
}

const KNOWN_ROLE = new Set<string>(BOT_ROLES);
const KIND_TTL_MS = 60 * 60 * 1000;

/** A node kind as an answer states it: `kind`, or `entityKind`. */
const kindOfNode = (node: unknown): unknown => (node && typeof node === "object" ? ((node as { kind?: unknown }).kind ?? (node as { entityKind?: unknown }).entityKind) : undefined);

/**
 * What a `knowledge.context` answer says about the node a link names: `missing` for an empty or failed answer, `memory`
 * when the node is a memory (a link to a memory is no link to what the memory is about), `node` otherwise. The answer's
 * shape is the Brain's, so only an explicit empty or failure counts as missing.
 */
function answerNode(answer: unknown): "node" | "missing" | "memory" {
  if (!answer || typeof answer !== "object") return "missing";
  const fields = answer as { success?: unknown; found?: unknown; error?: unknown; node?: unknown; target?: unknown; nodes?: unknown };
  if (fields.success === false || fields.found === false || fields.error) return "missing";
  if (Array.isArray(fields.nodes) && fields.nodes.length === 0 && !fields.node && !fields.target) return "missing";
  return kindOfNode(fields.node) === "memory" || kindOfNode(fields.target) === "memory" ? "memory" : "node";
}

/**
 * Whether `knowledge.schema` lists the `bot` kind: a string `bot` in a kinds list, or a kind entry named `bot`; a field or an edge named `bot` does not count.
 * The live answer carries the kinds under `result` (`{source, cloud, result: {kinds: [{kind, group, count}]}}`).
 */
function listsBotKind(answer: unknown): boolean {
  const outer = (answer as { result?: unknown } | null | undefined) ?? {};
  const body = outer.result && typeof outer.result === "object" ? outer.result : outer;
  const kinds = (body as { kinds?: unknown; nodeKinds?: unknown; entityKinds?: unknown; entityTypes?: unknown } | null | undefined) ?? {};
  const lists = [kinds.kinds, kinds.nodeKinds, kinds.entityKinds, kinds.entityTypes].flatMap((list) => (Array.isArray(list) ? list : list && typeof list === "object" ? Object.keys(list).map((name) => name) : []));
  return lists.some((entry) => entry === "bot" || (entry && typeof entry === "object" && ["kind", "name", "id"].some((key) => (entry as Record<string, unknown>)[key] === "bot")));
}

/**
 * The slice route (v3 §2): tiers as child scopes with pinned categories, every write private to the owner, the record's
 * own scope as the fence for corrections, a resolved graph link on episodes and patterns, and a read filter that keeps
 * only the bot's own owner-private rows. `get` is the fence: without it nothing is changed.
 */
function sliceRoute(inner: BrainMemoryRoute, context: SliceContext) {
  const scopes = sliceScopes(context.workspace, context.bot);
  const slice = scopes.slice;
  const tierScopes = scopes.tiers;
  const writable = WRITABLE_TIERS;
  const defaultTier = DEFAULT_WRITE_TIER;
  const stats = { foreign: 0 };

  const inSlice = (scope: string) => inBotSlice(scopes, scope);
  const tierOf = (scope: string): BotMemoryTier | undefined => sliceTierOf(scopes, scope);

  /**
   * A row is the bot's to see: outside any slice only team rows (access includes `staff`; the owner's own `audience: "me"`
   * rows in the workspace scope are not for a session that answers colleagues); in its slice only its own, owner-private,
   * non-page rows. A row the Brain sent without access is a team row (the extension always sends it).
   */
  const visible = (record: BrainMemory, allowPage = false): boolean => {
    const verdict = rowVisibility(record, scopes, context.owner, allowPage);
    if (verdict === "foreign") stats.foreign += 1;
    return verdict === "visible";
  };
  const only = (records: BrainMemory[], allowPage = false) => records.filter((record) => visible(record, allowPage));

  /** Reads the target first and acts only when its own stored scope is in the slice and its role may change that tier. */
  const fenced = async (id: string, options: { missingOk?: boolean } = {}): Promise<BrainMemory | undefined> => {
    if (context.role === "chat") throw refuse(BOT_ROLE_REFUSAL);
    if (!inner.get) throw refuse(BOT_FENCE_REFUSAL);
    const record = await inner.get({ id });
    if (!record) {
      if (options.missingOk) return undefined;
      throw Object.assign(new Error(`No memory ${id} in this bot's slice.`), { code: "not-found" });
    }
    if (typeof record.scope !== "string" || !inSlice(record.scope) || !visible(record, true)) throw refuse(BOT_FENCE_REFUSAL);
    const tier = tierOf(record.scope);
    // A row in the bare slice (written before tiers existed) belongs to no tier; only the consolidator re-homes and retires it.
    const legacy = !tier && record.scope === slice && context.role === "consolidator";
    if (!legacy && (!tier || !writable[context.role].includes(tier))) throw refuse(BOT_FENCE_REFUSAL);
    return record;
  };

  const linkCache = new Set<string>();
  const resolves = async (id: string): Promise<boolean> => {
    const node = normalizeNodeId(id);
    if (linkCache.has(node)) return true;
    let answer: unknown;
    try {
      answer = await context.call("knowledge.context", { target: { kind: "node", id: node } });
    } catch (error) {
      if (NOT_FOUND_CODES.has(errorCodeOf(error))) return false;
      throw error;
    }
    const found = answerNode(answer) === "node";
    if (found) linkCache.add(node);
    return found;
  };
  const pathCache = new Set<string>();
  /** Whether the Brain opens a path link as indexed code: a traverse starts from a link's path the way it does from a node id. */
  const pathResolves = async (path: string): Promise<boolean> => {
    if (pathCache.has(path)) return true;
    let answer: unknown;
    try {
      answer = await context.call("knowledge.context", { target: { kind: "code", path } });
    } catch (error) {
      if (NOT_FOUND_CODES.has(errorCodeOf(error))) return false;
      throw error;
    }
    const found = answerNode(answer) === "node";
    if (found) pathCache.add(path);
    return found;
  };
  /**
   * The links a traverse can start from: a node or path link that does not resolve (a memory id, a node gone or mistyped, an
   * unindexed path) fails the whole traverse, so it is left out. Other kinds (a person, a session) are not walked and are kept.
   * Checked five at a time.
   */
  const openableLinks = async (links: readonly BrainMemoryLink[]): Promise<BrainMemoryLink[]> => {
    const given = storedLinks(links) ?? [];
    const open: boolean[] = [];
    for (let at = 0; at < given.length; at += 5) {
      open.push(
        ...(await Promise.all(
          given.slice(at, at + 5).map((link) =>
            typeof link.nodeId === "string" && link.nodeId ? resolves(link.nodeId) : typeof link.path === "string" && link.path ? pathResolves(link.path) : Promise.resolve(true),
          ),
        )),
      );
    }
    return given.filter((_, index) => open[index]);
  };
  const requireLink = async (links: readonly BrainMemoryLink[] | undefined) => {
    for (const link of storedLinks(links) ?? []) if (typeof link.nodeId === "string" && link.nodeId && (await resolves(link.nodeId))) return;
    throw refuse(BOT_LINK_REFUSAL);
  };

  let kind: { at: number; listed: boolean } | undefined;
  const botKindListed = async (): Promise<boolean> => {
    const now = context.now();
    if (kind && now - kind.at < KIND_TTL_MS) return kind.listed;
    let listed = false;
    try {
      listed = listsBotKind(await context.call("knowledge.schema", {}));
    } catch {
      listed = false;
    }
    kind = { at: now, listed };
    return listed;
  };
  const step = async (): Promise<BotAuthorStep> => {
    const fields = (await inner.createFields?.()) ?? new Set<string>();
    if (fields.has("actingAs") && (await botKindListed())) return "B";
    return fields.has("statedBy") ? "A" : "A0";
  };

  /** `create` and `update` carry text the Brain screens; `link` and `delete` carry none, so they are not wrapped. */
  const writeRefused = async <T>(run: () => Promise<T>): Promise<T> => {
    try {
      return await run();
    } catch (error) {
      // The route's own checks have passed by now: the Brain rejecting the write (the extension's `cloud_brain_rejected`, or `invalid-request` from an older one or an in-process route) is the write refused.
      const code = errorCodeOf(error);
      if (code === "cloud_brain_rejected" || code === "invalid-request" || /^memory_/.test(code)) throw Object.assign(new Error(`${BOT_WRITE_REFUSAL}: ${(error as Error).message}`), { code: BOT_WRITE_REFUSED, cause: error });
      throw error;
    }
  };

  /**
   * The page scope read raw, before the read filter: it is the page only when it holds exactly one live row, that row is
   * the owner's alone and it parses as `bot-playbook/v1` (r4 N1: a planted row beside the real one is not silently dropped).
   * The scope is read to its end (r4 N3: a server page counts stored rows, so retired rows can fill the first one), and a
   * page larger than the playbook's limits is not rendered.
   */
  const pageRead = async (): Promise<PageRead> => {
    const listed = await listAll(inner, { scope: tierScopes.page, limit: 5 }, { maxPages: 10 });
    if (!listed.complete) return { state: "bad", problem: "the page scope could not be read to its end" };
    const rows = listed.memories.filter((row) => !row.retiredAt);
    if (rows.length === 0) return { state: "none" };
    if (rows.length > 1) return { state: "bad", problem: `the page scope holds ${rows.length} rows` };
    const row = rows[0]!;
    if (!ownerOnlyAccess(row.access, context.owner)) return { state: "bad", problem: "the page row is readable by more than its owner" };
    const parsed = parsePlaybook(row.content);
    if (!parsed.ok) return { state: "bad", problem: `the page row is not a bot-playbook/v1 page: ${parsed.reasons[0] ?? "unreadable"}` };
    if (parsed.page.rules.some((rule) => rule.text.length > MAX_RULE_CHARS)) return { state: "bad", problem: `the page row has a rule longer than ${MAX_RULE_CHARS} characters` };
    if (shownBytes(parsed.page.rules) > PLAYBOOK_SHOWN_MAX_BYTES) return { state: "bad", problem: `the page row's rules are over ${PLAYBOOK_SHOWN_MAX_BYTES} bytes` };
    return { state: "ok", row, page: parsed.page };
  };
  /**
   * The one write outside the slice (v3 §2.6): a team memory in the workspace scope, from a pattern the owner approved. It
   * goes through the same fence (the pattern is read first and must sit in the slice's pattern tier) and is bound to the
   * pattern's version, so a pattern that changed since the question was asked is not shared.
   */
  const promote = async (input: { patternId: string; expect: string; content: string; links: readonly BrainMemoryLink[]; sessionId?: string }): Promise<BrainMemory> => {
    if (context.role !== "consolidator") throw refuse(BOT_ROLE_REFUSAL);
    const pattern = (await fenced(input.patternId))!;
    if (tierOf(pattern.scope) !== "pattern") throw refuse(BOT_FENCE_REFUSAL);
    if (promotionToken(pattern) !== input.expect) throw Object.assign(new Error("The pattern changed since the question was asked."), { code: PATTERN_CHANGED });
    // Only links the Brain can open are shared: a team row with one dangling link cannot be opened at all, and one with none hangs off nothing.
    const links = await openableLinks(input.links);
    if (!links.some((link) => link.nodeId || link.path)) throw Object.assign(new Error("The pattern has no link the Brain can open, so a team memory of it would hang off nothing."), { code: PROMOTION_UNLINKED });
    const fields = (await inner.createFields?.()) ?? new Set<string>();
    return writeRefused(() =>
      inner.create({
        content: input.content,
        category: "fact",
        scope: scopeString(workspaceScope(context.workspace)),
        alwaysOn: false,
        audience: "team",
        links,
        ...(fields.has("statedBy") ? { statedBy: "agent" as const, ...(input.sessionId ? { statedSessionId: input.sessionId } : {}) } : {}),
      }),
    );
  };
  let problemTold = false;
  const opening = async (): Promise<{ id: string; text: string }[]> => {
    if (context.role === "consolidator" || context.playbookOn?.() === false) return [];
    const read = await pageRead();
    if (read.state === "ok") return [{ id: read.row.id, text: renderPlaybook(read.page) }];
    if (read.state === "bad" && !problemTold) {
      problemTold = true;
      context.onOpeningProblem?.(read.problem);
    }
    return [];
  };

  const route: BrainMemoryRoute = {
    ...inner,
    create: async (input) => {
      if (context.role === "chat") throw refuse(BOT_ROLE_REFUSAL);
      const { rehomed, ...given } = input;
      input = given;
      if (rehomed && (context.role !== "consolidator" || input.scope !== tierScopes.pattern)) throw refuse();
      if (input.category === "preference" || input.category === "decision" || input.alwaysOn === true) throw refuse();
      const tier = input.scope === slice ? defaultTier[context.role] : tierOf(input.scope);
      if (!tier || (input.scope !== slice && input.scope !== tierScopes[tier]) || !writable[context.role].includes(tier)) throw refuse();
      let supersedes: string | undefined;
      if (input.supersedes) supersedes = (await fenced(input.supersedes))!.id;
      if (tier !== "page" && !rehomed) await requireLink(input.links);
      const reached = await step();
      const fields = (await inner.createFields?.()) ?? new Set<string>();
      return writeRefused(() =>
        inner.create({
          ...input,
          ...(input.links ? { links: storedLinks(input.links) } : {}),
          scope: tierScopes[tier],
          category: BOT_MEMORY_TIERS[tier],
          alwaysOn: false,
          audience: "me",
          ...(supersedes ? { supersedes } : {}),
          ...(fields.has("statedBy") ? { statedBy: "agent" as const, ...(input.sessionId ? { statedSessionId: input.sessionId } : {}) } : {}),
          ...(reached === "B" ? { actingAs: `bot:${context.workspace}/${context.bot}` } : {}),
        }),
      );
    },
    update: async (input) => {
      if (input.alwaysOn === true || input.category === "preference" || input.category === "decision") throw refuse();
      const record = (await fenced(input.id))!;
      if (input.links !== undefined && tierOf(record.scope) !== "page") await requireLink(input.links);
      const { category: _category, ...rest } = input;
      return writeRefused(() => inner.update({ ...rest, ...(rest.links ? { links: storedLinks(rest.links) } : {}), id: record.id, scopes: [slice] }));
    },
    link: async (input) => {
      const record = (await fenced(input.id))!;
      const links = storedLinks(input.links) ?? [];
      for (const link of links) if (typeof link.nodeId === "string" && !(await resolves(link.nodeId))) throw refuse(BOT_LINK_REFUSAL);
      if (!links.length && input.links.length) return record;
      return inner.link({ ...input, links, id: record.id, scopes: [slice] });
    },
    delete: async (input) => {
      const record = await fenced(input.id, { missingOk: true });
      if (!record) return false;
      return inner.delete({ ...input, id: record.id, scopes: [slice] });
    },
    ...(inner.restore
      ? {
          // Restoring brings a row back to readers: only a row of the bot's own slice (owner-only, in a tier its role changes).
          restore: async (input: { id: string }) => {
            const record = (await fenced(input.id))!;
            return inner.restore!({ ...input, id: record.id });
          },
        }
      : {}),
    get: async (input) => {
      const record = await inner.get?.(input);
      return record && visible(record) ? record : undefined;
    },
    search: async (input) => only(await inner.search(input)),
    list: async (input) => only(await inner.list(input), input.scope === tierScopes.page),
    ...(inner.listPage
      ? {
          listPage: async (input: Parameters<NonNullable<BrainMemoryRoute["listPage"]>>[0]) => {
            const page = await inner.listPage!(input);
            return { ...page, memories: only(page.memories, input.scope === tierScopes.page) };
          },
        }
      : {}),
  };
  return { route, step, stats, pageRead, opening, promote };
}

/** What a bot session's memory store adds to `MemoryStore`: the authorship step reached and the foreign rows its reads dropped. */
export interface BotMemoryStore extends MemoryStore {
  /** Which step of the authorship ladder the Brain extension and the Brain reach (P9). */
  step(): Promise<BotAuthorStep>;
  /** In-slice rows a read dropped because their access is not the owner's alone (r4 N1). */
  foreignRows(): number;
  /** The playbook page as the page scope holds it, read raw (the consolidator's previous page, and what `opening` shows). */
  page(): Promise<PageRead>;
  /** The consolidator's one write outside the slice: a team memory from an approved pattern, bound to the pattern's {@link promotionToken}. */
  promote(input: { patternId: string; expect: string; content: string; links: readonly BrainMemoryLink[]; sessionId?: string }): Promise<BrainMemory>;
}

/**
 * A bot session's only memory store: the workspace home with scopes [workspace, bot slice, tier=episode, tier=pattern],
 * writing to the tier its role owns (`work`: episode, `consolidator`: pattern, `chat`: none), and a route that pins
 * categories, writes private rows, fences corrections by the record's own scope and drops foreign slice rows on read.
 * The playbook page scope is not among its scopes.
 */
export function botMemoryStore(
  call: BrainCall,
  input: { workspace: string; bot: string; owner: string; role?: BotRole; describe?: BrainDescribe; now?: () => number; onOpeningProblem?: (reason: string) => void; playbookOn?: () => boolean },
): BotMemoryStore {
  const role = input.role ?? "work";
  const { route, step, stats, pageRead, opening, promote } = sliceRoute(
    brainCapabilityRoute("brain:workspace", call, { home: "workspace", ...(input.describe ? { describe: input.describe } : {}), ...(input.now ? { now: input.now } : {}) }),
    { call, workspace: input.workspace, bot: input.bot, owner: input.owner, role, now: input.now ?? Date.now, ...(input.onOpeningProblem ? { onOpeningProblem: input.onOpeningProblem } : {}), ...(input.playbookOn ? { playbookOn: input.playbookOn } : {}) },
  );
  const writeScope = role === "work" ? "episode" : role === "consolidator" ? "pattern" : undefined;
  return {
    home: "workspace",
    route,
    scopes: [workspaceScope(input.workspace), botSliceScope(input.workspace, input.bot), botTierScope(input.workspace, input.bot, "episode"), botTierScope(input.workspace, input.bot, "pattern")],
    ...(writeScope ? { writeScope } : {}),
    ...(role === "consolidator" ? { inPrompt: false as const } : { opening, ...(role === "work" ? { openingTimeoutMs: BOT_OPENING_TIMEOUT_MS } : {}) }),
    step,
    foreignRows: () => stats.foreign,
    page: pageRead,
    promote,
  };
}

/**
 * `MemoryOptions.store` for a bot host: a session labelled `bot` gets only `botMemoryStore` (no personal home), with the
 * role of its `botRole` label (absent is `work`, an unknown one `chat`: reads, writes nothing); any other session gets the workspace
 * home only. `botOf` reads the session's `bot` label.
 */
export function botMemoryStores(
  call: BrainCall,
  input: {
    workspace: string;
    ownerOf: (bot: string) => string;
    botOf?: (session: SessionRecord | undefined) => string | undefined;
    roleOf?: (session: SessionRecord | undefined) => BotRole | undefined;
    describe?: BrainDescribe;
    /** The playbook page of a bot cannot be trusted (once per bot and host start). */
    onOpeningProblem?: (bot: string, reason: string) => void;
    /** Whether the bot's playbook is on (owner switch); asked on every `opening`. */
    playbookOf?: (bot: string) => boolean;
  },
): NonNullable<MemoryOptions["store"]> {
  const botOf = input.botOf ?? ((session: SessionRecord | undefined) => session?.labels?.[BOT_LABEL]);
  const roleOf =
    input.roleOf ??
    ((session: SessionRecord | undefined): BotRole => {
      const label = session?.labels?.[BOT_ROLE_LABEL];
      // The memory store gives an unknown label the least: a session that writes nothing (the host's capability tables give it the narrowest tools).
      return label === undefined ? "work" : KNOWN_ROLE.has(label) ? (label as BotRole) : "chat";
    });
  // The host asks for a session's stores on every read and write: one store per bot and role keeps the route's caches.
  const held = new Map<string, BotMemoryStore>();
  return (session) => {
    const bot = botOf(session);
    if (!bot) return companyBrainStores(call, { workspace: input.workspace });
    const role = roleOf(session) ?? "work";
    const key = `${bot}\u0000${role}`;
    let store = held.get(key);
    if (!store) {
      store = botMemoryStore(call, {
        workspace: input.workspace,
        bot,
        owner: input.ownerOf(bot),
        role,
        ...(input.describe ? { describe: input.describe } : {}),
        ...(input.onOpeningProblem ? { onOpeningProblem: (reason: string) => input.onOpeningProblem!(bot, reason) } : {}),
        ...(input.playbookOf ? { playbookOn: () => input.playbookOf!(bot) } : {}),
      });
      held.set(key, store);
    }
    return [store];
  };
}
