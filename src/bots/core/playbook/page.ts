import { createHash } from "node:crypto";

import { credentialFormat } from "./credential-scan.js";
import {
  MAX_AGE_MS,
  MAX_ID_CHANGES,
  MAX_RULE_CHARS,
  PLAYBOOK_CONTRACT,
  PLAYBOOK_SHOWN_MAX_BYTES,
  PLAYBOOK_STORED_MAX_CHARS,
  PlaybookChecks,
  type PlanRule,
  type PlaybookPage,
  type PlaybookRule,
} from "./contract.js";

/** What shows of a page in a session: every rule with its id and count. The citations are bookkeeping and do not count. */
export const shownBytes = (rules: readonly PlaybookRule[]): number => Buffer.byteLength(rules.map((rule) => `${rule.id} ${rule.text} (${rule.recurred})`).join("\n"), "utf8");

const normal = (text: string): string => text.toLowerCase().replace(/\s+/gu, " ").trim();

/** A content-derived rule id (`p` and ten hex digits of the normalized text), for a caller that has no previous page to number against. */
export function stableRuleId(text: string): string {
  return `p${createHash("sha256").update(normal(text)).digest("hex").slice(0, 10)}`;
}

/** The next `r<N>` id after the largest of `ids`. */
export function nextRuleId(ids: Iterable<string>): string {
  let top = 0;
  for (const id of ids) top = Math.max(top, Number(/^r(\d+)$/u.exec(id)?.[1] ?? 0));
  return `r${top + 1}`;
}

/** The hash of the tier rows a page is compiled from: changes whenever a row, its id or its `updatedAt` changes, not with their order. */
export function sourceHashOf(rows: readonly { id: string; updatedAt?: string }[]): string {
  const lines = rows.map((row) => JSON.stringify([row.id, row.updatedAt ?? ""])).sort();
  return createHash("sha256").update(lines.join("\n")).digest("hex");
}

/**
 * Turns the consolidator's rules into a page: a rule keeps the id of the previous rule it says it replaces (once), a new
 * rule gets the next number after the largest of the previous page, and `recurred` is the sum of the cited rows' own counts
 * (`recurrences`; one per cited row when the caller has none).
 */
export function buildPlaybook(
  rules: readonly PlanRule[],
  ctx: { sourceHash: string; now: number; previous?: PlaybookPage; recurrences?: ReadonlyMap<string, number> },
): PlaybookPage {
  const before = new Set(ctx.previous?.rules.map((rule) => rule.id));
  const used = new Set<string>();
  let next = Number(/^r(\d+)$/u.exec(nextRuleId(before))?.[1]);
  const built = rules.map((rule): PlaybookRule => {
    const kept = rule.replaces !== null && before.has(rule.replaces) && !used.has(rule.replaces) ? rule.replaces : undefined;
    const id = kept ?? `r${next++}`;
    used.add(id);
    const cites = [...new Set(rule.cites)];
    return { id, text: rule.text.trim(), cites, recurred: cites.reduce((sum, cite) => sum + (ctx.recurrences?.get(cite) ?? 1), 0) };
  });
  return { contract: PLAYBOOK_CONTRACT, compiledAt: new Date(ctx.now).toISOString(), sourceHash: ctx.sourceHash, rules: built };
}

/** The page row's content. */
export const serializePlaybook = (page: PlaybookPage): string => JSON.stringify(page);

const isObject = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);

/** A stored page read back: a normalized page when the text is a `bot-playbook/v1` page, otherwise the reasons it is not. Never returns the text. */
export function parsePlaybook(text: string): { ok: true; page: PlaybookPage } | { ok: false; reasons: string[] } {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return { ok: false, reasons: ["not JSON"] };
  }
  if (!isObject(value)) return { ok: false, reasons: ["not an object"] };
  const reasons: string[] = [];
  if (value.contract !== PLAYBOOK_CONTRACT) reasons.push("contract is not bot-playbook/v1");
  if (typeof value.compiledAt !== "string" || Number.isNaN(Date.parse(value.compiledAt))) reasons.push("compiledAt is not a date");
  if (typeof value.sourceHash !== "string" || !value.sourceHash) reasons.push("sourceHash is missing");
  const rules: PlaybookRule[] = [];
  if (!Array.isArray(value.rules)) reasons.push("rules is not a list");
  else {
    value.rules.forEach((rule, index) => {
      if (!isObject(rule) || typeof rule.id !== "string" || !rule.id || typeof rule.text !== "string" || !Array.isArray(rule.cites) || !rule.cites.every((cite) => typeof cite === "string") || !Number.isInteger(rule.recurred) || (rule.recurred as number) < 0) {
        reasons.push(`rule ${index} is malformed`);
        return;
      }
      rules.push({ id: rule.id, text: rule.text, cites: rule.cites as string[], recurred: rule.recurred as number });
    });
  }
  if (reasons.length) return { ok: false, reasons };
  return { ok: true, page: { contract: PLAYBOOK_CONTRACT, compiledAt: value.compiledAt as string, sourceHash: value.sourceHash as string, rules } };
}

/**
 * The checks a page fails, as diagnostics that name rule ids and numbers but never rule text; an empty list means it may
 * replace the previous one.
 */
export function checkPlaybook(page: PlaybookPage, ctx: { livePatternIds: ReadonlySet<string>; previous?: PlaybookPage; now: number }): string[] {
  const failed: string[] = [];
  const ids = page.rules.map((rule) => rule.id);
  if (page.contract !== PLAYBOOK_CONTRACT) failed.push(`${PlaybookChecks.SHAPE}: contract is not ${PLAYBOOK_CONTRACT}`);
  if (new Set(ids).size !== ids.length) failed.push(`${PlaybookChecks.SHAPE}: rule ids repeat`);
  for (const rule of page.rules) {
    if (!rule.text.trim()) failed.push(`${PlaybookChecks.SHAPE}: rule ${rule.id} is empty`);
    else if (rule.text.length > MAX_RULE_CHARS) failed.push(`${PlaybookChecks.SHAPE}: rule ${rule.id} is ${rule.text.length} characters, the most is ${MAX_RULE_CHARS}`);
  }
  const stored = serializePlaybook(page).length;
  if (stored > PLAYBOOK_STORED_MAX_CHARS) failed.push(`${PlaybookChecks.SIZE}: the stored page is ${stored} characters, the most is ${PLAYBOOK_STORED_MAX_CHARS}`);
  const shown = shownBytes(page.rules);
  if (shown > PLAYBOOK_SHOWN_MAX_BYTES) failed.push(`${PlaybookChecks.SIZE}: the shown rules are ${shown} bytes, the most is ${PLAYBOOK_SHOWN_MAX_BYTES}`);
  for (const rule of page.rules) {
    if (rule.cites.length === 0) failed.push(`${PlaybookChecks.CITATIONS}: rule ${rule.id} cites no pattern`);
    const unknown = rule.cites.filter((cite) => !ctx.livePatternIds.has(cite));
    if (unknown.length) failed.push(`${PlaybookChecks.CITATIONS}: rule ${rule.id} cites ${unknown.length} id(s) that are not live patterns: ${unknown.slice(0, 5).join(", ")}`);
  }
  if (ctx.previous) {
    const age = ctx.now - Date.parse(ctx.previous.compiledAt);
    // An unreadable date counts as old: a page that cannot say when it was compiled does not pin the ids.
    if (Number.isFinite(age) && age <= MAX_AGE_MS) {
      const was = new Set(ctx.previous.rules.map((rule) => rule.id));
      const is = new Set(ids);
      const changed = [...was].filter((id) => !is.has(id)).length + [...is].filter((id) => !was.has(id)).length;
      if (changed > MAX_ID_CHANGES) failed.push(`${PlaybookChecks.STABLE_IDS}: ${changed} rule ids removed or added, the most is ${MAX_ID_CHANGES} while the previous page is under 7 days old`);
    }
  }
  const texts = page.rules.map((rule) => normal(rule.text));
  if (new Set(texts).size !== texts.length) failed.push(`${PlaybookChecks.DUPLICATE_RULE}: two rules say the same thing`);
  for (const rule of page.rules) {
    const format = credentialFormat(rule.text);
    if (format) failed.push(`${PlaybookChecks.CREDENTIAL}: rule ${rule.id} carries a ${format}`);
  }
  return failed;
}
