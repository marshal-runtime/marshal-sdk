import fs from "node:fs";
import path from "node:path";

export type SlackEventKind = "dm" | "mention" | "ask";

export interface ChannelRecord {
  id: string;
  name: string;
  isPrivate: boolean;
  createdBy: "host";
  createdAt: string;
}

export interface EventRecord {
  kind: SlackEventKind;
  channel: string;
  /** The thread to answer in; absent for a plain DM message. */
  threadTs?: string;
  user: string;
  email: string;
  isOwner: boolean;
  /** A slash command's `response_url`; never put in a prompt. */
  responseUrl?: string;
  at: string;
}

export interface SessionRecordFile {
  eventId: string;
  replies: number;
}

const SAFE = /[^A-Za-z0-9_.-]/g;

/** A file-name-safe form of an id: anything outside letters, digits, dot, dash and underscore becomes an underscore. */
export function safeId(id: string): string {
  const cleaned = id.replace(SAFE, "_").slice(0, 120);
  return cleaned.length > 0 ? cleaned : "_";
}

/**
 * The host's own Slack state for one bot, under `<stateRoot>/bots/<bot>/host/slack/` (v3 §3.4). It lives outside the
 * run state a bot session may read, write and list, so no session can redirect a post or read an event record.
 */
export class HostSlackStore {
  readonly root: string;

  constructor(
    stateRoot: string,
    readonly bot: string,
    private readonly now: () => Date = () => new Date(),
  ) {
    this.root = path.join(stateRoot, "bots", bot, "host", "slack");
  }

  private file(...parts: string[]): string {
    return path.join(this.root, ...parts);
  }

  private read<T>(file: string): T | undefined {
    try {
      const parsed: unknown = JSON.parse(fs.readFileSync(file, "utf8"));
      return parsed && typeof parsed === "object" ? (parsed as T) : undefined;
    } catch {
      return undefined;
    }
  }

  private write(file: string, value: unknown): void {
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    const temp = `${file}.${process.pid}.${Date.now()}.tmp`;
    fs.writeFileSync(temp, JSON.stringify(value, null, 1), { mode: 0o600 });
    fs.renameSync(temp, file);
  }

  channel(): ChannelRecord | undefined {
    return this.read<ChannelRecord>(this.file("channel.json"));
  }

  setChannel(record: ChannelRecord): void {
    this.write(this.file("channel.json"), record);
  }

  event(eventId: string): EventRecord | undefined {
    return this.read<EventRecord>(this.file("events", `${safeId(eventId)}.json`));
  }

  putEvent(eventId: string, record: EventRecord): void {
    this.write(this.file("events", `${safeId(eventId)}.json`), record);
  }

  hasEvent(eventId: string): boolean {
    return fs.existsSync(this.file("events", `${safeId(eventId)}.json`));
  }

  session(sessionId: string): SessionRecordFile | undefined {
    return this.read<SessionRecordFile>(this.file("sessions", `${safeId(sessionId)}.json`));
  }

  putSession(sessionId: string, eventId: string): void {
    this.write(this.file("sessions", `${safeId(sessionId)}.json`), { eventId, replies: 0 } satisfies SessionRecordFile);
  }

  /** Counts one reply for the session and returns the new count; undefined when the session has no record. */
  bumpReplies(sessionId: string): number | undefined {
    const record = this.session(sessionId);
    if (!record) return undefined;
    record.replies += 1;
    this.write(this.file("sessions", `${safeId(sessionId)}.json`), record);
    return record.replies;
  }

  private day(): string {
    return this.now().toISOString().slice(0, 10);
  }

  counters(): { sessions: number; posts: number; pausedNoticeSent?: boolean } {
    return this.read(this.file("counters", `${this.day()}.json`)) ?? { sessions: 0, posts: 0 };
  }

  bump(counter: "sessions" | "posts"): number {
    const current = this.counters();
    current[counter] += 1;
    this.write(this.file("counters", `${this.day()}.json`), current);
    return current[counter];
  }

  markPausedNotice(): void {
    this.write(this.file("counters", `${this.day()}.json`), { ...this.counters(), pausedNoticeSent: true });
  }

  /** Deletes event, session and counter files untouched for `maxAgeDays`; the store would otherwise only grow. Returns how many went. */
  prune(maxAgeDays = 30): number {
    const cutoff = this.now().getTime() - maxAgeDays * 86_400_000;
    let removed = 0;
    for (const dir of ["events", "sessions", "counters"]) {
      let names: string[];
      try {
        names = fs.readdirSync(this.file(dir));
      } catch {
        continue;
      }
      for (const name of names) {
        const target = this.file(dir, name);
        try {
          if (fs.statSync(target).mtimeMs < cutoff) {
            fs.unlinkSync(target);
            removed += 1;
          }
        } catch {
          // Gone already, or not ours to remove.
        }
      }
    }
    return removed;
  }

  /** Records a session start and returns how many started in the last hour (the loop breaker's count, v3 §6). */
  recordStart(): number {
    const cutoff = this.now().getTime() - 3_600_000;
    const starts = (this.read<{ at: string[] }>(this.file("hourly.json"))?.at ?? []).filter((at) => Date.parse(at) > cutoff);
    starts.push(this.now().toISOString());
    this.write(this.file("hourly.json"), { at: starts });
    return starts.length;
  }
}
