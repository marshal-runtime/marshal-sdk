// The pure half of the kit's nightly compile: which slice rows the consolidator is shown (`classify`) and when a night's
// run is skipped without asking a model (`skipReason`). No Brain call and no runtime here, so the portable bot entry
// (`@marshal/sdk/bots`) exports it; consolidate.ts re-exports these names.
import { scopeString, type BrainMemoryLink } from "../../memory-shapes.js";
import { botPageScope, botSliceScope, botTierScope } from "../core/slice-rules.js";
import { MAX_AGE_MS, ROW_CHARS, sourceHashOf, type PlaybookPage } from "../core/playbook/index.js";
import type { ListedRow } from "./plan.js";

/** A slice row as the Brain returns it, to the fields the compile reads. */
export interface SliceRow {
  id: string;
  content: string;
  scope: string;
  createdAt: string;
  updatedAt?: string;
  version?: number;
  links?: BrainMemoryLink[];
}

/** A slice row as the consolidator sees it, classified by its stored scope; rows outside the tiers and the bare slice are not listed. */
export function classify(rows: readonly SliceRow[], workspace: string, bot: string): ListedRow[] {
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
