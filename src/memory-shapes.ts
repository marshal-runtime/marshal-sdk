// The memory shapes a bot host needs without the runtime: a scope, a link and the scope's string form. They live here, not
// in memory.ts (which imports @marshal/runtime), so the portable bot entry (`@marshal/sdk/bots`) can use them; memory.ts
// re-exports them under the same names.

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

