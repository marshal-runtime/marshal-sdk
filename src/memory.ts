// Memory on every host (docs/memory.md): marshal.tool.remember / recall / forget / link under the desktop's names,
// kept as memory nodes in a Brain graph (Spanner) with links to code, sessions, people and entities. There is no other
// store: no JSON objects, no files, no proposal a person approves. A host never defines its own memory tools; it says
// which Brain store(s) and which scopes a session uses (`memory.store(session)`: one store, or a `personal` and a
// `workspace` home, R8), and preferences are rendered into every session's prompt from a cache that no turn waits on
// after a scope's first read (R31).
import { RUNTIME_PROTOCOL_VERSION, type CapabilityProvider, type InvocationContext } from "@marshal/runtime";

import { callerSessionId } from "./agent-provider.js";
import type { JevAskRequest } from "./models/jev/api.js";
import type { JudgeResult } from "./models/judge.js";
import type { PromptMemoryEntry, SessionPromptContext } from "./prompt.js";
import type { SessionRecord, SessionStore } from "./session-store.js";

export const MEMORY_CATEGORIES = ["preference", "decision", "fact", "context"] as const;
export type MemoryCategory = (typeof MEMORY_CATEGORIES)[number];

/**
 * Where a memory lives (Omer R8): `personal` is the person's own home in the default Brain (preferences, private facts
 * such as a birthday), shown in every workspace; `workspace` is the session workspace's own Brain, where a memory links
 * to that workspace's real code nodes.
 */
export const MEMORY_HOMES = ["personal", "workspace"] as const;
export type MemoryHome = (typeof MEMORY_HOMES)[number];

/**
 * A place memories are kept for, inside one Brain store. Marley: `{id: "brand", key: {brand}}` and
 * `{id: "person", key: {brand, member}}`; a single-workspace host: `{id: "workspace", key: {workspace}}`.
 */
export interface MemoryScope {
  /** The scope's name as sessions use it (`appliesTo`): lower-case letters, digits, `-`, `_`. */
  id: string;
  key: Record<string, string>;
  /**
   * A single bare value instead of `key`: the scope string is `<id>:<name>`, the name as given. The workspace home uses
   * it (`workspace:<workspace name>`), byte for byte the desktop's `workspaceScope` and the Brain extension's default.
   */
  name?: string;
  /**
   * A scope this one nests in: the scope string is `<under's string>/<key parts or name>`, e.g. a bot's slice
   * `workspace:zyg/bot=databot` under the workspace home. Without it the string is unchanged.
   */
  under?: MemoryScope;
}

/** One edge from a memory: exactly one target (a graph node, a code path with an optional symbol, a session, a person). */
export interface BrainMemoryLink {
  nodeId?: string;
  path?: string;
  symbol?: string;
  sessionId?: string;
  personId?: string;
  /** The edge's relation, e.g. `about`, `explains`, `learned_in`. The Brain picks one when absent. */
  rel?: string;
}

/** A memory node as the Brain returns it. */
export interface BrainMemory {
  id: string;
  content: string;
  category: MemoryCategory;
  /** The scope string it lives in (`scopeString`). */
  scope: string;
  /** Rendered into every session of its scope (preferences are always on). */
  alwaysOn: boolean;
  createdAt: string;
  updatedAt?: string;
  links: BrainMemoryLink[];
  /** The session that wrote it. */
  sessionId?: string;
  author?: string;
  /**
   * Who may read it, as the Brain stores it (`staff`, `user:<email>`, `brand:<id>`, `group:<name>`), when the route
   * returns it. A bot's slice keeps only rows whose access is its owner's alone (v3 r4 N1).
   */
  access?: string[];
  /** The record's version, when the route returns it: a promotion is bound to the version it was asked about. */
  version?: number;
  /** When the row was retired, when the route returns it: a create answered with a retired row is not a new row. */
  retiredAt?: string;
  /** The home of the store it was read from or written to (set by the host when the session's store has one). */
  home?: MemoryHome;
}

/** Who the words of a memory came from (the Brain's memory card, always recorded as claimed, never verified). */
export const MEMORY_STATED_BY = ["person", "person-quoted", "agent", "source", "import"] as const;
export type MemoryStatedBy = (typeof MEMORY_STATED_BY)[number];

/** A page of a scope listing: the Brain's cursor counts stored rows, so a short page is not the end; `nextOffset` is. */
export interface BrainMemoryPage {
  memories: BrainMemory[];
  /** Absent at the end of the listing. */
  nextOffset?: number;
}

/**
 * A Brain store's memory operations. The company Brain's capabilities through `brainCapabilityRoute`; Marley: the
 * brand's Spanner typed-graph. Every write is a graph node or edge at once; nothing waits for a person.
 */
export interface BrainMemoryRoute {
  /** Stable per store (cache key): `zyg`, `brand:<id>`. */
  id: string;
  create(input: {
    content: string;
    category: MemoryCategory;
    scope: string;
    alwaysOn: boolean;
    links: BrainMemoryLink[];
    /** The memory this one corrects: the Brain removes it or marks it superseded. */
    supersedes?: string;
    sessionId?: string;
    author?: string;
    /** An import of an existing memory: the same id written again replaces that node (idempotent), and createdAt keeps its date. */
    id?: string;
    createdAt?: string;
    /** `me`: readable by the writer alone (a bot's slice rows, v3 §2.1); `team`: the scope's default. */
    audience?: "team" | "me";
    /** A stable key: a create whose keyed row exists answers that row unchanged (the Brain's id is hash(author, key)). */
    key?: string;
    /** The memory card (v3 §1.4 step A): sent only when the Brain extension's schema lists it. */
    statedBy?: MemoryStatedBy;
    statedSessionId?: string;
    /** `bot:<workspace>/<id>` (v3 §1.4 step B): sent only when the extension and the Brain both offer it. */
    actingAs?: string;
    /** A bot slice route only, set by the host (never reachable from model input): a re-homed copy of a pre-v3 row, exempt from the link rule. */
    rehomed?: true;
  }): Promise<BrainMemory>;
  /**
   * `links` replaces the memory's whole link set. `scopes`: the session's scopes. The Brain's `scopes` is not a filter
   * (every memory the caller may read is in reach), so a fence reads the record first (`get`) and checks its own scope.
   */
  update(input: {
    id: string;
    scopes: string[];
    content?: string;
    category?: MemoryCategory;
    alwaysOn?: boolean;
    links?: BrainMemoryLink[];
    statedBy?: MemoryStatedBy;
    statedSessionId?: string;
    actingAs?: string;
  }): Promise<BrainMemory>;
  /** Adds edges. */
  link(input: { id: string; scopes: string[]; links: BrainMemoryLink[]; actingAs?: string }): Promise<BrainMemory>;
  /** False when no memory of the session's scopes has that id. Never purges: a retired row can be restored. */
  delete(input: { id: string; scopes: string[]; reason?: string; actingAs?: string }): Promise<boolean>;
  /** One record by id, with its stored scope (and access when the Brain returns it); undefined when there is none. */
  get?(input: { id: string }): Promise<BrainMemory | undefined>;
  /** Restores a retired row. */
  restore?(input: { id: string }): Promise<BrainMemory>;
  /** One page of a listing with the Brain's cursor kept (`list` drops it). */
  listPage?(input: { scope?: string; scopePrefix?: string; alwaysOn?: boolean; since?: string; category?: MemoryCategory; limit: number; offset?: number }): Promise<BrainMemoryPage>;
  /** The Brain's existing hybrid search restricted to memory nodes of these scopes (its ranking, unchanged). */
  search(input: { query: string; scopes: string[]; limit: number; category?: MemoryCategory }): Promise<BrainMemory[]>;
  /** Memories of one scope, newest first: the prompt block (`alwaysOn`) and a day's review (`since`). */
  list(input: { scope: string; alwaysOn?: boolean; since?: string; limit: number }): Promise<BrainMemory[]>;
  /**
   * Input fields the route's create accepts beyond the base set (`statedBy`, `actingAs`, ...), read from the Brain
   * extension's schema; a route that sends only the base set leaves it out. Decides by structure what a write may carry.
   */
  createFields?(): Promise<ReadonlySet<string>>;
  /**
   * The Brain's `memory_start` answer for the signed-in person (their page, what they saved since it was compiled, the
   * workspace's rules); the Brain derives the person from the sign-in, so the input names only the workspace. Only a
   * route of the person's own home offers it.
   */
  start?(input: { workspace: string }): Promise<unknown>;
}

/** What a session's memory uses: one Brain store and the scopes it reads, broadest first. */
export interface MemoryStore {
  route: BrainMemoryRoute;
  scopes: readonly MemoryScope[];
  /** Required when a session has several stores (one per home); a single store may leave it out. */
  home?: MemoryHome;
  /**
   * The scope id a non-preference `remember` without `appliesTo` writes to; one that names no scope fails the write.
   * Default: the broadest scope (`scopes[0]`).
   */
  writeScope?: string;
  /**
   * Entries that open the session's memory block, before its relevant memories (v3 §2.5: a bot's playbook page). Only
   * a store that has a page implements it; a failure renders nothing and never fails the turn.
   */
  opening?: () => Promise<{ id: string; text: string }[]>;
  /**
   * How long the session's turn waits for `opening` before it goes on without it. Default 6 s. A failed opening is asked
   * again only on the session's next turn, so a store whose sessions often have one turn (a bot's scheduled run) sets more.
   */
  openingTimeoutMs?: number;
  /** False: the store's rows never enter the prompt's memory block (a bot's consolidator sees only the rows it listed, r4 m9). */
  inPrompt?: false;
}

export interface MemoryOptions {
  /**
   * The Brain store(s) and scopes of a session: one store, or one per home (`personal` and `workspace`). Default: the
   * kit's company Brain when the host carries the kit's `memory` part, as a `workspace` home and, when the person is
   * known (`personEmail`), a `personal` home; otherwise the session has no memory and the tools say so.
   */
  store?: (session: SessionRecord | undefined) => MemoryStore | readonly MemoryStore[] | undefined;
  /**
   * The person this host works for (lower-case work email). With the kit's company Brain it gives every session a
   * `personal` home (scope `person:email=<email>`). Default: the kit's `brain.callerEmail`. Never taken from model input.
   */
  personEmail?: string;
  /**
   * The address the Brain answers as right now (the live sign-in), for a host whose person can change under it. When set,
   * every read of the `personal` home is bound to it: the address must be this host's person before the read and after it,
   * and when it is not (signed out, another person, unreadable) the read keeps nothing, the held personal memories and
   * start answers are dropped, and the workspace home is read as before. Unset: the personal home is bound by what it
   * answers alone (an answer carrying another person's memories is discarded whole). Never taken from model input.
   * With the kit's default company-Brain stores and no `signedIn` of the host's, the host supplies one itself: the principal's `callerEmail`
   * in delegated / service-key mode (it cannot change under the host), and none in desktop mode, where the signed-in person can change and a
   * configured address is no proof of who is signed in: the default personal home is then omitted.
   */
  signedIn?: () => Promise<string | undefined>;
  /**
   * How a session's memory block is filled (R153). `relevant`: on the session's first turn each home's Brain search runs
   * with the task, a judgement keeps the memories that shape it, and only those are rendered, with their ids. `newest`:
   * every always-on memory, then the newest others. Default: `relevant` for the kit's company Brain, `newest` for a
   * host's own `store` (Marley's brand graph).
   */
  promptMemories?: "relevant" | "newest";
  /** Relevant memories rendered at most. Default 8. */
  relevantLimit?: number;
  /** Search hits per home the judgement looks at. Default 12. */
  relevantCandidates?: number;
  /**
   * Which of the candidate memories shape this task (the ids kept). Default: the host's decide service
   * (`decideRelevance`). Without one, or when it fails, the top `RELEVANT_FALLBACK` hits by search rank are kept.
   */
  relevance?: RelevanceJudge;
  /**
   * What to search the Brain for, from a turn's message: no queries when the message gives no task yet (a warm-up such
   * as "reply ready"), so the choice waits for the turn that does. Default: the host's decide service (`decideQueries`).
   * Without one, or when it fails, the message's head is the query.
   */
  queries?: MemoryQueryPlanner;
  /** `newest` mode: memories that are not always-on rendered into the prompt, newest first. Default 20. */
  promptLimit?: number;
  /** `newest` mode: always-on memories rendered at most. Default 50. */
  alwaysOnLimit?: number;
  /**
   * How often, at most, a scope this host already holds is re-read in the background to pick up other hosts' writes.
   * Default 60 s. A turn never waits for it: only the first read of a scope this host has not seen is awaited.
   */
  refreshMs?: number;
  /**
   * Fill a session's memory block from the Brain's `memory_start` answer (the person's page and recent preferences, and the
   * workspace's rules) instead of their always-on memories and a task search. Fetched once per session, before its first
   * turn. Default off, and it stays off until the Brain tool and the extension's `memory.start` capability are deployed.
   * When the answer is unavailable the block holds the person's own home only, never the workspace's memories.
   */
  memoryStart?: boolean;
}

/** Decides which candidate memories shape a task; returns the ids to keep. */
export type RelevanceJudge = (input: { task: string; memories: readonly BrainMemory[] }) => Promise<ReadonlySet<string>>;

/**
 * Search queries for a turn's message, empty when the message gives no task yet, and a one-sentence `task` naming its
 * subject (what the relevance judgement reads in place of a long message).
 */
export type MemoryQueryPlanner = (input: { message: string }) => Promise<{ queries: readonly string[]; task?: string }>;

/** Hits kept by search rank alone when no judgement is available. */
export const RELEVANT_FALLBACK = 3;
/** The Brain's memory.search takes at most 500 characters. */
const SEARCH_QUERY_MAX = 500;
const JUDGED_TASK_MAX = 6000;
const PLANNED_QUERIES_MAX = 3;

/** A long message's head and tail (a task's subject often sits in a brief after long instructions). */
export function taskExcerpt(text: string, max: number): string {
  if (text.length <= max) return text;
  const half = Math.floor((max - 5) / 2);
  return `${text.slice(0, half)}\n...\n${text.slice(text.length - half)}`;
}

type DecideCall = (
  request: { question: string; context?: unknown; schema?: Readonly<Record<string, unknown>> },
  options?: { timeoutMs?: number },
) => Promise<{ choice: unknown }>;

/**
 * Query planning on the host's decide service: it reads the whole message (a page brief names its brand only in
 * the input data, ~44k characters in) and answers whether it gives a task, the task in one sentence, and 0 to 3 queries.
 * `gives_task` comes first: asked for queries alone, the model returned none for a task it called one.
 */
export function decideQueries(decide: DecideCall, options: { timeoutMs?: number; maxChars?: number } = {}): MemoryQueryPlanner {
  return async ({ message }) => {
    const result = await decide(
      {
        question:
          "context.message was just sent to an agent; read all of it, including any input data or brief inside it. Decide gives_task: true when the message asks the agent to do or produce work (plan, build, edit, review, answer); " +
          "false only when it asks for nothing but an acknowledgement such as replying 'ready'. When gives_task is true: task is one sentence naming what the work is and who or what it is for (the specific brand, product, page, codebase or people named in the message); " +
          "queries are 1 to 3 short search queries (each under 200 characters) for the long-term memory of the person and team the agent works for, each naming that specific subject, so remembered rules, preferences and decisions about it are found. " +
          "When gives_task is false, task is empty and queries is empty.",
        context: { message: taskExcerpt(message, options.maxChars ?? 200_000) },
        schema: {
          type: "object",
          properties: { gives_task: { type: "boolean" }, task: { type: "string" }, queries: { type: "array", items: { type: "string" } } },
          required: ["gives_task", "task", "queries"],
          additionalProperties: false,
        },
      },
      { timeoutMs: options.timeoutMs ?? 30_000 },
    );
    const answer = result.choice as { gives_task?: unknown; task?: unknown; queries?: unknown } | undefined;
    if (typeof answer?.gives_task !== "boolean" || !Array.isArray(answer.queries)) throw new Error("the query planner answered no task decision");
    if (!answer.gives_task) return { queries: [] };
    const queries = answer.queries
      .filter((query): query is string => typeof query === "string" && query.trim().length > 0)
      .map((query) => query.trim().slice(0, SEARCH_QUERY_MAX))
      .slice(0, PLANNED_QUERIES_MAX);
    const task = typeof answer.task === "string" && answer.task.trim() ? answer.task.trim() : undefined;
    return { queries: queries.length || !task ? queries : [task.slice(0, SEARCH_QUERY_MAX)], ...(task ? { task } : {}) };
  };
}

type JudgeCall = (request: JevAskRequest, options?: { timeoutMs?: number }) => Promise<JudgeResult>;

/**
 * A relevance judgement on the host's decide service: one yes/no question per candidate memory over one state (the task
 * and the memories' text), kept when the probability that it shapes the task reaches `threshold`.
 */
export function decideRelevance(judge: JudgeCall, options: { threshold?: number; timeoutMs?: number } = {}): RelevanceJudge {
  const threshold = options.threshold ?? 0.5;
  return async ({ task, memories }) => {
    if (memories.length === 0) return new Set();
    const key = (index: number) => `m${index}`;
    const result = await judge(
      {
        state: { task, memories: Object.fromEntries(memories.map((record, index) => [key(index), record.content])) },
        questions: Object.fromEntries(
          memories.map((_, index) => [
            key(index),
            {
              type: "noul" as const,
              instructions:
                `Should remembered memory ${key(index)} (in state.memories) change how the task in state.task is done? ` +
                "True when it is about the task's own subject (the same brand, product, page, codebase or kind of work) or states how the person wants this kind of work done. " +
                "False when it is about a different brand, product, codebase or topic, or would not change the result.",
            },
          ]),
        ),
      },
      { timeoutMs: options.timeoutMs ?? 20_000 },
    );
    const kept = new Set<string>();
    memories.forEach((record, index) => {
      const answer = result.answers[key(index)];
      if (answer && "noul" in answer && answer.noul >= threshold) kept.add(record.id);
    });
    return kept;
  };
}

const SCOPE_ID = /^[a-z0-9][a-z0-9_-]{0,39}$/;
// `@` stays so a person scope is `person:email=<email>`, the form the Brain checks the writer against.
const KEY_PART = /[^A-Za-z0-9._@-]+/g;

/** `<id>:<k>=<v>/...`: the scope as the Brain stores it, an opaque equality key. */
export function scopeString(scope: MemoryScope): string {
  const parts =
    scope.name ??
    Object.entries(scope.key)
      .sort(([left], [right]) => left.localeCompare(right))
      .map(([key, value]) => `${key.replace(KEY_PART, "-")}=${String(value).replace(KEY_PART, "-")}`)
      .join("/");
  return scope.under ? `${scopeString(scope.under)}/${parts}` : `${scope.id}:${parts}`;
}

/** Runs one Brain capability (the host's runtime, as the host). */
export type BrainCall = (capability: string, input: Record<string, unknown>) => Promise<unknown>;

/** A capability's descriptor as the runtime lists it: its `inputSchema.properties` decide `createFields`. */
export type BrainDescribe = (capability: string) => Promise<{ inputSchema?: { properties?: Record<string, unknown> } } | undefined>;

/**
 * The company Brain's memory capabilities as a route: `memory.create`, `memory.update`, `memory.link`,
 * `memory.delete`, `memory.list` and `memory.search`, each taking and returning the route's shapes. With `home`, every
 * call carries it, so the Brain extension uses that home's Brain only (the host merges the homes itself).
 */
export function brainCapabilityRoute(id: string, rawCall: BrainCall, options: { home?: MemoryHome; describe?: BrainDescribe; now?: () => number } = {}): BrainMemoryRoute {
  const call: BrainCall = options.home ? (capability, input) => rawCall(capability, capability.startsWith("memory.") ? { ...input, home: options.home } : input) : rawCall;
  let fields: { at: number; names: ReadonlySet<string> } | undefined;
  const one = (value: unknown): BrainMemory => {
    const record = (value as { memory?: unknown })?.memory ?? value;
    return record as BrainMemory;
  };
  const many = (value: unknown): BrainMemory[] => {
    const list = (value as { memories?: unknown })?.memories ?? value;
    return Array.isArray(list) ? (list as BrainMemory[]) : [];
  };
  return {
    id,
    create: async (input) => one(await call("memory.create", input)),
    update: async (input) => one(await call("memory.update", input)),
    link: async (input) => one(await call("memory.link", input)),
    delete: async (input) => {
      const answer = (await call("memory.delete", input)) as { deleted?: boolean; success?: boolean } | boolean;
      return typeof answer === "boolean" ? answer : answer?.deleted ?? answer?.success ?? false;
    },
    search: async (input) => {
      try {
        return many(await call("memory.search", input));
      } catch (error) {
        if (!missing(error)) throw error;
        // A Brain extension without memory.search yet: its memory nodes through knowledge.search (read-only).
        const found = (await call("knowledge.search", { query: input.query, kinds: ["memory"], limit: input.limit })) as { hits?: { node?: Record<string, any>; snippet?: string }[] };
        return (found.hits ?? []).flatMap((hit) => {
          const node = hit.node;
          const content = String(node?.snippet ?? hit.snippet ?? node?.name ?? "").trim();
          if (!node?.id || !content) return [];
          return [{ id: String(node.id), content, category: "fact" as MemoryCategory, scope: input.scopes[0] ?? "", alwaysOn: false, createdAt: String(node.props?.createdAt ?? node.updatedAt ?? ""), links: [] }];
        });
      }
    },
    list: async (input) => {
      try {
        return many(await call("memory.list", input));
      } catch (error) {
        if (missing(error)) return [];
        throw error;
      }
    },
    start: async (input) => call("memory.start", input),
    get: async (input) => {
      let answer: unknown;
      try {
        answer = await call("memory.get", input);
      } catch (error) {
        if (missing(error)) return undefined;
        throw error;
      }
      const record = (answer as { memory?: unknown } | null | undefined)?.memory ?? answer;
      if (!record || typeof record !== "object") return undefined;
      // Fail closed: an answer without a stored scope (a ledger entry) cannot be fenced.
      if (typeof (record as { scope?: unknown }).scope !== "string" || (record as { scope: string }).scope === "") {
        throw Object.assign(new Error("The Brain answered a memory without its scope."), { code: "invalid-request" });
      }
      return record as BrainMemory;
    },
    restore: async (input) => one(await call("memory.restore", input)),
    listPage: async (input) => {
      const answer = await call("memory.list", input).catch((error: unknown) => {
        if (missing(error)) return { memories: [] };
        throw error;
      });
      const next = (answer as { nextOffset?: unknown } | null | undefined)?.nextOffset;
      return { memories: many(answer), ...(typeof next === "number" ? { nextOffset: next } : {}) };
    },
    createFields: async () => {
      const now = (options.now ?? Date.now)();
      if (fields && now - fields.at < CREATE_FIELDS_TTL_MS) return fields.names;
      const descriptor = await options.describe?.("memory.create");
      const names = new Set(Object.keys(descriptor?.inputSchema?.properties ?? {}));
      fields = { at: now, names };
      return names;
    },
  };
}

/** How long a read of the extension's `memory.create` schema is kept. */
const CREATE_FIELDS_TTL_MS = 60 * 60 * 1000;

/** Pages a complete listing may take at most; reached first, the listing is reported incomplete. */
export const LIST_ALL_MAX_PAGES = 20;

/**
 * Every row of a listing: follows the Brain's cursor to its end, up to `maxPages`. The cursor counts stored rows and
 * thins a page to the live, readable ones, so a short page is not the end (v3 r4 N3). `complete` is false when the cap
 * was reached first or the route has no cursor and answered a full page.
 */
export async function listAll(
  route: BrainMemoryRoute,
  input: { scope?: string; scopePrefix?: string; alwaysOn?: boolean; since?: string; category?: MemoryCategory; limit?: number },
  options: { maxPages?: number } = {},
): Promise<{ memories: BrainMemory[]; complete: boolean }> {
  const limit = input.limit ?? 200;
  const { limit: _limit, ...rest } = input;
  if (!route.listPage) {
    if (!rest.scope) throw new Error("This route lists one scope at a time and has no cursor.");
    const memories = await route.list({ ...rest, scope: rest.scope, limit });
    return { memories, complete: memories.length < limit };
  }
  const memories: BrainMemory[] = [];
  let offset: number | undefined;
  for (let page = 0; page < (options.maxPages ?? LIST_ALL_MAX_PAGES); page++) {
    const answer = await route.listPage({ ...rest, limit, ...(offset !== undefined ? { offset } : {}) });
    memories.push(...answer.memories);
    if (answer.nextOffset === undefined) return { memories, complete: true };
    offset = answer.nextOffset;
  }
  return { memories, complete: false };
}

/**
 * The kit's default stores on the company Brain extension (R8): a `workspace` home (scope `workspace:<name>`,
 * the extension routes it to the workspace's own Brain) and, when the person is known, a `personal` home (scope
 * `person:email=<email>`, the extension's pinned `memoryRoute`). Every call carries its home.
 */
export function companyBrainStores(call: BrainCall, input: { workspace: string; personEmail?: string }): MemoryStore[] {
  const email = input.personEmail?.trim().toLowerCase();
  return [
    ...(email ? [{ home: "personal" as const, route: brainCapabilityRoute("brain:personal", call, { home: "personal" }), scopes: [{ id: "person", key: { email } }] }] : []),
    { home: "workspace" as const, route: brainCapabilityRoute("brain:workspace", call, { home: "workspace" }), scopes: [{ id: "workspace", key: {}, name: input.workspace }] },
  ];
}

/**
 * The code of a failed Brain call. `host.invoke` throws an error with no `code` and the runtime's response (`status`,
 * `error.code`); a test double or an in-process route sets `code`. One reader for all of them.
 */
export function errorCodeOf(error: unknown): string {
  const failure = error as { code?: unknown; response?: { status?: unknown; error?: { code?: unknown } } } | null | undefined;
  const code = failure?.code ?? failure?.response?.error?.code ?? failure?.response?.status;
  return typeof code === "string" ? code : "";
}

/** Codes of a failed Brain call that mean no such record: the extension's `cloud_brain_not_found`, and the older spellings. */
export const NOT_FOUND_CODES: ReadonlySet<string> = new Set(["cloud_brain_not_found", "not_found", "not-found", "node_not_found"]);

/** The Brain extension does not have that capability (yet), or has no such record. */
const missing = (error: unknown): boolean => {
  const code = errorCodeOf(error);
  return NOT_FOUND_CODES.has(code) || /capability_not_found|not registered|unknown capability/i.test(String((error as Error)?.message ?? ""));
};

const unavailable = () => Object.assign(new Error("This session has no memory store: the host connects no Brain."), { code: "unavailable" });

interface Held {
  alwaysOn: BrainMemory[];
  recent: BrainMemory[];
}

/** Personal first: its always-on memories open the prompt block and it is tried first for an id. */
/** The company Brain's company-wide memories: every session's, whatever its homes. */
const ORG_SCOPE = "org";
/** The home a scope string belongs to by its id (`person:…` personal, `workspace:…` workspace); others have none. */
const scopeHome = (scope: string | undefined): MemoryHome | undefined =>
  scope?.startsWith("person:") ? "personal" : scope?.startsWith("workspace:") ? "workspace" : undefined;
const homeRank = (home: MemoryHome | undefined) => (home === "personal" ? 0 : home === "workspace" ? 1 : 2);

/** What a start answer may put in a prompt: the Brain's own block budgets, bounded item counts, plain one-line text. */
const START_BUDGETS = { page: 6 * 1024, since: 2 * 1024, rules: 4 * 1024 } as const;
const START_ID = /^[A-Za-z0-9_.:-]{1,80}$/;
const START_MAX_ITEMS = 80;
const START_BLOCKS = ["page", "since", "workspace"] as const;
const START_ORIGIN: Record<string, string> = { project: " [this project]", person: " [all projects]" };
const START_BLOCK_NAME = { page: "the rules page", since: "rules saved since the page", workspace: "the workspace's team rules" } as const;
const START_TIMEOUT_MS = 6_000;
const START_RETRY_MS = 60_000;
/** The viewer a selection carries when the viewer could not be confirmed when it was made (never a real address). */
const UNCONFIRMED = "\u0000unconfirmed";

/** One `memory_start` answer as prompt entries, read defensively; undefined when it is not an answer. */
export function startPromptEntries(output: unknown, now = Date.now()): PromptMemoryEntry[] | undefined {
  const answer = output as Record<string, any> | null | undefined;
  if (!answer || typeof answer !== "object" || Array.isArray(answer) || typeof answer.workspace !== "string") return undefined;
  const list = (value: unknown): Record<string, any>[] =>
    (Array.isArray(value) ? value : []).slice(0, START_MAX_ITEMS).filter((item) => item && typeof item === "object" && START_ID.test(String(item.id)) && typeof item.text === "string");
  const stamp = (value: unknown): string => (typeof value === "string" && Number.isFinite(Date.parse(value)) ? new Date(value).toISOString() : new Date(now).toISOString());
  const fit = (items: Record<string, any>[], budget: number, make: (item: Record<string, any>, text: string) => PromptMemoryEntry): PromptMemoryEntry[] => {
    const out: PromptMemoryEntry[] = [];
    let used = 0;
    for (const item of items) {
      const text = String(item.text).replace(/[\u0000-\u001f\u007f\u2028\u2029]+/g, " ").replace(/\s+/g, " ").trim().slice(0, 400);
      if (!text) continue;
      const size = Buffer.byteLength(text, "utf8") + 1;
      if (used + size > budget) break;
      used += size;
      out.push(make(item, text));
    }
    return out;
  };
  const compiled = stamp(answer.page?.compiledAt);
  // Incomplete only on the server's own word (`current: false`); the blocks it names come from a closed list, never from its text.
  const named = (value: unknown): string[] => (Array.isArray(value) ? START_BLOCKS.filter((block) => value.includes(block)).map((block) => START_BLOCK_NAME[block]) : []);
  // A list the server shortened to its budget (`truncated.<block>` = entries left out): named from the closed block list with an integer count, never from server text.
  const shortened = START_BLOCKS.flatMap((block) => {
    const left = answer.truncated && typeof answer.truncated === "object" ? answer.truncated[block] : undefined;
    return typeof left === "number" && Number.isSafeInteger(left) && left > 0 ? [`${START_BLOCK_NAME[block]} (${Math.min(left, 99999)} left out)`] : [];
  });
  const incomplete = answer.current === false;
  const notice: PromptMemoryEntry[] =
    incomplete || shortened.length
      ? [{
          fact: [
            incomplete
              ? "The Brain could not give the full session-start list this time, so rules may be missing from the memories below; do not treat them as everything the user or the team has stated."
              : "The session-start list was shortened to fit its budget, so rules may be missing from the memories below; do not treat them as everything the user or the team has stated.",
            ...(incomplete && named(answer.degraded).length ? [`Not read in full: ${named(answer.degraded).join(", ")}.`] : []),
            ...(incomplete && named(answer.capped).length ? [`Longer than could be read: ${named(answer.capped).join(", ")}.`] : []),
            ...(shortened.length ? [`Shortened to fit the budget: ${shortened.join(", ")}.`] : []),
          ].join(" "),
          category: "context",
          createdAt: stamp(now),
          source: "brain",
        }]
      : [];
  return [
    ...notice,
    ...fit(list(answer.page?.rules), START_BUDGETS.page, (item, text) => ({ fact: `${text}${START_ORIGIN[String(item.source)] ?? ""} (memory ${item.id})`, category: "preference", createdAt: compiled, source: "brain" })),
    ...fit(list(answer.since), START_BUDGETS.since, (item, text) => ({ fact: `${text} (memory ${item.id})`, category: "preference", createdAt: stamp(item.createdAt), source: "brain" })),
    ...fit(list(answer.rules), START_BUDGETS.rules, (item, text) => ({ fact: `${text} (memory ${item.id})`, category: "decision", createdAt: stamp(now), source: "brain" })),
  ];
}

const invalid = (message: string) => Object.assign(new Error(message), { code: "invalid-request" });

/**
 * The host's memory: tools, the prompt block and its cache. `warm(session)` runs before each turn (the port awaits it)
 * but reads the Brain only for a scope this host has never seen; every other scope is served from the cache, which this
 * host's own writes keep current, and is re-read in the background at most every `refreshMs` for other hosts' writes.
 * A session may have one store, or one per home (`personal`, `workspace`): writes go to one home, reads merge both.
 */
/** What `warm` hands to the turn that asked for it: the memory block its prompt renders. Carried by the caller, never stored on the host. */
export interface PreparedMemory {
  readonly memories: SessionPromptContext["memories"] | undefined;
}

export class HostMemory {
  private readonly cache = new Map<string, Held>();
  private readonly readAt = new Map<string, number>();
  private readonly refreshing = new Map<string, Promise<void>>();
  /** Bumped by `invalidate` for a key: a read that started under an older count saw the scope before the change. */
  private readonly epoch = new Map<string, number>();
  /** Keys with a read in flight (a first read as well as a background one), so `invalidate` reaches them before they are cached. */
  private readonly reading = new Map<string, number>();
  /** Ids this host deleted: a background list that started before the delete must not bring them back. */
  private readonly forgotten = new Set<string>();
  /** `relevant` mode: the memories chosen for each session on its first turn. */
  private readonly relevant = new Map<string, BrainMemory[]>();
  /** The viewer each selection was made for: the confirmed person (or none for a home with no person), or `UNCONFIRMED` when the viewer could not be confirmed. A selection is used only under the viewer it was made for, even when it holds team rows alone. */
  private readonly relevantViewer = new Map<string, string | undefined>();
  private judge: RelevanceJudge | undefined;
  private planner: MemoryQueryPlanner | undefined;
  /** `memoryStart`: each session's start entries, fetched once before its first turn; a failed fetch is retried after a minute. */
  private readonly starts = new Map<string, PromptMemoryEntry[]>();
  /** `MemoryStore.opening`: each session's opening entries, read once before its first turn; a failed read renders nothing and is retried next turn. */
  private readonly openings = new Map<string, PromptMemoryEntry[]>();
  private readonly startFailedAt = new Map<string, number>();

  constructor(
    private readonly options: MemoryOptions & { fallback?: (session: SessionRecord | undefined) => MemoryStore | readonly MemoryStore[] | undefined },
    private readonly sessions: SessionStore,
  ) {
    this.judge = options.relevance;
    this.planner = options.queries;
  }

  /** The host's default query planning (its decide service), used unless the options name one. */
  useQueryPlanner(planner: MemoryQueryPlanner): void {
    this.planner ??= planner;
  }

  /** The host's default judgement (its decide service), used unless the options name one. */
  useRelevance(judge: RelevanceJudge): void {
    this.judge ??= judge;
  }

  private mode(): "relevant" | "newest" {
    return this.options.promptMemories ?? (this.options.store ? "newest" : "relevant");
  }

  /** The session's stores, personal first; empty when the session has no memory. */
  storesOf(session: SessionRecord | undefined): MemoryStore[] {
    const given = this.options.store?.(session) ?? this.options.fallback?.(session);
    if (!given) return [];
    const stores = Array.isArray(given) ? [...(given as readonly MemoryStore[])] : [given as MemoryStore];
    const homes = new Set<string>();
    for (const store of stores) {
      for (const scope of store.scopes) if (!SCOPE_ID.test(scope.id)) throw new Error(`Invalid memory scope id "${scope.id}".`);
      if (store.scopes.length === 0) throw new Error("A memory store needs at least one scope.");
      if (stores.length > 1) {
        if (!store.home) throw new Error("Each of a session's memory stores needs a home (personal or workspace).");
        if (homes.has(store.home)) throw new Error(`Two memory stores have the home "${store.home}".`);
        homes.add(store.home);
      }
    }
    return stores.sort((a, b) => homeRank(a.home) - homeRank(b.home));
  }

  /** `memoryStart` on and the session has a personal home whose route offers `start`. */
  private startRouteOf(session: SessionRecord | undefined): { route: BrainMemoryRoute; workspace: string } | undefined {
    if (!this.options.memoryStart || !session) return undefined;
    let stores: MemoryStore[];
    try {
      stores = this.storesOf(session);
    } catch {
      return undefined;
    }
    const personal = stores.find((store) => store.home === "personal" && store.route.start);
    const workspace = stores.find((store) => store.home === "workspace")?.scopes.find((scope) => scope.name)?.name;
    return personal && workspace ? { route: personal.route, workspace } : undefined;
  }

  /**
   * The stores a session's prompt block reads. With `memoryStart` on and a personal home, a session without its start
   * answer reads that home only: the workspace's memories (other people's always-on rows among them) never fill the gap.
   */
  private promptStoresOf(session: SessionRecord | undefined): MemoryStore[] {
    const stores = this.storesOf(session).filter((store) => store.inPrompt !== false);
    if (!this.startRouteOf(session) || (session && this.starts.has(session.id))) return stores;
    const own = stores.filter((store) => store.home === "personal");
    return own.length ? own : stores;
  }

  /** The session's first store (personal when it has one). */
  storeOf(session: SessionRecord | undefined): MemoryStore | undefined {
    return this.storesOf(session)[0];
  }

  scopesOf(session: SessionRecord | undefined): { scope: MemoryScope; key: string; store: MemoryStore }[] {
    return this.storesOf(session).flatMap((store) => store.scopes.map((scope) => ({ scope, key: scopeString(scope), store })));
  }

  private cacheKey(store: MemoryStore, scope: string): string {
    return `${store.route.id}|${store.home ?? ""}|${scope}`;
  }

  // A Brain whose search ignores the scopes it is given (the company Brain on a cloud host, R153) returns the caller's
  // own personal memories to a session that has only the workspace home: only the session's own scopes are kept, plus
  // the company's `org` memories, which belong to every session (as in memory-typed-graph.ts).
  private ofSession(stores: readonly MemoryStore[], records: BrainMemory[]): BrainMemory[] {
    const scopes = new Set(stores.flatMap((store) => store.scopes.map(scopeString)));
    return records.filter((record) => record.scope === ORG_SCOPE || scopes.has(record.scope));
  }

  // A record's own scope names its home. The route's tag does not: a Brain whose search ignores `home` (the company
  // Brain on a cloud host, R153) returns a workspace memory through the personal home too, tagged `personal`.
  private tagged(store: MemoryStore, records: BrainMemory[]): BrainMemory[] {
    return store.home ? records.map((record) => ({ ...record, home: scopeHome(record.scope) ?? record.home ?? store.home })) : records;
  }

  /** The address a personal store's scopes name (scope id `person`, key `email`), lower case. */
  private personOf(store: MemoryStore): string | undefined {
    return store.scopes.find((scope) => scope.id === "person")?.key.email?.trim().toLowerCase() || undefined;
  }

  /** The person a session's selection is made for: its personal home's person, none for a session with no personal home. */
  private viewerOf(personal: MemoryStore | undefined): string | undefined {
    return personal ? this.personOf(personal) : undefined;
  }

  /** True while the live sign-in is the store's person (always true for a non-personal store or a host with no `signedIn`). */
  private async confirmed(store: MemoryStore): Promise<boolean> {
    if (store.home !== "personal" || !this.options.signedIn) return true;
    const live = (await this.options.signedIn().catch(() => undefined))?.trim().toLowerCase();
    return live !== undefined && live !== "" && live === this.personOf(store);
  }

  /** Forgets what a personal store (and the start answers, which are the person's own) holds: the identity behind it is no longer confirmed. */
  private dropPersonal(store: MemoryStore): void {
    for (const key of [...this.cache.keys()]) if (key.startsWith(`${store.route.id}|personal|`)) { this.cache.delete(key); this.readAt.delete(key); }
    // The personal rows of every selection go; the workspace home's picks are not the person's and stay usable, but no selection is tied to a confirmed viewer any more:
    // the next turn with a confirmed viewer chooses again, whether or not the old selection held personal rows.
    for (const [id, chosen] of this.relevant) {
      this.relevant.set(id, chosen.filter((record) => record.home !== "personal"));
      this.relevantViewer.set(id, UNCONFIRMED);
    }
    this.starts.clear();
    this.startFailedAt.clear();
  }

  /**
   * One read of the personal home, bound to the person throughout: the sign-in is confirmed before it and after it, and an answer
   * that carries a memory of another person's scope is discarded whole. Anything uncertain keeps no personal content and throws.
   */
  private async bound<T>(store: MemoryStore, run: () => Promise<T>, recordsOf: (value: T) => BrainMemory[]): Promise<T> {
    if (store.home !== "personal") return run();
    const uncertain = (why: string) => {
      this.dropPersonal(store);
      return Object.assign(new Error(`personal memories not read: ${why}`), { code: "identity-uncertain" });
    };
    if (this.options.signedIn && !(await this.confirmed(store))) throw uncertain("the signed-in person is not this host's person");
    const value = await run();
    // Another person's memory is one whose `person:` scope is neither this person's scope nor one under it (`person:email=<own>/project=…`: the Brain lists a scope with what is under it).
    const own = store.scopes.map((scope) => scopeString(scope).toLowerCase());
    const foreign = (scope: string) => {
      const lower = scope.toLowerCase();
      return lower.startsWith("person:") && !own.some((mine) => lower === mine || lower.startsWith(`${mine}/`));
    };
    if (recordsOf(value).some((record) => foreign(record.scope))) throw uncertain("the answer carries another person's memories");
    if (this.options.signedIn && !(await this.confirmed(store))) throw uncertain("the sign-in changed during the read");
    return value;
  }

  private async read(store: MemoryStore, scope: string, attempt = 0): Promise<Held> {
    const key = this.cacheKey(store, scope);
    const startedAt = Date.now();
    const epoch = this.epoch.get(key) ?? 0;
    this.reading.set(key, (this.reading.get(key) ?? 0) + 1);
    let listedOn: BrainMemory[];
    let listedRecent: BrainMemory[];
    try {
      [listedOn, listedRecent] = await this.bound(
        store,
        () => Promise.all([
          store.route.list({ scope, alwaysOn: true, limit: this.options.alwaysOnLimit ?? 50 }),
          store.route.list({ scope, alwaysOn: false, limit: this.options.promptLimit ?? 20 }),
        ]),
        ([on, recentList]) => [...on, ...recentList],
      );
    } finally {
      const left = (this.reading.get(key) ?? 1) - 1;
      if (left > 0) this.reading.set(key, left);
      else this.reading.delete(key);
    }
    // Invalidated while the lists ran: read again, at most twice; a third stale answer is kept without a read time, so the next turn reads it again.
    const stale = (this.epoch.get(key) ?? 0) !== epoch;
    if (stale && attempt < 2) return this.read(store, scope, attempt + 1);
    // The personal home keeps only the scope it was asked for: another scope through that route is not this person's block.
    const ofScope = (records: BrainMemory[]) => (store.home === "personal" ? records.filter((record) => record.scope === scope) : records);
    const alwaysOn = ofScope(listedOn);
    const recent = ofScope(listedRecent);
    // A write by this host while the lists ran is newer than them: keep it.
    const held = this.cache.get(key);
    const newer = (records: BrainMemory[] | undefined, listed: BrainMemory[]) =>
      (records ?? []).filter((record) => Date.parse(record.updatedAt ?? record.createdAt) >= startedAt && !listed.some((other) => other.id === record.id));
    const kept = (listed: BrainMemory[]) => this.tagged(store, listed.filter((record) => !this.forgotten.has(record.id)));
    const merged: Held = {
      alwaysOn: [...newer(held?.alwaysOn, alwaysOn), ...kept(alwaysOn)],
      recent: [...newer(held?.recent, recent), ...kept(recent)],
    };
    this.cache.set(key, merged);
    if (stale) this.readAt.delete(key);
    else this.readAt.set(key, Date.now());
    return merged;
  }

  private refresh(store: MemoryStore, scope: string, log?: (line: string) => void): void {
    const key = this.cacheKey(store, scope);
    if (this.refreshing.has(key) || Date.now() - (this.readAt.get(key) ?? 0) < (this.options.refreshMs ?? 60_000)) return;
    const job = this.read(store, scope)
      .then(() => undefined)
      .catch((error) => log?.(`memory: background read of ${key} failed: ${error instanceof Error ? error.message : String(error)}`))
      .finally(() => this.refreshing.delete(key));
    this.refreshing.set(key, job);
  }

  /**
   * Before a turn: awaits the Brain only for a scope this host has never read; a held scope is served from the cache
   * and refreshed in the background. A failed first read leaves the scope empty for this turn and is retried next turn.
   */
  async warm(session: SessionRecord | undefined, log?: (line: string) => void, task?: string): Promise<PreparedMemory> {
    await this.warmReads(session, log, task);
    // The reads above can wait on the Brain, a planner and a judge: the sign-in is confirmed once more as the last step, and the block that goes to
    // the prompt is built right after it, in the same synchronous step, and handed to the caller that is preparing its own turn. It is not stored
    // anywhere another renderer could reach.
    const personal = session ? this.storesOf(session).find((store) => store.home === "personal") : undefined;
    if (!session || !personal || !this.options.signedIn) return { memories: this.render(session, true) };
    if (await this.confirmed(personal)) return { memories: this.render(session, true) };
    this.dropPersonal(personal);
    log?.("memory: the sign-in changed before the prompt was handed over; no personal memories are shown");
    return { memories: this.render(session, false) };
  }

  private async warmReads(session: SessionRecord | undefined, log?: (line: string) => void, task?: string): Promise<void> {
    let scopes: ReturnType<HostMemory["scopesOf"]>;
    try {
      scopes = this.scopesOf(session);
    } catch (error) {
      log?.(`memory: ${error instanceof Error ? error.message : String(error)}`);
      return;
    }
    await this.fetchOpening(session, log);
    // A personal home whose sign-in is no longer this host's person holds nothing and is not asked (neither for its start answer nor its rows).
    const personal = session ? this.storesOf(session).find((store) => store.home === "personal") : undefined;
    let viewerConfirmed = true;
    if (personal && this.options.signedIn && !(await this.confirmed(personal))) {
      viewerConfirmed = false;
      this.dropPersonal(personal);
      log?.("memory: the signed-in person is not this host's person; no personal memories are read or shown");
    } else {
      await this.fetchStart(session, log);
    }
    if (session && this.starts.has(session.id)) return;
    if (this.mode() === "relevant") {
      // A selection serves only the viewer it was made for: another confirmed viewer (or one after an unconfirmed spell) starts from nothing, so
      // nothing chosen for the previous viewer is rendered even when no new choice can be made this turn.
      const viewer = viewerConfirmed ? this.viewerOf(personal) : UNCONFIRMED;
      if (session && viewerConfirmed && this.relevant.has(session.id) && this.relevantViewer.get(session.id) !== viewer) this.relevant.delete(session.id);
      // A session whose stores never enter the prompt (a bot's consolidator) has nothing to choose, so no planner call is made.
      if (session && scopes.length > 0 && this.promptStoresOf(session).length > 0) await this.chooseRelevant(session, task, log, viewer);
      return;
    }
    // Homes are read side by side: a slow Brain of one home does not hold up the other.
    await Promise.all(
      this.promptStoresOf(session).map(async (store) => {
        for (const { key: scope } of scopes.filter((entry) => entry.store === store)) {
          if (this.readAt.has(this.cacheKey(store, scope))) {
            this.refresh(store, scope, log);
            continue;
          }
          try {
            await this.read(store, scope);
          } catch (error) {
            log?.(`memory: could not read ${store.route.id}${store.home ? ` (${store.home})` : ""} ${scope}: ${error instanceof Error ? error.message : String(error)}`);
          }
        }
      }),
    );
  }

  /** `MemoryStore.opening`: the entries that open the block, asked once per session and held. A store that fails or has none adds nothing; the turn goes on. */
  private async fetchOpening(session: SessionRecord | undefined, log?: (line: string) => void): Promise<void> {
    if (!session || this.openings.has(session.id)) return;
    const entries: PromptMemoryEntry[] = [];
    let failed = false;
    for (const store of this.storesOf(session)) {
      if (!store.opening) continue;
      try {
        let timer: ReturnType<typeof setTimeout> | undefined;
        const held = await Promise.race([
          store.opening(),
          new Promise<never>((_, reject) => {
            timer = setTimeout(() => reject(new Error("the opening read timed out")), store.openingTimeoutMs ?? START_TIMEOUT_MS);
          }),
        ]).finally(() => clearTimeout(timer));
        for (const item of held) entries.push({ fact: `${item.text} (memory ${item.id})`, category: "fact", createdAt: new Date().toISOString(), source: "brain" });
      } catch (error) {
        failed = true;
        log?.(`memory: no opening entries for session ${session.id}: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
    if (!failed) this.openings.set(session.id, entries);
  }

  /** `memoryStart`: the session's start answer, asked once and held; unavailable or unusable leaves the session on its own home. */
  private async fetchStart(session: SessionRecord | undefined, log?: (line: string) => void): Promise<void> {
    const target = this.startRouteOf(session);
    if (!target || !session || this.starts.has(session.id)) return;
    if (Date.now() - (this.startFailedAt.get(session.id) ?? 0) < START_RETRY_MS) return;
    try {
      let timer: ReturnType<typeof setTimeout> | undefined;
      const answer = await Promise.race([
        target.route.start!({ workspace: target.workspace }),
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new Error("memory_start timed out")), START_TIMEOUT_MS);
        }),
      ]).finally(() => clearTimeout(timer));
      // The whole start answer (the person's page and rules, and the workspace's rules read with that person's rights) is shown only when the answer itself
      // names the person it was read for (`caller`: the Brain's verified credential on this response, not a host probe, a configured address or a returned
      // scope) and that person is this host's person, confirmed now and again after the wait. Anything else holds nothing (no part of it is kept) and is
      // asked again after a minute, not on every turn.
      const own = this.storesOf(session).find((store) => store.home === "personal");
      const named = typeof (answer as { caller?: unknown } | null)?.caller === "string" ? (answer as { caller: string }).caller.trim().toLowerCase() : "";
      if (!own || named === "" || named !== this.personOf(own)) throw new Error("the start answer does not name the signed-in person; it was dropped");
      if (this.options.signedIn && !(await this.confirmed(own))) {
        this.dropPersonal(own);
        throw new Error("the signed-in person changed while the start answer was read; it was dropped");
      }
      const entries = startPromptEntries(answer);
      if (!entries) throw new Error("memory_start answered something that is not a start answer");
      this.starts.set(session.id, entries);
    } catch (error) {
      this.startFailedAt.set(session.id, Date.now());
      log?.(`memory: no start answer for session ${session.id}; the block holds the person's own home only: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  /**
   * `relevant` mode, a session's first turn with a task: each home's Brain search with the task, homes interleaved by
   * rank, then the judgement keeps the memories that shape it. Later turns reuse the choice (`recall` serves mid-task
   * lookups). When every home fails, nothing is held and the next turn tries again.
   */
  private async chooseRelevant(session: SessionRecord, task: string | undefined, log?: (line: string) => void, viewer?: string): Promise<void> {
    if (this.relevant.has(session.id)) return;
    const text = task?.trim();
    if (!text) return;
    const head = text.replace(/\s+/g, " ").slice(0, SEARCH_QUERY_MAX);
    let queries: readonly string[] = [head];
    let summary: string | undefined;
    if (this.planner) {
      try {
        const plan = await this.planner({ message: text });
        queries = plan.queries;
        summary = plan.task;
      } catch (error) {
        log?.(`memory: query planning failed, searching with the message head: ${error instanceof Error ? error.message : String(error)}`);
      }
      if (queries.length === 0) {
        log?.(`memory: no task in this turn yet for session ${session.id}; memories are chosen on a later turn`);
        return;
      }
    }
    const stores = this.promptStoresOf(session);
    const perQuery = this.options.relevantCandidates ?? 12;
    // One store's hits: its queries' lists interleaved by rank.
    const results = await Promise.allSettled(
      stores.map(async (store) => {
        const scopes = store.scopes.map(scopeString);
        const lists = await this.bound(store, () => Promise.all(queries.map((query) => store.route.search({ query, scopes, limit: perQuery }))), (found) => found.flat());
        const merged: BrainMemory[] = [];
        for (let rank = 0; rank < Math.max(0, ...lists.map((list) => list.length)); rank++) {
          for (const list of lists) if (list[rank]) merged.push(list[rank]!);
        }
        return this.tagged(store, this.ofSession(stores, merged));
      }),
    );
    results.forEach((result, index) => {
      if (result.status === "rejected") log?.(`memory: relevance search of ${stores[index]!.home ?? stores[index]!.route.id} failed: ${result.reason instanceof Error ? result.reason.message : String(result.reason)}`);
    });
    if (results.every((result) => result.status === "rejected")) return;
    const lists = results.map((result) => (result.status === "fulfilled" ? result.value.filter((record) => !this.forgotten.has(record.id)) : []));
    const seen = new Set<string>();
    const candidates: BrainMemory[] = [];
    for (let rank = 0; rank < Math.max(0, ...lists.map((list) => list.length)); rank++) {
      for (const list of lists) {
        const record = list[rank];
        if (!record || seen.has(record.id)) continue;
        seen.add(record.id);
        candidates.push(record);
      }
    }
    const limit = this.options.relevantLimit ?? 8;
    let chosen: BrainMemory[];
    let how: string;
    try {
      if (!this.judge) throw new Error("no relevance judgement on this host");
      const kept = candidates.length ? await this.judge({ task: summary ? `${summary}\n\n${taskExcerpt(text, JUDGED_TASK_MAX)}` : taskExcerpt(text, JUDGED_TASK_MAX), memories: candidates }) : new Set<string>();
      chosen = candidates.filter((record) => kept.has(record.id)).slice(0, limit);
      how = "judged";
    } catch (error) {
      chosen = candidates.slice(0, Math.min(limit, RELEVANT_FALLBACK));
      how = `search rank only (${error instanceof Error ? error.message : String(error)})`;
    }
    this.relevant.set(session.id, chosen);
    this.relevantViewer.set(session.id, viewer);
    log?.(`memory: ${chosen.length} of ${candidates.length} memories loaded by relevance (${how}; ${summary ? `task ${JSON.stringify(summary)}; ` : ""}queries ${JSON.stringify(queries)}) for session ${session.id}${chosen.length ? `: ${chosen.map((record) => `${record.id} [${record.home ?? record.scope}]`).join(", ")}` : ""}`);
  }

  /** Waits for background reads in flight (shutdown, scripts). */
  async settle(): Promise<void> {
    await Promise.all([...this.refreshing.values()]);
  }

  /**
   * The memory block of a session's prompt: the always-on memories of each home in turn (personal first, newest first
   * within a home), then the newest others of every home.
   */
  promptContext(session: SessionRecord | undefined): SessionPromptContext["memories"] | undefined {
    // Any render that is not a turn's own prepared handoff (a preview, an inspector, a bridge) cannot confirm the viewer: with a sign-in probe it shows
    // nothing of the person's home and nothing of the start answer (its team rules were read with that person's rights). It changes no stored state.
    const personalStore = session ? this.storesOf(session).find((store) => store.home === "personal") : undefined;
    return this.render(session, !personalStore || !this.options.signedIn);
  }

  private render(session: SessionRecord | undefined, withPersonal: boolean): SessionPromptContext["memories"] | undefined {
    const block = this.renderBlock(session, withPersonal);
    const opening = session ? this.openings.get(session.id) : undefined;
    if (!opening?.length) return block;
    return { ...(block ?? {}), entries: [...opening, ...(block?.entries ?? [])] };
  }

  private renderBlock(session: SessionRecord | undefined, withPersonal: boolean): SessionPromptContext["memories"] | undefined {
    let scopes: ReturnType<HostMemory["scopesOf"]>;
    try {
      scopes = this.scopesOf(session);
    } catch {
      return undefined;
    }
    if (scopes.length === 0) return undefined;
    if (session && this.starts.has(session.id)) {
      if (!withPersonal) return undefined;
      const held = this.starts.get(session.id)!;
      return held.length ? { entries: held } : undefined;
    }
    if (this.mode() === "relevant") {
      const chosen = (session ? this.relevant.get(session.id) ?? [] : []).filter((record) => !this.forgotten.has(record.id) && (withPersonal || record.home !== "personal"));
      if (chosen.length === 0) return undefined;
      return {
        entries: chosen.map((record): PromptMemoryEntry => ({ fact: `${record.content} (memory ${record.id})`, category: record.category, createdAt: record.createdAt, source: "brain" })),
        framing: "chosen",
      };
    }
    const newest = (a: BrainMemory, b: BrainMemory) => b.createdAt.localeCompare(a.createdAt);
    const heldOf = (store: MemoryStore) =>
      scopes.filter((entry) => entry.store === store).map(({ key }) => this.cache.get(this.cacheKey(store, key)) ?? { alwaysOn: [], recent: [] });
    const stores = this.promptStoresOf(session).filter((store) => withPersonal || store.home !== "personal");
    const alwaysOn = stores.flatMap((store) => heldOf(store).flatMap((entry) => entry.alwaysOn).sort(newest)).slice(0, this.options.alwaysOnLimit ?? 50);
    const recent = stores
      .flatMap((store) => heldOf(store).flatMap((entry) => entry.recent))
      .filter((record) => !record.alwaysOn)
      .sort(newest)
      .slice(0, this.options.promptLimit ?? 20);
    if (alwaysOn.length + recent.length === 0) return undefined;
    const entry = (record: BrainMemory): PromptMemoryEntry => ({ fact: record.content, category: record.category, createdAt: record.createdAt, source: record.sessionId ? "session" : "local" });
    return { entries: [...alwaysOn, ...recent].map(entry) };
  }

  private requireStores(session: SessionRecord | undefined): MemoryStore[] {
    const stores = this.storesOf(session);
    if (stores.length === 0) throw unavailable();
    return stores;
  }

  /** Puts a memory this host just wrote or changed into the cache of its scope. */
  private hold(store: MemoryStore, record: BrainMemory): BrainMemory {
    const [tagged] = this.tagged(store, [record]);
    const key = this.cacheKey(store, tagged!.scope);
    const held = this.cache.get(key) ?? { alwaysOn: [], recent: [] };
    const without = (list: BrainMemory[]) => list.filter((existing) => existing.id !== tagged!.id);
    this.cache.set(key, tagged!.alwaysOn ? { alwaysOn: [tagged!, ...without(held.alwaysOn)], recent: without(held.recent) } : { alwaysOn: without(held.alwaysOn), recent: [tagged!, ...without(held.recent)] });
    for (const [sessionId, chosen] of this.relevant) {
      if (chosen.some((record) => record.id === tagged!.id)) this.relevant.set(sessionId, chosen.map((record) => (record.id === tagged!.id ? tagged! : record)));
    }
    return tagged!;
  }

  private drop(route: BrainMemoryRoute, id: string): void {
    this.forgotten.add(id);
    for (const [key, held] of this.cache) {
      if (!key.startsWith(`${route.id}|`)) continue;
      this.cache.set(key, { alwaysOn: held.alwaysOn.filter((record) => record.id !== id), recent: held.recent.filter((record) => record.id !== id) });
    }
  }

  /**
   * A writer that does not go through these tools (the bots kit's consolidator, restore and promotion, over the bot's own
   * routes) changed `scope`, and with `under` the scopes under it too: their cached rows and read times go, so the next turn
   * reads them again before it renders. A read that was already running when this was called reads again instead of storing
   * what it saw before the change.
   */
  invalidate(scope: string, options: { under?: boolean } = {}): void {
    const matches = (key: string) => key.endsWith(`|${scope}`) || (options.under === true && key.includes(`|${scope}/`));
    for (const key of new Set([...this.cache.keys(), ...this.readAt.keys(), ...this.reading.keys()])) {
      if (!matches(key)) continue;
      this.cache.delete(key);
      this.readAt.delete(key);
      this.epoch.set(key, (this.epoch.get(key) ?? 0) + 1);
    }
  }

  /** The stores to try for a memory by id: the one whose cache holds it first, then the rest in home order. */
  private storesFor(session: SessionRecord | undefined, id: string): MemoryStore[] {
    const stores = this.requireStores(session);
    const holds = (store: MemoryStore) =>
      store.scopes.some((scope) => {
        const held = this.cache.get(this.cacheKey(store, scopeString(scope)));
        return !!held && [...held.alwaysOn, ...held.recent].some((record) => record.id === id);
      });
    return [...stores.filter(holds), ...stores.filter((store) => !holds(store))];
  }

  /** Runs a write by id on each candidate store until one has the memory; the first error is thrown when none does. */
  /** A write or delete in a personal home needs the signed-in person to be that home's person, confirmed now: otherwise nothing is sent and the caches of the identity are dropped. */
  private async requireViewer(store: MemoryStore): Promise<void> {
    if (store.home !== "personal" || !this.options.signedIn) return;
    if (await this.confirmed(store)) return;
    this.dropPersonal(store);
    throw Object.assign(new Error("personal memories not changed: the signed-in person is not this host's person"), { code: "identity-uncertain" });
  }

  private async byId<T>(session: SessionRecord | undefined, id: string, run: (store: MemoryStore, scopes: string[]) => Promise<T>): Promise<{ store: MemoryStore; value: T }> {
    let first: unknown;
    for (const store of this.storesFor(session, id)) {
      try {
        await this.requireViewer(store);
        return { store, value: await run(store, store.scopes.map(scopeString)) };
      } catch (error) {
        first ??= error;
      }
    }
    throw first;
  }

  async remember(
    session: SessionRecord | undefined,
    input: { fact: string; category?: string; appliesTo?: string; replaces?: string; links?: BrainMemoryLink[]; alwaysOn?: boolean; home?: string },
  ): Promise<BrainMemory> {
    const stores = this.requireStores(session);
    const fact = input.fact.trim();
    if (!fact) throw invalid("fact is empty.");
    const category: MemoryCategory = (MEMORY_CATEGORIES as readonly string[]).includes(input.category ?? "") ? (input.category as MemoryCategory) : "fact";
    if (input.home !== undefined && !(MEMORY_HOMES as readonly string[]).includes(input.home)) throw invalid(`home must be one of: ${MEMORY_HOMES.join(", ")}.`);
    const homed = stores.length > 1 || stores[0]!.home !== undefined;
    // An explicit home must exist when the session has homes; a single store without a home takes every write.
    let candidates = stores;
    if (input.home && homed) {
      candidates = stores.filter((store) => store.home === input.home);
      if (candidates.length === 0) throw invalid(`This session has no ${input.home} memory home; its homes: ${stores.map((store) => store.home).join(", ")}.`);
    }
    let store: MemoryStore;
    let scope: MemoryScope | undefined;
    if (input.appliesTo) {
      const found = candidates.flatMap((each) => each.scopes.map((entry) => ({ store: each, scope: entry }))).find((entry) => entry.scope.id === input.appliesTo);
      if (!found) throw invalid(`appliesTo must be one of: ${candidates.flatMap((each) => each.scopes.map((entry) => entry.id)).join(", ")}.`);
      ({ store, scope } = found);
    } else {
      // Default home (R8): a preference is the person's; anything else belongs to the workspace. Missing homes fall back.
      const wanted: MemoryHome = category === "preference" ? "personal" : "workspace";
      store = input.home || !homed ? candidates[0]! : (candidates.find((each) => each.home === wanted) ?? candidates[0]!);
      // Within a store: a preference goes to the narrowest scope (the person), anything else to the broadest.
      if (category === "preference") scope = store.scopes.at(-1);
      else if (store.writeScope === undefined) scope = store.scopes[0];
      else {
        // A writeScope that names no scope is a host mistake: refuse rather than write into the broad scope.
        scope = store.scopes.find((entry) => entry.id === store.writeScope);
        if (!scope) throw new Error(`Memory store writeScope "${store.writeScope}" names none of its scopes (${store.scopes.map((entry) => entry.id).join(", ")}).`);
      }
    }
    await this.requireViewer(store);
    const record = await store.route.create({
      content: fact,
      category,
      scope: scopeString(scope!),
      alwaysOn: input.alwaysOn ?? category === "preference",
      links: checkedLinks(input.links),
      ...(input.replaces ? { supersedes: input.replaces } : {}),
      ...(session ? { sessionId: session.id } : {}),
    });
    if (input.replaces) this.drop(store.route, input.replaces);
    return this.hold(store, record);
  }

  /**
   * Finds memories by meaning (each home's Brain search, merged by rank), or the scopes' memories since a time when no
   * query is given. `degraded` names a home whose Brain could not be read; the other home's memories still come back.
   */
  async recallWithStatus(
    session: SessionRecord | undefined,
    input: { query?: string; since?: string; category?: string; limit?: number },
  ): Promise<{ memories: BrainMemory[]; degraded: string[] }> {
    const stores = this.requireStores(session);
    const limit = Math.max(1, Math.min(input.limit ?? 10, 50));
    const category = (MEMORY_CATEGORIES as readonly string[]).includes(input.category ?? "") ? (input.category as MemoryCategory) : undefined;
    const query = input.query?.trim();
    if (!query && !input.since) throw invalid("recall needs a query or since.");
    const results = await Promise.allSettled(
      stores.map(async (store) => {
        const scopes = store.scopes.map(scopeString);
        // Every personal read is authorized first: the sign-in is confirmed before it and after it, and an answer with another person's memory is discarded whole.
        if (query) return this.tagged(store, this.ofSession(stores, await this.bound(store, () => store.route.search({ query, scopes, limit, ...(category ? { category } : {}) }), (found) => found)));
        const lists = await this.bound(store, () => Promise.all(scopes.map((scope) => store.route.list({ scope, since: input.since, limit }))), (found) => found.flat());
        return this.tagged(store, this.ofSession(stores, lists.flat()));
      }),
    );
    const failed = results.flatMap((result, index) => (result.status === "rejected" ? [{ store: stores[index]!, reason: result.reason }] : []));
    if (failed.length === results.length) throw failed[0]!.reason;
    const degraded = failed.map(({ store }) => store.home ?? store.route.id);
    const lists = results.map((result) => (result.status === "fulfilled" ? result.value : []));
    const seen = new Set<string>();
    const unique = (record: BrainMemory) => (seen.has(record.id) ? false : (seen.add(record.id), true));
    if (query) {
      // Each home's own ranking is kept; the homes are interleaved by rank (1st of each, then 2nd of each, ...).
      const merged: BrainMemory[] = [];
      for (let rank = 0; rank < Math.max(0, ...lists.map((list) => list.length)); rank++) for (const list of lists) if (list[rank]) merged.push(list[rank]!);
      return { memories: merged.filter(unique).slice(0, limit), degraded };
    }
    return {
      memories: lists
        .flat()
        .filter((record) => !category || record.category === category)
        .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
        .filter(unique)
        .slice(0, limit),
      degraded,
    };
  }

  async recall(session: SessionRecord | undefined, input: { query?: string; since?: string; category?: string; limit?: number }): Promise<BrainMemory[]> {
    return (await this.recallWithStatus(session, input)).memories;
  }

  async link(session: SessionRecord | undefined, input: { id: string; links: BrainMemoryLink[]; replace?: boolean }): Promise<BrainMemory> {
    const links = checkedLinks(input.links);
    const { store, value } = await this.byId(session, input.id, (each, scopes) =>
      input.replace ? each.route.update({ id: input.id, scopes, links }) : each.route.link({ id: input.id, scopes, links }),
    );
    return this.hold(store, value);
  }

  async update(
    session: SessionRecord | undefined,
    input: { id: string; fact?: string; category?: string; alwaysOn?: boolean },
  ): Promise<BrainMemory> {
    const category = (MEMORY_CATEGORIES as readonly string[]).includes(input.category ?? "") ? (input.category as MemoryCategory) : undefined;
    const { store, value } = await this.byId(session, input.id, (each, scopes) =>
      each.route.update({
        id: input.id,
        scopes,
        ...(input.fact?.trim() ? { content: input.fact.trim() } : {}),
        ...(category ? { category } : {}),
        ...(typeof input.alwaysOn === "boolean" ? { alwaysOn: input.alwaysOn } : {}),
      }),
    );
    return this.hold(store, value);
  }

  /** Deletes a memory node; false when no store of the session holds a memory of that id. */
  async forget(session: SessionRecord | undefined, id: string): Promise<boolean> {
    let first: unknown;
    for (const store of this.storesFor(session, id)) {
      try {
        await this.requireViewer(store);
        const removed = await store.route.delete({ id, scopes: store.scopes.map(scopeString) });
        if (removed) {
          this.drop(store.route, id);
          return true;
        }
      } catch (error) {
        first ??= error;
      }
    }
    // A store that failed may be the one holding it: say so rather than "no such memory".
    if (first !== undefined) throw first;
    return false;
  }

  sessionOf(context: InvocationContext): SessionRecord | undefined {
    const caller = callerSessionId(context);
    return caller ? this.sessions.get(caller) : undefined;
  }
}

function checkedLinks(links: readonly BrainMemoryLink[] | undefined): BrainMemoryLink[] {
  const out: BrainMemoryLink[] = [];
  for (const link of links ?? []) {
    const targets = [link.nodeId, link.path, link.sessionId, link.personId].filter((value) => typeof value === "string" && value.length > 0);
    if (targets.length !== 1) throw Object.assign(new Error("Each link names exactly one of nodeId, path, sessionId or personId."), { code: "invalid-request" });
    if (link.symbol && !link.path) throw Object.assign(new Error("A link's symbol needs its path."), { code: "invalid-request" });
    out.push(link);
  }
  return out;
}

const TOOL_PREFIX = "marshal.tool.";
const VERSION = "2.0.0";
const LINK_ITEM = {
  type: "object",
  additionalProperties: false,
  properties: {
    nodeId: { type: "string", maxLength: 300, description: "A graph node id (from knowledge.search or recall)." },
    path: { type: "string", maxLength: 1000, description: "A file the memory explains." },
    symbol: { type: "string", maxLength: 300 },
    sessionId: { type: "string", maxLength: 200, description: "The session where it was learned or that it is about." },
    personId: { type: "string", maxLength: 200, description: "The person it is about." },
    rel: { type: "string", maxLength: 60 },
  },
} as const;
const LINKS = { type: "array", maxItems: 20, items: LINK_ITEM } as const;
const RECORD_OUTPUT = {
  type: "object",
  properties: {
    id: { type: "string" },
    fact: { type: "string" },
    category: { type: "string" },
    scope: { type: "string" },
    createdAt: { type: "string" },
    alwaysOn: { type: "boolean" },
    links: LINKS,
    home: { enum: [...MEMORY_HOMES] },
  },
  additionalProperties: false,
} as const;

const MEMORY_TOOLS = {
  remember: {
    title: "Remember a fact",
    description:
      "Save a memory as a node in the Brain graph, at once (no approval): a preference, decision, fact or context worth knowing next time. `home`: `personal` is yours in every workspace (preferences, private facts such as a birthday); `workspace` is this workspace's own Brain, where links reach its real code (conventions, gotchas, why code is the way it is). Always name it (without it a preference is personal, anything else workspace). Link it to what it is about (`links`: a graph node id, a file path and symbol, a session id, a person). Preferences are shown in every later session; recall finds the rest. `appliesTo` names a scope (recall lists them). `replaces` supersedes the memory it corrects.",
    input: {
      type: "object",
      required: ["fact"],
      properties: {
        fact: { type: "string", minLength: 1, maxLength: 4000 },
        category: { enum: [...MEMORY_CATEGORIES] },
        appliesTo: { type: "string", maxLength: 40 },
        replaces: { type: "string", maxLength: 200 },
        links: LINKS,
        alwaysOn: { type: "boolean" },
        home: { enum: [...MEMORY_HOMES] },
      },
    },
    output: { type: "object", properties: { success: { type: "boolean" }, memory: RECORD_OUTPUT }, additionalProperties: false },
  },
  recall: {
    title: "Recall memories",
    description:
      "Find memories of this session's scopes in the Brain graph by meaning (`query`; both homes, personal and workspace, merged by rank), or list those saved since a time (`since`, ISO; e.g. today's for a review of the day), newest first. `degraded` names a home that could not be read.",
    input: {
      type: "object",
      properties: {
        query: { type: "string", maxLength: 2000 },
        since: { type: "string", maxLength: 40 },
        category: { enum: [...MEMORY_CATEGORIES] },
        limit: { type: "integer", minimum: 1, maximum: 50 },
      },
    },
    output: {
      type: "object",
      properties: { success: { type: "boolean" }, scopes: { type: "array", items: { type: "string" } }, memories: { type: "array", items: RECORD_OUTPUT }, degraded: { type: "array", items: { type: "string" } } },
      additionalProperties: false,
    },
  },
  linkMemory: {
    title: "Link a memory",
    description: "Add edges from a memory to what it is about (graph nodes, files, sessions, people); `replace: true` makes these its only links.",
    input: { type: "object", required: ["id", "links"], properties: { id: { type: "string", minLength: 1, maxLength: 200 }, links: LINKS, replace: { type: "boolean" } } },
    output: { type: "object", properties: { success: { type: "boolean" }, memory: RECORD_OUTPUT }, additionalProperties: false },
  },
  updateMemory: {
    title: "Update a memory",
    description: "Change a memory's text, category or always-on flag in place (its links stay).",
    input: {
      type: "object",
      required: ["id"],
      properties: { id: { type: "string", minLength: 1, maxLength: 200 }, fact: { type: "string", maxLength: 4000 }, category: { enum: [...MEMORY_CATEGORIES] }, alwaysOn: { type: "boolean" } },
    },
    output: { type: "object", properties: { success: { type: "boolean" }, memory: RECORD_OUTPUT }, additionalProperties: false },
  },
  forget: {
    title: "Forget a memory",
    description: "Delete a memory node by id (from recall or the memory block).",
    input: { type: "object", required: ["id"], properties: { id: { type: "string", minLength: 1, maxLength: 200 } } },
    output: { type: "object", properties: { success: { type: "boolean" }, error: { type: "string" } }, additionalProperties: false },
  },
} as const;

const shown = (record: BrainMemory) => ({
  id: record.id,
  fact: record.content,
  category: record.category,
  scope: record.scope,
  createdAt: record.createdAt,
  alwaysOn: record.alwaysOn,
  links: record.links ?? [],
  ...(record.home ? { home: record.home } : {}),
});

const FAILED_WRITE = {
  save: { prefix: "MEMORY NOT SAVED", tail: "Tell the user it was not saved." },
  forget: { prefix: "MEMORY NOT FORGOTTEN", tail: "Tell the user it was not forgotten." },
} as const;
const RUNTIME_ERROR_CODES = new Set(["invalid-request", "not-found", "permission-denied", "operation-failed"]);

/**
 * A memory write that did not happen, as a thrown error so the tool call fails (ok: false) instead of answering a
 * success-shaped payload an agent can skim past. The message leads with MEMORY NOT SAVED / MEMORY NOT FORGOTTEN and tells
 * the agent to report it; the reason is cut so the message fits the runtime's 512-character error limit.
 */
export function memoryWriteFailure(kind: keyof typeof FAILED_WRITE, error: unknown, code?: string): Error & { code: string } {
  const { prefix, tail } = FAILED_WRITE[kind];
  const budget = 512 - prefix.length - tail.length - 4;
  const reason = (error instanceof Error ? error.message : String(error)).trim().replace(/[.\s]+$/, "") || "unknown error";
  const why = reason.length > budget ? `${reason.slice(0, budget - 1)}…` : reason;
  const upstream = typeof error === "object" && error !== null ? (error as { code?: unknown }).code : undefined;
  const resolved = code ?? (typeof upstream === "string" && RUNTIME_ERROR_CODES.has(upstream) ? upstream : "operation-failed");
  return Object.assign(new Error(`${prefix}: ${why}. ${tail}`), { code: resolved });
}

/** Runs one memory write; any failure is rethrown as memoryWriteFailure. */
async function writing<T>(kind: keyof typeof FAILED_WRITE, write: () => Promise<T>): Promise<T> {
  try {
    return await write();
  } catch (error) {
    throw memoryWriteFailure(kind, error);
  }
}

/** marshal.tool.remember / recall / linkMemory / updateMemory / forget on the host's Brain memory. */
export function createMemoryToolsProvider(memory: HostMemory): CapabilityProvider {
  const descriptors = Object.entries(MEMORY_TOOLS).map(([operation, spec]) => ({
    protocolVersion: RUNTIME_PROTOCOL_VERSION,
    name: `${TOOL_PREFIX}${operation}`,
    version: VERSION,
    title: spec.title,
    description: spec.description,
    tags: ["marshal", "memory"],
    inputSchema: spec.input,
    outputSchema: spec.output,
    permissions: [{ permission: `${TOOL_PREFIX}${operation}`, risk: "low" }],
  }));
  const byName = new Map(descriptors.map((descriptor) => [descriptor.name, descriptor]));
  return {
    id: "marshal.memory-tools",
    version: VERSION,
    list: () => descriptors,
    get: (name: string) => byName.get(name),
    invoke: async (name: string, value: unknown, context: InvocationContext) => {
      const input = (value ?? {}) as Record<string, any>;
      const session = memory.sessionOf(context);
      const links = Array.isArray(input.links) ? (input.links as BrainMemoryLink[]) : undefined;
      switch (name.slice(TOOL_PREFIX.length)) {
        case "remember": {
          const record = await writing("save", () => memory.remember(session, {
            fact: String(input.fact ?? ""),
            ...(typeof input.category === "string" ? { category: input.category } : {}),
            ...(typeof input.appliesTo === "string" ? { appliesTo: input.appliesTo } : {}),
            ...(typeof input.replaces === "string" ? { replaces: input.replaces } : {}),
            ...(links ? { links } : {}),
            ...(typeof input.alwaysOn === "boolean" ? { alwaysOn: input.alwaysOn } : {}),
            ...(typeof input.home === "string" ? { home: input.home } : {}),
          }));
          return { output: { success: true, memory: shown(record) } };
        }
        case "recall": {
          const { memories, degraded } = await memory.recallWithStatus(session, {
            ...(typeof input.query === "string" ? { query: input.query } : {}),
            ...(typeof input.since === "string" ? { since: input.since } : {}),
            ...(typeof input.category === "string" ? { category: input.category } : {}),
            ...(typeof input.limit === "number" ? { limit: input.limit } : {}),
          });
          const scopes = [...new Set(memory.scopesOf(session).map(({ scope }) => scope.id))];
          return { output: { success: true, scopes, memories: memories.map(shown), ...(degraded.length ? { degraded } : {}) } };
        }
        case "linkMemory": {
          const record = await writing("save", () => memory.link(session, { id: String(input.id ?? ""), links: links ?? [], replace: input.replace === true }));
          return { output: { success: true, memory: shown(record) } };
        }
        case "updateMemory": {
          const record = await writing("save", () => memory.update(session, {
            id: String(input.id ?? ""),
            ...(typeof input.fact === "string" ? { fact: input.fact } : {}),
            ...(typeof input.category === "string" ? { category: input.category } : {}),
            ...(typeof input.alwaysOn === "boolean" ? { alwaysOn: input.alwaysOn } : {}),
          }));
          return { output: { success: true, memory: shown(record) } };
        }
        case "forget": {
          const removed = await writing("forget", () => memory.forget(session, String(input.id ?? "")));
          if (!removed) throw memoryWriteFailure("forget", "No memory with that id in this session's store", "not-found");
          return { output: { success: true } };
        }
        default:
          throw Object.assign(new Error(`Unknown capability ${name}.`), { code: "not-found" });
      }
    },
  } as unknown as CapabilityProvider;
}

/**
 * The live identity probe the host gives the kit's default personal home when the host gave none. The default home needs an identity of its
 * own, never the configured address alone: only a host principal that cannot change under the host (delegated / service-key: the Brain answers
 * as that `callerEmail`) confirms its person; a desktop sign-in can change, so without the host's own `memory.signedIn` the person cannot be
 * confirmed and the default personal home's memories are omitted (the workspace home is unaffected). Undefined when the host's own store or
 * probe is in use, or the kit has no memory part.
 */
export function defaultSignedInOf(
  brain: { callerMode?: string; callerEmail?: string } | undefined,
  input: { kitMemory: boolean; ownStore: boolean; ownProbe: boolean },
): (() => Promise<string | undefined>) | undefined {
  if (!input.kitMemory || input.ownStore || input.ownProbe) return undefined;
  const fixed = brain?.callerMode === "delegated" || brain?.callerMode === "service-key" ? brain.callerEmail?.trim().toLowerCase() || undefined : undefined;
  return async () => fixed;
}
