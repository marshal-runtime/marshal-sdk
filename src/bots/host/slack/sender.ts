import type { SlackApi } from "./api.js";
import { tokenProblem } from "./scan.js";
import type { HostSlackStore } from "./store.js";

export const MAX_POST_CHARS = 3000;

/**
 * Where a post may go (v3 §3.4). The class has a private constructor and every instance is registered in a module-private
 * set by `SlackSender`, so nothing a session or a capability input says can name a channel: the only way to get a
 * `Destination` is one of the sender's own minting methods, and `send` refuses any other object.
 */
export class Destination {
  private constructor(
    readonly kind: "channel" | "event" | "response",
    readonly ref: string,
  ) {}

  /** Used only by `mint` below. */
  static create(kind: "channel" | "event" | "response", ref: string): Destination {
    return new Destination(kind, ref);
  }
}

const minted = new WeakSet<Destination>();
function mint(kind: "channel" | "event" | "response", ref: string): Destination {
  const destination = Destination.create(kind, ref);
  minted.add(destination);
  return destination;
}

export class SlackSendError extends Error {
  constructor(
    readonly code: "foreign_destination" | "channel_mismatch" | "no_channel" | "unknown_event" | "too_long" | "credential" | "empty",
    message: string,
  ) {
    super(message);
    this.name = "SlackSendError";
  }
}

export interface SendOptions {
  /** `host`: text the host wrote (may mention the owner). `model`: text from a session; Slack control sequences are escaped. */
  origin: "host" | "model";
  blocks?: unknown[];
  /** Post visible only to this user (channel and event destinations). */
  ephemeralTo?: string;
  /** An ephemeral notice about a top-level message goes to the channel, not into the message's own empty thread, where Slack doesn't show it. */
  unthreaded?: boolean;
}

/** Slack's own escaping: `&`, `<` and `>` become entities, so a model can't write a mention, a link or a channel broadcast. */
/** Cuts already-escaped text to `max` characters without leaving half of an `&amp;`, `&lt;` or `&gt;` at the end. */
export function sliceEscaped(text: string, max: number): string {
  if (text.length <= max) return text;
  return text.slice(0, max).replace(/&(?:a(?:m(?:p)?)?|l(?:t)?|g(?:t)?)?$/, "");
}

export function escapeForSlack(text: string): string {
  return text.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
}

/**
 * The one mouth of a bot's Slack app. It posts only to a `Destination` it minted itself, re-reads the channel id at send
 * time and compares it with the id the bootstrap created or adopted in this host's lifetime.
 */
export class SlackSender {
  private adopted: string | undefined;

  constructor(
    private readonly api: SlackApi,
    private readonly store: HostSlackStore,
  ) {}

  /** The bootstrap calls this with the channel it created or adopted; a `channel.json` that later differs is refused. */
  adoptChannel(id: string): void {
    this.adopted = id;
  }

  channel(): Destination {
    return mint("channel", this.store.bot);
  }

  /** The thread (or the DM) the recorded Slack event came from. */
  eventReply(eventId: string): Destination {
    return mint("event", eventId);
  }

  /** The slash command's or button's `response_url` of a recorded event (ephemeral answers). */
  eventResponse(eventId: string): Destination {
    return mint("response", eventId);
  }

  private check(text: string): void {
    if (!text.trim()) throw new SlackSendError("empty", "Nothing to post.");
    if (text.length > MAX_POST_CHARS) throw new SlackSendError("too_long", `A post is at most ${MAX_POST_CHARS} characters.`);
    const problem = tokenProblem(text);
    if (problem) throw new SlackSendError("credential", `The text looks like a credential (${problem}); it was not posted.`);
  }

  /** Posts and returns the message's channel and ts (a response_url answers none). */
  async send(destination: Destination, text: string, options: SendOptions): Promise<{ channel?: string; ts?: string }> {
    if (!minted.has(destination)) throw new SlackSendError("foreign_destination", "Not a destination this sender made.");
    this.check(text);
    const body = options.origin === "model" ? escapeForSlack(text) : text;
    if (destination.kind === "channel") {
      const record = this.store.channel();
      if (!record) throw new SlackSendError("no_channel", `Bot ${this.store.bot} has no channel yet.`);
      if (!this.adopted || record.id !== this.adopted) throw new SlackSendError("channel_mismatch", "The stored channel is not the one this host created or adopted.");
      return this.post({ channel: record.id }, body, options);
    }
    const event = this.store.event(destination.ref);
    if (!event) throw new SlackSendError("unknown_event", `No recorded Slack event ${destination.ref}.`);
    if (destination.kind === "response") {
      if (!event.responseUrl) throw new SlackSendError("unknown_event", "That event has no response_url.");
      await this.api.postToUrl(event.responseUrl, { response_type: "ephemeral", text: body, ...(options.blocks ? { blocks: options.blocks } : {}) });
      return {};
    }
    return this.post({ channel: event.channel, ...(event.threadTs ? { thread_ts: event.threadTs } : {}) }, body, options, event.user);
  }

  private async post(target: Record<string, unknown>, text: string, options: SendOptions, ephemeralUser?: string): Promise<{ channel?: string; ts?: string }> {
    const common = { ...target, text, unfurl_links: false, unfurl_media: false, ...(options.blocks ? { blocks: options.blocks } : {}) };
    if (options.ephemeralTo) {
      const { thread_ts: _thread, ...channelOnly } = common as typeof common & { thread_ts?: unknown };
      await this.api.call("chat.postEphemeral", { ...(options.unthreaded ? channelOnly : common), user: options.ephemeralTo || ephemeralUser });
      return {};
    }
    const response = await this.api.call<{ channel?: string; ts?: string }>("chat.postMessage", common);
    return { ...(response.channel ? { channel: response.channel } : {}), ...(response.ts ? { ts: response.ts } : {}) };
  }

  /** Edits a message the host posted (the button message after a click). The channel is the stored one. */
  async update(channel: string, ts: string, text: string, blocks?: unknown[]): Promise<void> {
    const record = this.store.channel();
    if (!record || !this.adopted || record.id !== this.adopted || channel !== record.id) throw new SlackSendError("channel_mismatch", "Edits only in the bot's own channel.");
    this.check(text);
    await this.api.call("chat.update", { channel, ts, text, ...(blocks ? { blocks } : {}) });
  }
}
