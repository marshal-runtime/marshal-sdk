import { createHash } from "node:crypto";
import fs from "node:fs";

import type { PersonRoute, DecisionEntry } from "../../../decisions.js";
import { SlackApi, SlackError, type SlackTransport } from "./api.js";
import { SenderAccess, REFUSAL_TEXT, type SenderVerdict } from "./access.js";
import { bootstrapChannel } from "./channel.js";
import { parseCommand, runCommand, type SlackCommandPorts } from "./commands.js";
import { SlackMirrorRoute, deskBlocks, parseDeskAction } from "./desk-route.js";
import { buildSlackPayload } from "./envelope.js";
import { SlackSender, SlackSendError, escapeForSlack, type Destination } from "./sender.js";
import { SocketModeClient, type SocketLike } from "./socket.js";
import { HostSlackStore, type EventRecord, type SlackEventKind } from "./store.js";
import type { SlackBotConfig } from "../config.js";
import type { BotHostContext, BotHostPlugin, BotOperation, PluginUnit } from "../plugins.js";
import type { LoadedBot } from "../reconcile.js";

export const SLACK_REPORT_JOB = "slackReport";
export const DAILY_SESSION_CAP = 40;
export const HOURLY_LOOP_LIMIT = 20;
export const DAILY_POST_CAP = 30;
export const MAX_REPLIES_PER_SESSION = 3;
const REPLY_MAPPING_WAIT_MS = 5000;
const SESSION_WATCH_MS = 2000;
const SESSION_WATCH_MAX_MS = 20 * 60_000;

export interface SlackFrontOptions {
  /** The bot's `bots.json` `slack` entry; undefined: no front for that bot. */
  settingsOf: (bot: string) => SlackBotConfig | undefined;
  /** The effective owner of a bot (default: the loaded entry's, which already carries `overrides.owner`). */
  ownerOf?: (bot: string, manifestOwner: string) => string;
  /**
   * Whether the host filters Brain memories by who is asking (r4 N5: `knowledge.context` and `recall` return what the
   * owner's credential can read). Until it does, a non-empty `allow` is ignored: only the owner may talk to the bot.
   */
  memoryFilter?: boolean;
  /** The risk of each of a bot's own capabilities (default: the runtime's search over the host); a name missing here is not readable from chat. */
  capabilityRisks?: (context: BotHostContext, bot: LoadedHostedBot) => Promise<ReadonlyMap<string, readonly string[]>>;
  /** The host's own data for `/bot status`, `kpis`, `incidents`, `pause` and `resume`. */
  ports: (context: BotHostContext) => SlackCommandPorts;
  transport?: SlackTransport;
  connect?: (url: string) => SocketLike | Promise<SocketLike>;
  readFile?: (file: string) => string;
  /** Test knobs. */
  sleep?: (ms: number) => Promise<void>;
  watchMs?: number;
  backoffMs?: readonly number[];
}

type LoadedHostedBot = LoadedBot & { outDir: string; stateDir: string };

const sha = (...parts: string[]) => {
  const hash = createHash("sha256");
  for (const part of parts) hash.update(part).update("\u0000");
  return hash.digest("hex");
};

/** The event a Slack message becomes: `bot.<id>.slack`. */
export const slackEventType = (bot: string) => `bot.${bot}.slack`;

function readToken(file: string, read: (file: string) => string): string {
  const stat = fs.statSync(file);
  if ((stat.mode & 0o077) !== 0) throw new Error(`${file} must be mode 600`);
  const value = read(file).trim();
  if (!value) throw new Error(`${file} is empty`);
  return value;
}

/** One bot's Slack front: its app's socket, sender, host store, channel and ingress. */
export class BotSlackFront {
  readonly store: HostSlackStore;
  /** Built in `init`, once the tokens are read. */
  sender!: SlackSender;
  /** The bot's desk route (wrapped by `wrapDeskRoute`); a click on a desk button answers through it. */
  route: SlackMirrorRoute | undefined;
  private api!: SlackApi;
  private access!: SenderAccess;
  private socket: SocketModeClient | undefined;
  private botUserId = "";
  private ownerUserId: string | undefined;
  private channelId: string | undefined;
  private readonly activeThreads = new Map<string, string>();
  private readonly handle: string;
  private stopped = false;

  constructor(
    private readonly bot: LoadedHostedBot,
    private readonly settings: SlackBotConfig,
    private readonly context: BotHostContext,
    private readonly options: SlackFrontOptions,
    private readonly ports: SlackCommandPorts,
  ) {
    this.store = new HostSlackStore(context.config.stateRoot, bot.entry.id, () => context.now());
    this.handle = bot.entry.identity?.handle ?? bot.entry.id;
  }

  get ready(): boolean {
    return this.channelId !== undefined;
  }

  private get name() {
    return this.bot.entry.identity?.displayName ?? this.bot.entry.id;
  }

  /** Emails besides the owner who may talk to the bot: none until the host filters memories (N5). */
  private allow(): readonly string[] {
    return this.options.memoryFilter ? (this.settings.allow ?? []) : [];
  }

  private owner(): string {
    return (this.options.ownerOf?.(this.bot.entry.id, this.bot.entry.owner) ?? this.bot.entry.owner).toLowerCase();
  }

  /** Reads the tokens, checks the app, bootstraps the channel and opens the socket. Throws (the plugin logs it) when the front can't run. */
  async init(): Promise<void> {
    const read = this.options.readFile ?? ((file: string) => fs.readFileSync(file, "utf8"));
    const botToken = readToken(this.settings.botTokenFile, read);
    const appToken = readToken(this.settings.appTokenFile, read);
    this.api = new SlackApi({ botToken, appToken, ...(this.options.transport ? { transport: this.options.transport } : {}), ...(this.options.sleep ? { sleep: this.options.sleep } : {}) });
    this.sender = new SlackSender(this.api, this.store);

    const auth = await this.api.call<{ team_id: string; user_id: string; bot_id?: string }>("auth.test");
    this.botUserId = auth.user_id;
    const expected = this.bot.entry.identity?.slack?.appId;
    if (auth.bot_id) {
      const info = await this.api.call<{ bot?: { app_id?: string } }>("bots.info", { bot: auth.bot_id });
      if (info.bot?.app_id !== expected) {
        await this.context.gap(this.bot.entry.id, `The Slack token of ${this.name} belongs to app ${String(info.bot?.app_id)}, but the manifest says ${String(expected)}; the Slack front stays off.`);
        throw new Error(`Slack app id mismatch for ${this.bot.entry.id}`);
      }
    }
    this.access = new SenderAccess({ api: this.api, teamId: auth.team_id, owner: () => this.owner(), allow: () => this.allow() });

    try {
      const owner = await this.api.call<{ user?: { id?: string } }>("users.lookupByEmail", { email: this.owner() });
      this.ownerUserId = owner.user?.id;
    } catch (error) {
      this.context.log(`slack ${this.bot.entry.id}: owner ${this.owner()} not found in Slack (${error instanceof SlackError ? error.code : String(error)})`);
    }

    this.channelId = await bootstrapChannel({
      api: this.api,
      store: this.store,
      sender: this.sender,
      botUserId: this.botUserId,
      bot: this.bot.entry.id,
      displayName: this.name,
      ownerEmail: this.owner(),
      visibility: this.settings.channel ?? "private",
      log: (line) => this.context.log(`slack ${this.bot.entry.id}: ${line}`),
      gap: (text) => this.context.gap(this.bot.entry.id, text),
      now: () => this.context.now(),
    });

    this.socket = new SocketModeClient({
      api: this.api,
      log: (line) => this.context.log(`slack ${this.bot.entry.id}: ${line}`),
      handlers: {
        onEventsApi: (payload) => this.onEvent(payload),
        onSlashCommand: (payload) => this.onSlash(payload),
        onInteractive: (payload) => this.onInteractive(payload),
      },
      ...(this.options.connect ? { connect: this.options.connect } : {}),
      ...(this.options.backoffMs ? { backoffMs: this.options.backoffMs } : {}),
      ...(this.options.sleep ? { sleep: this.options.sleep } : {}),
    });
    await this.socket.start();
  }

  stop(): void {
    this.stopped = true;
    this.socket?.stop();
  }

  // ---- posting ------------------------------------------------------------------------------------------------

  async postToChannel(text: string, origin: "host" | "model", blocks?: unknown[]): Promise<{ channel?: string; ts?: string }> {
    return this.sender.send(this.sender.channel(), text, { origin, ...(blocks ? { blocks } : {}) });
  }

  /** The channel post of a `work` session: capped at 30 a day, the host's own posts don't count (v3 §3.5). */
  async channelPost(text: string): Promise<void> {
    if (!this.ready) throw new Error("This bot has no usable Slack channel.");
    const counters = this.store.counters();
    if (counters.posts >= DAILY_POST_CAP) {
      if (!counters.pausedNoticeSent) {
        this.store.markPausedNotice();
        await this.postToChannel("Posts from the bot's sessions are paused until tomorrow (the daily limit was reached).", "host").catch(() => undefined);
      }
      throw new Error(`channel.post is at today's limit of ${DAILY_POST_CAP}.`);
    }
    await this.postToChannel(text, "model");
    this.store.bump("posts");
  }

  /** The reply of a `chat` session: to the thread or DM it came from (or the slash command's response_url), at most 3 times. */
  async reply(sessionId: string, text: string): Promise<void> {
    let record = this.store.session(sessionId);
    const sleep = this.options.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
    // The event's session is recorded just after `emit` returns, so a very fast reply waits briefly for the mapping.
    for (let attempt = 0; !record && attempt < REPLY_MAPPING_WAIT_MS / 250; attempt += 1) {
      await sleep(250);
      record = this.store.session(sessionId);
    }
    if (!record) throw new Error("Only a session started from a Slack message can reply.");
    if (record.replies >= MAX_REPLIES_PER_SESSION) throw new Error(`A session replies at most ${MAX_REPLIES_PER_SESSION} times.`);
    const event = this.store.event(record.eventId);
    if (!event) throw new Error("The Slack message of this session is no longer recorded.");
    await this.sender.send(this.destinationOf(record.eventId, event), text, { origin: "model" });
    this.store.bumpReplies(sessionId);
  }

  private destinationOf(eventId: string, event: EventRecord): Destination {
    return event.kind === "ask" ? this.sender.eventResponse(eventId) : this.sender.eventReply(eventId);
  }

  /** The owner's mention for a desk question; empty when the owner isn't in Slack. */
  private mention(): string {
    return this.ownerUserId ? `<@${this.ownerUserId}> ` : "";
  }

  async mirror(entry: DecisionEntry): Promise<boolean> {
    if (!this.ready) return false;
    const label = entry.kind === "question" ? "Question" : entry.kind === "gap" ? "Gap" : "Decision";
    const headline = `${entry.kind === "question" ? this.mention() : ""}*${label}:* ${escapeForSlack(entry.text)}${entry.defaultTaken ? `\n_Default taken:_ ${escapeForSlack(entry.defaultTaken)}` : ""}`;
    await this.sender.send(this.sender.channel(), headline.slice(0, 2900), { origin: "host", blocks: deskBlocks(entry, headline.slice(0, 2900)) });
    return true;
  }

  /** The daily report: the host's own status and KPI lines, no model. */
  async postReport(): Promise<void> {
    if (!this.ready) return;
    const status = await this.ports.status(this.bot.entry.id);
    const kpis = await this.ports.kpis(this.bot.entry.id);
    await this.postToChannel(`*${this.name} daily report*\n${status}\n${kpis}`.slice(0, 2900), "host");
  }

  // ---- ingress ------------------------------------------------------------------------------------------------

  /** An Events API payload. Only `app_mention` and a person's DM start anything; anything with a `bot_id` or a `subtype` is ignored. */
  async onEvent(payload: Record<string, any>): Promise<void> {
    if (this.stopped) return;
    const event = payload.event as Record<string, any> | undefined;
    if (!event || typeof event !== "object") return;
    const kind: SlackEventKind | undefined = event.type === "app_mention" ? "mention" : event.type === "message" && event.channel_type === "im" ? "dm" : undefined;
    if (!kind) return;
    if (event.bot_id || event.subtype || typeof event.user !== "string" || event.user === this.botUserId) return;
    const eventId = `${this.bot.entry.id}-${String(payload.event_id ?? `${event.channel}-${event.ts}`)}`;
    if (this.store.hasEvent(eventId)) return;
    const threadTs = typeof event.thread_ts === "string" ? event.thread_ts : kind === "mention" ? String(event.ts) : undefined;
    await this.intake(eventId, kind, {
      channel: String(event.channel),
      user: event.user,
      text: String(event.text ?? ""),
      ...(threadTs ? { threadTs } : {}),
    });
  }

  async onSlash(payload: Record<string, any>): Promise<void> {
    if (this.stopped) return;
    if (payload.command !== `/${this.handle}`) return;
    const user = String(payload.user_id ?? "");
    const channel = String(payload.channel_id ?? "");
    const responseUrl = typeof payload.response_url === "string" ? payload.response_url : undefined;
    const eventId = `${this.bot.entry.id}-slash-${String(payload.trigger_id ?? Date.now())}`;
    if (!user || !responseUrl) return;
    const verdict = await this.access.check(user);
    this.store.putEvent(eventId, { kind: "ask", channel, user, email: verdict.ok ? verdict.email : (verdict.email ?? ""), isOwner: verdict.ok && verdict.isOwner, responseUrl, at: this.context.now().toISOString() });
    const respond = (text: string) => this.sender.send(this.sender.eventResponse(eventId), text, { origin: "host" }).catch((error: unknown) => this.context.log(`slack ${this.bot.entry.id}: answer failed (${error instanceof Error ? error.message : String(error)})`));
    if (!verdict.ok) {
      await respond(REFUSAL_TEXT);
      return;
    }
    const result = await runCommand(parseCommand(String(payload.text ?? "")), { bot: this.bot.entry.id, handle: this.handle, senderEmail: verdict.email, isOwner: verdict.isOwner }, this.ports);
    if ("refused" in result) {
      await respond(result.refused);
      return;
    }
    if ("text" in result) {
      await respond(result.text.slice(0, 2900));
      return;
    }
    await this.intake(eventId, "ask", { channel, user, text: result.ask, responseUrl, known: verdict });
  }

  /** A button click on a desk question, owner only. */
  async onInteractive(payload: Record<string, any>): Promise<void> {
    if (this.stopped || payload.type !== "block_actions") return;
    const action = (payload.actions as Record<string, any>[] | undefined)?.[0];
    const parsed = typeof action?.action_id === "string" ? parseDeskAction(action.action_id) : undefined;
    const user = String(payload.user?.id ?? "");
    if (!parsed || !user) return;
    const verdict = await this.access.check(user);
    const channel = String(payload.channel?.id ?? "");
    const ts = String(payload.message?.ts ?? "");
    const route = this.route;
    if (!verdict.ok || !verdict.isOwner) {
      await this.api.call("chat.postEphemeral", { channel, user, text: "Only the owner can answer this question." }).catch(() => undefined);
      return;
    }
    if (!route) return;
    const answered = await route.answer(parsed.entryId, parsed.index, verdict.email);
    const entry = this.context.host.decisions.get(parsed.entryId);
    const title = entry?.options?.[parsed.index]?.title ?? `option ${parsed.index}`;
    if (answered.accepted && channel && ts) {
      await this.sender.update(channel, ts, `${verdict.email} chose ${title}`).catch((error: unknown) => this.context.log(`slack ${this.bot.entry.id}: edit failed (${error instanceof Error ? error.message : String(error)})`));
    } else if (!answered.accepted) {
      await this.api.call("chat.postEphemeral", { channel, user, text: answered.error ?? "That question can't be answered now." }).catch(() => undefined);
    }
  }

  private async intake(
    eventId: string,
    kind: SlackEventKind,
    input: { channel: string; user: string; text: string; threadTs?: string; responseUrl?: string; known?: Extract<SenderVerdict, { ok: true }> },
  ): Promise<void> {
    const verdict = input.known ?? (await this.access.check(input.user));
    const record: EventRecord = {
      kind,
      channel: input.channel,
      ...(input.threadTs ? { threadTs: input.threadTs } : {}),
      user: input.user,
      email: verdict.ok ? verdict.email : (verdict.email ?? ""),
      isOwner: verdict.ok && verdict.isOwner,
      ...(input.responseUrl ? { responseUrl: input.responseUrl } : {}),
      at: this.context.now().toISOString(),
    };
    if (!this.store.hasEvent(eventId)) this.store.putEvent(eventId, record);
    const tell = (text: string) => {
      const destination = this.destinationOf(eventId, record);
      // A refusal in a channel is visible only to the sender; in a DM or a slash response it is already private.
      return this.sender
        .send(destination, text, { origin: "host", ...(kind === "mention" ? { ephemeralTo: input.user } : {}) })
        .catch((error: unknown) => this.context.log(`slack ${this.bot.entry.id}: notice failed (${error instanceof SlackSendError ? error.code : String(error)})`));
    };
    if (!verdict.ok) {
      await tell(REFUSAL_TEXT);
      return;
    }
    if (this.context.isPaused(this.bot.entry.id)) {
      await tell(`${this.name} is paused.`);
      return;
    }
    const threadKey = `${input.channel}:${input.threadTs ?? input.user}`;
    if (this.activeThreads.has(threadKey)) {
      await tell("Still on your last message.");
      return;
    }
    if (this.store.counters().sessions >= DAILY_SESSION_CAP) {
      await tell(`${this.name} is at today's limit.`);
      return;
    }
    if (this.store.recordStart() > HOURLY_LOOP_LIMIT) {
      this.socket?.stop();
      await this.context.gap(this.bot.entry.id, `More than ${HOURLY_LOOP_LIMIT} Slack sessions started within an hour; the Slack front of ${this.name} is stopped until the host restarts.`);
      await tell(`${this.name} is paused for now: too many requests in an hour.`);
      return;
    }
    this.store.bump("sessions");

    let thread: { name: string; text: string }[] = [];
    if (input.threadTs) {
      try {
        const replies = await this.api.call<{ messages?: Record<string, any>[] }>("conversations.replies", { channel: input.channel, ts: input.threadTs, limit: 10 });
        thread = (replies.messages ?? []).map((message) => ({ name: message.bot_id ? "bot" : String(message.user ?? "someone"), text: String(message.text ?? "") }));
      } catch (error) {
        this.context.log(`slack ${this.bot.entry.id}: no thread context (${error instanceof SlackError ? error.code : String(error)})`);
      }
    }
    const payload = buildSlackPayload({
      eventId,
      kind,
      senderEmail: verdict.email,
      isOwner: verdict.isOwner,
      channel: input.channel,
      ...(input.threadTs ? { threadTs: input.threadTs } : {}),
      senderName: verdict.name,
      channelName: kind === "dm" ? "DM" : input.channel === this.channelId ? `#bot-${this.bot.entry.id}` : input.channel,
      message: input.text,
      thread,
    });
    const started = await this.context.host.automations.emit(slackEventType(this.bot.entry.id), payload as unknown as Record<string, unknown>);
    for (const { sessionId } of started) {
      this.store.putSession(sessionId, eventId);
      this.activeThreads.set(threadKey, sessionId);
      void this.watch(sessionId, eventId, record, threadKey);
    }
    if (started.length === 0) {
      await tell(`${this.name} could not start a session for this (is the bot paused or its Slack agent missing?).`);
    }
  }

  /** When a session ends: free its thread and, if it never replied, say so (the front's "no reply" line). */
  private async watch(sessionId: string, eventId: string, record: EventRecord, threadKey: string): Promise<void> {
    const sleep = this.options.sleep ?? ((ms: number) => new Promise((resolve) => setTimeout(resolve, ms)));
    const step = this.options.watchMs ?? SESSION_WATCH_MS;
    const limit = Date.now() + SESSION_WATCH_MAX_MS;
    let state = this.context.session(sessionId)?.state ?? "running";
    while (state === "running" && Date.now() < limit && !this.stopped) {
      await sleep(step);
      state = this.context.session(sessionId)?.state ?? "failed";
    }
    if (this.activeThreads.get(threadKey) === sessionId) this.activeThreads.delete(threadKey);
    if (this.stopped) return;
    if ((this.store.session(sessionId)?.replies ?? 0) === 0) {
      const outcome = state === "running" ? "timed out" : state;
      await this.sender
        .send(this.destinationOf(eventId, record), `I couldn't answer this (run \`${sessionId}\`, ${outcome}).`, { origin: "host" })
        .catch((error: unknown) => this.context.log(`slack ${this.bot.entry.id}: no-reply notice failed (${error instanceof Error ? error.message : String(error)})`));
    }
  }
}

/**
 * Each capability the runtime lists with the risk of its permissions. A bot's `chat` session may call only its own
 * capabilities whose every permission is `low`; a package marks anything that writes state, emits events or costs
 * money `medium` or higher.
 */
export async function runtimeCapabilityRisks(context: BotHostContext): Promise<Map<string, string[]>> {
  const found = (await context.host.search("", 500)) as { matches?: { capability?: unknown }[]; discoveries?: { entry?: unknown }[] };
  const candidates = [...(found.matches ?? []).map((match) => match.capability), ...(found.discoveries ?? []).map((item) => item.entry)];
  const risks = new Map<string, string[]>();
  for (const candidate of candidates) {
    const descriptor = candidate as { name?: unknown; permissions?: unknown; metadata?: { permissions?: unknown } } | undefined;
    const permissions = descriptor?.permissions ?? descriptor?.metadata?.permissions;
    if (typeof descriptor?.name !== "string" || !Array.isArray(permissions)) continue;
    risks.set(descriptor.name, permissions.map((permission) => String((permission as { risk?: unknown }).risk ?? "unknown")));
  }
  return risks;
}

const CHAT_LINE = "You answer one Slack message. Reply only with marshal.bots.slack.reply (at most 3 replies); you keep no memory and post nowhere else.";
const WORK_LINE = "Your one outward act is posting incident lines to your own channel with marshal.bots.channel.post; you never open a PR or write to production.";

const TEXT_INPUT = {
  type: "object",
  additionalProperties: false,
  required: ["text"],
  properties: { text: { type: "string", minLength: 1, maxLength: 3000 } },
};
const POSTED_OUTPUT = {
  type: "object",
  additionalProperties: false,
  required: ["success"],
  properties: { success: { type: "boolean" }, error: { type: "string" }, posted: { type: "boolean" } },
};

export type SlackFrontPlugin = BotHostPlugin & {
  /** Wraps a bot's desk route with the Slack mirror (the route keeps its id). */
  wrapDeskRoute(bot: string, inner: PersonRoute, log?: (line: string) => void): PersonRoute;
  readonly fronts: ReadonlyMap<string, BotSlackFront>;
};

/** The Slack front as a bot-host plugin (v3 §6, lane S). A bot gets a front only when it has both `identity.slack` and settings. */
export function slackFrontPlugin(options: SlackFrontOptions): SlackFrontPlugin {
  const fronts = new Map<string, BotSlackFront>();
  const routes = new Map<string, SlackMirrorRoute>();
  /** The names of each Slack bot's own capabilities a `chat` session may call (read at start; none before). */
  const chatCapabilities = new Map<string, readonly string[]>();
  const enabledFor = (bot: LoadedBot) => bot.entry.identity?.slack !== undefined && options.settingsOf(bot.entry.id) !== undefined;

  const frontOf = (bot: string | undefined) => {
    const front = bot ? fronts.get(bot) : undefined;
    if (!front) throw new Error("Slack is not connected for this bot.");
    return front;
  };

  const operations: Record<string, BotOperation> = {
    "marshal.bots.slack.reply": {
      title: "Reply in Slack",
      description: "Answers the Slack message this session was started from: in its thread, its DM, or privately to the person who ran the slash command. The destination is fixed by the host. At most 3 replies a session, 3,000 characters each; text that looks like a credential is refused.",
      caller: "bot",
      risk: "low",
      roles: ["chat"],
      input: TEXT_INPUT,
      output: POSTED_OUTPUT,
      async run(call) {
        if (Object.keys(call.input).some((key) => key !== "text") || typeof call.input.text !== "string") throw new Error("slack.reply takes only {text}.");
        if (!call.sessionId) throw new Error("slack.reply needs a calling session.");
        await frontOf(call.bot).reply(call.sessionId, call.input.text);
        return { posted: true };
      },
    },
    "marshal.bots.channel.post": {
      title: "Post to the bot's channel",
      description: "Posts one message to the bot's own Slack channel (incident lines, reports). The channel is fixed by the host. 30 posts a day a bot, 3,000 characters each; text that looks like a credential is refused.",
      caller: "bot",
      risk: "medium",
      roles: ["work"],
      input: TEXT_INPUT,
      output: POSTED_OUTPUT,
      async run(call) {
        if (Object.keys(call.input).some((key) => key !== "text") || typeof call.input.text !== "string") throw new Error("channel.post takes only {text}.");
        await frontOf(call.bot).channelPost(call.input.text);
        return { posted: true };
      },
    },
  };

  return {
    id: "slack-front",
    fronts,
    operations,
    toolRules: {
      "marshal.bots.slack.reply": { roles: ["chat"] },
      "marshal.bots.channel.post": { roles: ["work"] },
    },
    reservedStatePrefixes: ["host/", "slack/"],
    roleCapabilities: (bot, role) => (role === "chat" ? (chatCapabilities.get(bot.entry.id) ?? []) : []),
    promptLines: (bot, role) => (!enabledFor(bot) ? [] : role === "chat" ? [CHAT_LINE] : role === "work" ? [WORK_LINE] : []),
    units(bot: LoadedBot, enabled: boolean): PluginUnit[] {
      if (!enabledFor(bot)) return [];
      const slack = bot.entry.identity!.slack!;
      const name = bot.entry.identity?.displayName ?? bot.entry.id;
      return [
        {
          source: "slack",
          triggerIndex: 0,
          signature: sha("slack", slack.appId, slack.agent, bot.version),
          role: "chat",
          input: { name: `${name} Slack`, extension: { id: bot.identity, agent: slack.agent }, triggerType: "event", event: slackEventType(bot.entry.id), enabled },
        },
        {
          source: "slackReport",
          triggerIndex: 0,
          signature: sha("slackReport", bot.version),
          role: "work",
          input: { name: `${name} Slack report`, job: { id: SLACK_REPORT_JOB, input: { bot: bot.entry.id } }, triggerType: "schedule", schedule: "0 6 * * *", timezone: "UTC", enabled } as PluginUnit["input"],
        },
      ];
    },
    jobs: {
      [SLACK_REPORT_JOB]: async (request) => {
        const bot = String(request.automation.job?.input?.bot ?? "");
        await fronts.get(bot)?.postReport();
      },
    },
    wrapDeskRoute(bot, inner, log) {
      const route = new SlackMirrorRoute(inner, () => fronts.get(bot), log);
      routes.set(bot, route);
      return route;
    },
    async start(context) {
      const ports = options.ports(context);
      for (const bot of context.bots.values()) {
        if (!enabledFor(bot)) continue;
        const settings = options.settingsOf(bot.entry.id)!;
        if (!options.memoryFilter && settings.allow?.length) {
          await context.gap(bot.entry.id, `slack.${bot.entry.id}.allow lists ${settings.allow.length} address(es), but the host does not yet filter Brain memories by who asks (r4 N5); only the owner may talk to the bot until it does.`);
        }
        try {
          const risks = await (options.capabilityRisks ?? runtimeCapabilityRisks)(context, bot);
          chatCapabilities.set(
            bot.entry.id,
            (context.host.extensions.find((extension) => extension.identity === bot.identity)?.capabilities ?? []).filter((name) => {
              const own = risks.get(name);
              return own !== undefined && own.length > 0 && own.every((risk) => risk === "low");
            }),
          );
        } catch (error) {
          chatCapabilities.set(bot.entry.id, []);
          await context.gap(bot.entry.id, `The Slack chat agent of ${bot.entry.identity?.displayName ?? bot.entry.id} has no capabilities of its own (could not read their risk: ${error instanceof Error ? error.message : String(error)}).`);
        }
        const front = new BotSlackFront(bot, settings, context, options, ports);
        front.route = routes.get(bot.entry.id);
        try {
          await front.init();
          fronts.set(bot.entry.id, front);
        } catch (error) {
          front.stop();
          context.log(`slack ${bot.entry.id}: front is off (${error instanceof Error ? error.message : String(error)})`);
          await context.gap(bot.entry.id, `The Slack front of ${bot.entry.identity?.displayName ?? bot.entry.id} did not start: ${error instanceof Error ? error.message : String(error)}`);
        }
      }
    },
    async stop() {
      for (const front of fronts.values()) front.stop();
      fronts.clear();
    },
  };
}
