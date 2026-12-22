/** The version of the page the consolidator writes for one bot. */
export const PLAYBOOK_CONTRACT = "bot-playbook/v1";
/** The page row's key: per workspace and bot, because a keyed row's id is the hash of its author and key (v3 r4 N2). */
export const playbookKey = (workspace: string, bot: string): string => `bot-playbook:${workspace}/${bot}`;
/** The stored page, as JSON, in characters (under the Brain's 8,000-character limit on an ordinary write). */
export const PLAYBOOK_STORED_MAX_CHARS = 7_500;
/** The most the rules may take when shown: every rule with its id and count, in bytes (za `PAGE_MAX_BYTES`). */
export const PLAYBOOK_SHOWN_MAX_BYTES = 6 * 1024;
/** The longest rule (za `MAX_RULE_CHARS`). */
export const MAX_RULE_CHARS = 300;
/** The most rule ids a normal compile may remove plus add (za `MAX_ID_CHANGES`). */
export const MAX_ID_CHANGES = 3;
/** The age after which a page is compiled again whether or not the rows changed, and after which any number of id changes is allowed (za `MAX_AGE_MS`). */
export const MAX_AGE_MS = 7 * 24 * 3_600_000;
/** How many rows one consolidation reads, and the characters of each (za `DEFAULT_MAX_ROWS`, `ROW_CHARS`). */
export const DEFAULT_MAX_ROWS = 150;
export const ROW_CHARS = 600;

/** One rule of the page. `cites` are live pattern ids of the bot's slice. */
export interface PlaybookRule {
  id: string;
  text: string;
  cites: string[];
  recurred: number;
}

/** A bot's playbook as it is stored in its page row (JSON). */
export interface PlaybookPage {
  contract: typeof PLAYBOOK_CONTRACT;
  compiledAt: string;
  /** Hash of the tier rows (ids and `updatedAt`) the page was compiled from: the skip check compares it. */
  sourceHash: string;
  rules: PlaybookRule[];
}

/** The consolidator's rule in a plan: which previous rule it keeps (once), its text and the pattern ids it cites. */
export interface PlanRule {
  replaces: string | null;
  text: string;
  cites: string[];
}

/** The checks a new page must pass before it replaces the old one; diagnostics start with one of these names. */
export const PlaybookChecks = {
  SHAPE: "shape",
  SIZE: "size",
  CITATIONS: "citations",
  STABLE_IDS: "stable_ids",
  DUPLICATE_RULE: "duplicate_rule",
  CREDENTIAL: "credential",
} as const;
export type PlaybookCheck = (typeof PlaybookChecks)[keyof typeof PlaybookChecks];
