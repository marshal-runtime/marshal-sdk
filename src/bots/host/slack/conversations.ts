import { randomBytes } from "node:crypto";
import fs from "node:fs";
import path from "node:path";

import { conversationKey, type ConversationRef } from "../../core/charter-roles.js";

/**
 * One composer session per conversation (DESIGN-v4 §3, M1): the key (`dm:<user>`, `slack:<channel>:<thread root>`, `channel`)
 * maps to the session that holds it, so the next message resumes it instead of starting a session per message. `owner` says
 * whether the latest sender in that conversation is the bot's owner (n10: only then may the composer write memory or state).
 * Kept in a host-only file beside the Slack store.
 */
export interface ConversationRow {
  sessionId: string;
  owner: boolean;
  /** The Slack user of the latest sender (the DM's person for `dm:` keys). */
  user?: string;
  /** True while the session's newest turn was started by a Slack message; false once a result (a worker's or a routine's) woke it (n5: a result-woken turn is never a live owner turn). */
  live?: boolean;
}

const SAFE_FILE = "conversations.json";

export class ConversationSessions {
  private rows: Record<string, ConversationRow> = {};

  constructor(private readonly dir: string) {
    try {
      const parsed = JSON.parse(fs.readFileSync(path.join(dir, SAFE_FILE), "utf8")) as unknown; // SF-4: shape checked row by row below
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        for (const [key, row] of Object.entries(parsed as Record<string, unknown>)) {
          const value = row as Partial<ConversationRow> | null;
          if (value && typeof value.sessionId === "string" && typeof value.owner === "boolean") this.rows[key] = { sessionId: value.sessionId, owner: value.owner, ...(typeof value.user === "string" ? { user: value.user } : {}), live: value.live === true };
        }
      }
    } catch {
      this.rows = {};
    }
  }

  get(key: string): ConversationRow | undefined {
    return this.rows[key];
  }

  set(key: string, row: ConversationRow): void {
    this.rows[key] = row;
    fs.mkdirSync(this.dir, { recursive: true, mode: 0o700 });
    const file = path.join(this.dir, SAFE_FILE);
    const temp = `${file}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
    fs.writeFileSync(temp, JSON.stringify(this.rows, null, 1), { mode: 0o600 });
    fs.renameSync(temp, file);
  }

  /** The key and row a session holds, if it is a conversation's session. */
  ofSession(sessionId: string): { key: string; row: ConversationRow } | undefined {
    const found = Object.entries(this.rows).find(([, row]) => row.sessionId === sessionId);
    return found ? { key: found[0], row: found[1] } : undefined;
  }
}

/** The conversation a Slack event belongs to: a DM by person, a thread by its root (a top-level mention is its own root). */
export function conversationOfEvent(input: { kind: string; user: string; channel: string; threadTs?: string; messageTs?: string }): ConversationRef {
  if (input.kind === "dm") return { kind: "dm", user: input.user };
  const root = input.threadTs ?? input.messageTs;
  return root ? { kind: "thread", channel: input.channel, threadTs: root } : { kind: "channel" };
}

export const keyOfEvent = (input: Parameters<typeof conversationOfEvent>[0]): string => conversationKey(conversationOfEvent(input));
