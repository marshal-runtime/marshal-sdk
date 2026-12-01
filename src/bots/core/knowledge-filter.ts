import { isBotScope, ownerOnlyAccess } from "./memory-slice.js";

/** What a bot session may see of the Brain's memories inside a `knowledge.*` answer. */
export interface KnowledgeFilterRules {
  /** `workspace:<name>`: the team's own scope. */
  workspaceScope: string;
  /** `workspace:<name>/bot=<bot>`: the bot's slice. */
  slice: string;
  owner: string;
}

const isObject = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);
const MEMORY_ID = /(^|:)(memory:|mem_)/;
const EDGE_ENDS = ["from", "to", "source", "target", "sourceId", "targetId", "fromId", "toId"] as const;

/** Whether an object is a memory node as a knowledge answer carries it (kind, entity kind or the id's form). */
function memoryNode(value: Record<string, unknown>): boolean {
  if (value.kind === "memory" || value.entityKind === "memory") return true;
  return typeof value.id === "string" && MEMORY_ID.test(value.id);
}

/** A memory's stored scope, wherever the answer keeps it. */
function scopeOf(value: Record<string, unknown>): string | undefined {
  for (const holder of [value, value.props, value.properties]) {
    if (isObject(holder) && typeof holder.scope === "string") return holder.scope;
  }
  return undefined;
}

function accessOf(value: Record<string, unknown>): string[] | undefined {
  for (const holder of [value, value.props, value.properties]) {
    if (isObject(holder) && Array.isArray(holder.access)) return holder.access.filter((entry): entry is string => typeof entry === "string");
  }
  return undefined;
}

/**
 * Whether a bot session may see this memory: a team row of the workspace scope itself (its access includes `staff`; the
 * owner's own `audience: "me"` rows there are not for a session that answers colleagues), or a row of its own slice that
 * is not the playbook page and is the owner's alone. A memory whose scope or access the answer does not carry is not
 * shown (fail closed).
 */
function allowed(value: Record<string, unknown>, rules: KnowledgeFilterRules): boolean {
  const scope = scopeOf(value);
  if (scope === undefined) return false;
  if (scope === rules.workspaceScope) return accessOf(value)?.includes("staff") === true;
  if (!isBotScope(scope) || !(scope === rules.slice || scope.startsWith(`${rules.slice}/`))) return false;
  if (scope === `${rules.slice}/page` || scope.startsWith(`${rules.slice}/page/`)) return false;
  return ownerOnlyAccess(accessOf(value), rules.owner);
}

/** The memory node an array entry is, or wraps one level down (`{node, score}`), when it is one. */
function memoryOf(entry: unknown): Record<string, unknown> | undefined {
  if (!isObject(entry)) return undefined;
  if (memoryNode(entry)) return entry;
  return isObject(entry.node) && memoryNode(entry.node) ? entry.node : undefined;
}

/**
 * A `knowledge.context`, `impact` or `path` answer with the memories a bot session may not see removed (v3 r4 N5): the
 * Brain attaches every memory the owner's credential can read that links to a node, so an owner-private memory, a
 * colleague's, or another bot's slice row would otherwise reach a session that can speak in Slack. Entries are dropped
 * from arrays (and the edges that name them); the answer's other fields are untouched. Returns how many were dropped.
 */
export function filterKnowledgeAnswer<T>(answer: T, rules: KnowledgeFilterRules): { value: T; dropped: number } {
  const droppedIds = new Set<string>();
  let dropped = 0;
  const walk = (value: unknown): unknown => {
    if (Array.isArray(value)) {
      const kept: unknown[] = [];
      for (const entry of value) {
        const memory = memoryOf(entry);
        if (memory && !allowed(memory, rules)) {
          dropped += 1;
          if (typeof memory.id === "string") droppedIds.add(memory.id);
          continue;
        }
        kept.push(walk(entry));
      }
      return kept;
    }
    if (!isObject(value)) return value;
    const out: Record<string, unknown> = {};
    for (const [key, child] of Object.entries(value)) {
      if (isObject(child) && memoryNode(child) && !allowed(child, rules)) {
        dropped += 1;
        if (typeof child.id === "string") droppedIds.add(child.id);
        continue;
      }
      out[key] = walk(child);
    }
    return out;
  };
  const filtered = walk(answer);
  if (droppedIds.size === 0) return { value: filtered as T, dropped };
  const prune = (value: unknown): unknown => {
    if (Array.isArray(value)) return value.filter((entry) => !(isObject(entry) && EDGE_ENDS.some((end) => typeof entry[end] === "string" && droppedIds.has(entry[end] as string)))).map(prune);
    if (!isObject(value)) return value;
    return Object.fromEntries(Object.entries(value).map(([key, child]) => [key, prune(child)]));
  };
  return { value: prune(filtered) as T, dropped };
}

/** The result of one call on a session's `marshal` server (an MCP result: text content and structured content). */
export interface FilterableResult {
  content: unknown[];
  isError?: boolean;
  structuredContent?: unknown;
}

/**
 * `filterKnowledgeAnswer` over an MCP tool result: the structured content and the JSON text it was rendered from. A text
 * that is not JSON is left as it is (a refusal or an error message carries no memory node).
 */
export function filterKnowledgeResult<R extends FilterableResult>(result: R, rules: KnowledgeFilterRules): R {
  if (result.isError) return result;
  let dropped = 0;
  const content = result.content.map((part) => {
    if (!isObject(part) || part.type !== "text" || typeof part.text !== "string") return part;
    let parsed: unknown;
    try {
      parsed = JSON.parse(part.text);
    } catch {
      return part;
    }
    const filtered = filterKnowledgeAnswer(parsed, rules);
    dropped += filtered.dropped;
    return filtered.dropped > 0 ? { ...part, text: JSON.stringify(filtered.value) } : part;
  });
  const structured = result.structuredContent === undefined ? undefined : filterKnowledgeAnswer(result.structuredContent, rules);
  if (structured) dropped += structured.dropped;
  if (dropped === 0) return result;
  return { ...result, content, ...(structured ? { structuredContent: structured.value } : {}) };
}
