import type { SlackApi } from "./api.js";

export type SenderVerdict = { ok: true; email: string; isOwner: boolean; name: string } | { ok: false; reason: "unknown" | "not-a-member" | "not-allowed"; email?: string };

/** What a sender the bot will not answer is told: the bot's display name, never another bot's. */
export const refusalText = (name: string) => `${name} answers its owner and an allow-list for now.`;

export interface AccessOptions {
  api: SlackApi;
  teamId: string;
  /** The effective owner's email (the manifest's, or a test override). */
  owner: () => string;
  allow: () => readonly string[];
  now?: () => number;
}

const CACHE_MS = 10 * 60_000;

/**
 * Who may start a session (v3 §3.3, Q5): a full member of the app's workspace (not a guest, bot, or external user) whose
 * verified Slack email is the owner or on the allow-list. The email comes from `users.info`, never from the message.
 */
export class SenderAccess {
  private readonly cache = new Map<string, { at: number; verdict: SenderVerdict }>();

  constructor(private readonly options: AccessOptions) {}

  async check(userId: string): Promise<SenderVerdict> {
    const now = (this.options.now ?? Date.now)();
    const cached = this.cache.get(userId);
    if (cached && now - cached.at < CACHE_MS) return this.judge(cached.verdict);
    let verdict: SenderVerdict;
    try {
      const response = await this.options.api.call<{ user?: Record<string, any> }>("users.info", { user: userId });
      const user = response.user ?? {};
      const email = typeof user.profile?.email === "string" ? user.profile.email.toLowerCase() : undefined;
      const member = user.deleted !== true && user.is_bot !== true && user.is_restricted !== true && user.is_ultra_restricted !== true && user.is_stranger !== true && user.team_id === this.options.teamId;
      if (!member) verdict = { ok: false, reason: "not-a-member", ...(email ? { email } : {}) };
      else if (!email) verdict = { ok: false, reason: "unknown" };
      else verdict = { ok: true, email, isOwner: false, name: String(user.profile?.display_name || user.real_name || user.name || email) };
    } catch {
      verdict = { ok: false, reason: "unknown" };
    }
    this.cache.set(userId, { at: now, verdict });
    return this.judge(verdict);
  }

  /** The cached identity is judged against the current owner and allow-list every time, so a change applies at once. */
  private judge(verdict: SenderVerdict): SenderVerdict {
    if (!verdict.ok) return verdict;
    const owner = this.options.owner().toLowerCase();
    const isOwner = verdict.email === owner;
    if (isOwner || this.options.allow().some((email) => email.toLowerCase() === verdict.email)) return { ...verdict, isOwner };
    return { ok: false, reason: "not-allowed", email: verdict.email };
  }
}
