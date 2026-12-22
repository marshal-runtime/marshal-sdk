import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";

import type { PersonRoute, DecisionEntry } from "../../../decisions.js";
import { SlackApi, SlackError, type SlackTransport } from "./api.js";
import { SenderAccess, refusalText, type SenderVerdict } from "./access.js";
import { bootstrapChannel } from "./channel.js";
import { parseCommand, runCommand, type SlackCommandPorts } from "./commands.js";
import { SlackMirrorRoute, deskBlocks, parseDeskAction } from "./desk-route.js";
import { ConversationSessions, keyOfEvent } from "./conversations.js";
import { NotebookStore, readPerson } from "../notebook-store.js";
import { FileBotStore } from "../file-bot-store.js";
import { notebookViewFor, renderNotebook } from "../../core/notebook.js";
import { replyCapOf } from "../../core/charter-roles.js";
import { sdkBotRoot } from "../../core/bot-store.js";
import { buildSlackPayload, MAX_THREAD_MESSAGES } from "./envelope.js";
import { SlackSender, SlackSendError, escapeForSlack, sliceEscaped, type Destination } from "./sender.js";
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

/** The owner's click on a proposal card, handled by the host (DESIGN-v4 §9). */
export interface ProposalPort {
  click(bot: string, proposalId: string, action: "apply" | "decline", digest: string, clickerEmail: string): Promise<{ ok: boolean; line: string }>;
}

/** `prop:<proposalId>:<apply|decline>:<digest prefix>` back into its parts. */
export function parseProposalAction(actionId: string): { proposalId: string; action: "apply" | "decline"; digest: string } | undefined {
  const match = /^prop:([a-f0-9]{16,64}):(apply|decline):([a-f0-9]{8,64})$/.exec(actionId);
  return match ? { proposalId: match[1]!, action: match[2] as "apply" | "decline", digest: match[3]! } : undefined;
}

/** Slack blocks for a proposal card: the text and two buttons. */
export function proposalBlocks(text: string, proposalId: string, digest: string, labels: { apply: string; decline: string } = { apply: "Apply", decline: "Not yet" }): unknown[] {
  return [
    { type: "section", text: { type: "mrkdwn", text } },
    {
      type: "actions",
      block_id: `prop:${proposalId}`.slice(0, 255),
      elements: [
        { type: "button", style: "primary", text: { type: "plain_text", text: labels.apply }, action_id: `prop:${proposalId}:apply:${digest.slice(0, 16)}`, value: "apply" },
        { type: "button", text: { type: "plain_text", text: labels.decline }, action_id: `prop:${proposalId}:decline:${digest.slice(0, 16)}`, value: "decline" },
      ],
    },
  ];
}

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
  /** The risk of each named capability (default: the runtime's search over the host); a name missing here is not readable from chat. */
  capabilityRisks?: (context: BotHostContext, names: readonly string[]) => Promise<ReadonlyMap<string, readonly string[]>>;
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
  /** v4 charter bots: one composer session per conversation (M1); undefined for v3 package bots, which start a session per message. */
  readonly conversations: ConversationSessions | undefined;
  /** v4 charter bots: the host's notebook files. */
  readonly notebook: NotebookStore | undefined;
  /** v4: the owner's clicks on a proposal card (Apply, Not yet); set by the bot tools plugin. The host handles the write, never a session. */
  proposalPort: ProposalPort | undefined;
  /** Event ids being taken in: a redelivery arriving before the first is recorded must not start a second session. */
  private readonly inFlight = new Set<string>();
  /** Work that checks a counter and then acts, one at a time per key, so concurrent calls can't all pass the check. */
  private readonly chains = new Map<string, Promise<unknown>>();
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
    this.notebook = bot.identity === "charter" ? new NotebookStore(sdkBotRoot(context.config.stateRoot, bot.entry.id), () => context.now()) : undefined;
    this.conversations = bot.identity === "charter" ? new ConversationSessions(path.join(context.config.stateRoot, "bots", bot.entry.id, "host", "conversations")) : undefined;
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

  private serialize<T>(key: string, work: () => Promise<T>): Promise<T> {
    const next = (this.chains.get(key) ?? Promise.resolve()).catch(() => undefined).then(work);
    this.chains.set(key, next);
    const clear = () => {
      if (this.chains.get(key) === next) this.chains.delete(key);
    };
    next.then(clear, clear);
    return next;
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
    this.store.prune();

    const auth = await this.api.call<{ team_id: string; user_id: string; bot_id?: string }>("auth.test");
    this.botUserId = auth.user_id;
    const expected = this.bot.entry.identity?.slack?.appId;
    // Fail closed: a token that is not a bot token (a user token has no bot_id) or a manifest with no app id can't prove it is the bot's own app.
    if (!auth.bot_id || !expected) {
      await this.context.gap(this.bot.entry.id, `The Slack token of ${this.name} is not a bot token (auth.test has no bot_id) or the manifest names no Slack app id; the Slack front stays off.`);
      throw new Error(`Slack app cannot be verified for ${this.bot.entry.id}`);
    }
    const info = await this.api.call<{ bot?: { app_id?: string } }>("bots.info", { bot: auth.bot_id });
    if (info.bot?.app_id !== expected) {
      await this.context.gap(this.bot.entry.id, `The Slack token of ${this.name} belongs to app ${String(info.bot?.app_id)}, but the manifest says ${expected}; the Slack front stays off.`);
      throw new Error(`Slack app id mismatch for ${this.bot.entry.id}`);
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

  /** A host-written card in the bot's channel (proposal cards, one-line updates). */
  postCard(text: string, blocks?: unknown[]): Promise<{ channel?: string; ts?: string }> {
    return this.postToChannel(text, "host", blocks);
  }

  /** A reply in the thread of a card (the full text of a long proposal). */
  async postCardThread(card: { channel?: string; ts?: string }, text: string): Promise<void> {
    if (!card.channel || !card.ts) return;
    await this.api.call("chat.postMessage", { channel: card.channel, thread_ts: card.ts, text: sliceEscaped(escapeForSlack(text), 2900) }).catch(() => undefined);
  }

  /** A thread reply whose text is already escaped and at most 2,900 characters: nothing is cut and a failure is the caller's to handle. */
  async postCardThreadEscaped(card: { channel?: string; ts?: string }, escaped: string): Promise<void> {
    if (!card.channel || !card.ts) throw new Error("The card has no place to reply to.");
    await this.api.call("chat.postMessage", { channel: card.channel, thread_ts: card.ts, text: escaped });
  }

  /** Takes the buttons off a card that could not be completed, and says why. */
  async disableCard(card: { channel?: string; ts?: string }, note: string): Promise<void> {
    if (!card.channel || !card.ts) return;
    await this.api.call("chat.update", { channel: card.channel, ts: card.ts, text: escapeForSlack(note), blocks: [] }).catch(() => undefined);
  }

  /** The session holding a conversation key, if it is still alive. */
  sessionOf(key: string): string | undefined {
    const held = this.conversations?.get(key);
    const state = held ? this.context.session(held.sessionId)?.state : undefined;
    return held && state !== undefined && state !== "failed" ? held.sessionId : undefined;
  }

  /**
   * Delivers a result (a worker's or a flagged routine's) to a composer session as a queued turn. That turn is not a live
   * owner turn (n5), so `live` goes false until the next Slack message. False when no such session exists.
   */
  deliverResult(sessionId: string, text: string): boolean {
    const held = this.conversations?.ofSession(sessionId);
    if (!held) return false;
    try {
      this.context.host.agents.send(sessionId, text, "queue");
    } catch {
      return false;
    }
    // n5: from here until the session next goes idle a result turn is queued or running in it. Whatever the owner writes meanwhile
    // runs after it, so the session is not in a live owner turn until that turn has ended.
    this.resultInFlight.add(sessionId);
    this.conversations!.set(held.key, { ...held.row, live: false });
    return true;
  }

  /** Sessions with a result turn queued or running (not an owner Slack turn). Cleared by `turnEnded`. */
  private readonly resultInFlight = new Set<string>();

  /** The host saw this session go idle: the result turn (if any) is over. */
  turnEnded(sessionId: string): void {
    this.resultInFlight.delete(sessionId);
  }

  /** True only for a turn that came from the owner's own Slack message: the row says so and no result turn is in flight. */
  isLive(sessionId: string): boolean {
    return this.conversations?.ofSession(sessionId)?.row.live === true && !this.resultInFlight.has(sessionId);
  }

  /**
   * A flagged routine or worker result nobody asked for goes to the `channel` composer session (DESIGN-v4 §3, M5.2): the
   * session of that key when it is alive, otherwise a new one. A quiet result never comes here.
   */
  async wakeChannel(text: string): Promise<void> {
    if (!this.conversations || !this.channelId) return;
    // M5.1: a wake is a start of a session nobody asked for; with the breaker tripped it stays a ledger row (the routine's own run row).
    const gate = this.context.startsAllowed?.(this.bot.entry.id, false);
    if (gate && !gate.ok) {
      this.context.log(`slack ${this.bot.entry.id}: a flagged result did not wake the channel session (${gate.reason})`);
      return;
    }
    const existing = this.sessionOf("channel");
    if (existing && this.deliverResult(existing, text)) return;
    const at = this.context.now().toISOString();
    const eventId = `${this.bot.entry.id}-channel-${this.context.now().getTime()}`;
    this.store.putEvent(eventId, { kind: "mention", channel: this.channelId, user: this.ownerUserId ?? "", email: "", isOwner: false, at });
    const started = await this.context.host.automations.emit(slackEventType(this.bot.entry.id), { eventId, kind: "mention", task: text });
    for (const { sessionId } of started) {
      this.store.putSession(sessionId, eventId);
      this.conversations.set("channel", { sessionId, owner: false, live: false });
    }
    if (started.length === 0) this.context.log(`slack ${this.bot.entry.id}: no session for a flagged result (${at})`);
  }

  /** The reply cap of this bot: the charter's (changed by the owner's click), else `bots.json`'s, else 700. */
  replyCapNow(): number {
    let charterCap: number | undefined;
    try {
      charterCap = new FileBotStore(this.context.config.stateRoot).read(this.bot.entry.id)?.charter.replyMaxChars;
    } catch {
      charterCap = undefined;
    }
    return replyCapOf(charterCap ?? this.settings.replyMaxChars);
  }

  /** The channel post of a `work` session: capped at 30 a day, the host's own posts don't count (v3 §3.5). */
  channelPost(text: string): Promise<void> {
    return this.serialize("posts", () => this.channelPostNow(text));
  }

  private async channelPostNow(text: string): Promise<void> {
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
  reply(sessionId: string, text: string, ask?: string): Promise<void> {
    return this.serialize(`reply:${sessionId}`, () => this.replyNow(sessionId, text, ask));
  }

  private async replyNow(sessionId: string, text: string, ask?: string): Promise<void> {
    if (this.conversations) {
      const cap = this.replyCapNow();
      if ([...text].length > cap) throw new Error(`A reply is at most ${cap} characters: one point per message.`);
    }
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
    // n9: the host records the ask (one per person per day); a refused ask leaves the reply as sent.
    if (ask && this.conversations && this.notebook) {
      const held = this.conversations.ofSession(sessionId);
      if (held) this.notebook.recordAsk({ person: event.user, text: ask, key: held.key });
    }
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
    const headline = sliceEscaped(`${entry.kind === "question" ? this.mention() : ""}*${label}:* ${escapeForSlack(entry.text)}${entry.defaultTaken ? `\n_Default taken:_ ${escapeForSlack(entry.defaultTaken)}` : ""}`, 2900);
    await this.sender.send(this.sender.channel(), headline, { origin: "host", blocks: deskBlocks(entry, headline) });
    return true;
  }

  /** The daily report: the host's own status and KPI lines, no model. */
  async postReport(): Promise<void> {
    if (!this.ready) return;
    const status = await this.ports.status(this.bot.entry.id);
    const kpis = await this.ports.kpis(this.bot.entry.id);
    await this.postToChannel(sliceEscaped(`*${escapeForSlack(this.name)} daily report*\n${status}\n${kpis}`, 2900), "host");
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
    if (this.inFlight.has(eventId) || this.store.hasEvent(eventId)) return;
    this.inFlight.add(eventId);
    const threadTs = typeof event.thread_ts === "string" ? event.thread_ts : kind === "mention" ? String(event.ts) : undefined;
    try {
      await this.intake(eventId, kind, {
        channel: String(event.channel),
        user: event.user,
        text: String(event.text ?? ""),
        messageTs: String(event.ts),
        ...(threadTs ? { threadTs } : {}),
      });
    } finally {
      this.inFlight.delete(eventId);
    }
  }

  async onSlash(payload: Record<string, any>): Promise<void> {
    if (this.stopped) return;
    if (payload.command !== `/${this.handle}`) return;
    const user = String(payload.user_id ?? "");
    const channel = String(payload.channel_id ?? "");
    const responseUrl = typeof payload.response_url === "string" ? payload.response_url : undefined;
    const eventId = `${this.bot.entry.id}-slash-${String(payload.trigger_id ?? Date.now())}`;
    if (!user || !responseUrl) return;
    if (this.inFlight.has(eventId) || this.store.hasEvent(eventId)) return;
    this.inFlight.add(eventId);
    try {
      await this.slash(eventId, user, channel, responseUrl, String(payload.text ?? ""));
    } finally {
      this.inFlight.delete(eventId);
    }
  }

  private async slash(eventId: string, user: string, channel: string, responseUrl: string, text: string): Promise<void> {
    const verdict = await this.access.check(user);
    this.store.putEvent(eventId, { kind: "ask", channel, user, email: verdict.ok ? verdict.email : (verdict.email ?? ""), isOwner: verdict.ok && verdict.isOwner, responseUrl, at: this.context.now().toISOString() });
    const respond = (text: string) => this.sender.send(this.sender.eventResponse(eventId), text, { origin: "host" }).catch((error: unknown) => this.context.log(`slack ${this.bot.entry.id}: answer failed (${error instanceof Error ? error.message : String(error)})`));
    if (!verdict.ok) {
      await respond(refusalText(this.name));
      return;
    }
    const result = await runCommand(parseCommand(text), { bot: this.bot.entry.id, handle: this.handle, senderEmail: verdict.email, isOwner: verdict.isOwner }, this.ports);
    if ("refused" in result) {
      await respond(result.refused);
      return;
    }
    if ("text" in result) {
      await respond(sliceEscaped(result.text, 2900));
      return;
    }
    await this.intake(eventId, "ask", { channel, user, text: result.ask, responseUrl, known: verdict });
  }

  /** A button click on a desk question, owner only. */
  async onInteractive(payload: Record<string, any>): Promise<void> {
    if (this.stopped || payload.type !== "block_actions") return;
    const action = (payload.actions as Record<string, any>[] | undefined)?.[0];
    const proposalClick = typeof action?.action_id === "string" ? parseProposalAction(action.action_id) : undefined;
    if (proposalClick) return this.onProposalClick(payload, proposalClick);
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
      await this.sender.update(channel, ts, `${verdict.email} chose ${escapeForSlack(title)}`).catch((error: unknown) => this.context.log(`slack ${this.bot.entry.id}: edit failed (${error instanceof Error ? error.message : String(error)})`));
    } else if (!answered.accepted) {
      await this.api.call("chat.postEphemeral", { channel, user, text: answered.error ?? "That question can't be answered now." }).catch(() => undefined);
    }
  }

  /** A fresh notebook line for a resumed turn: the prompt is built at session start, so each queued message carries the current asks of its person (DM only) and the bot-level facts. */
  private notebookLine(user: string, key: string): string {
    if (!this.notebook) return "";
    const person = key === `dm:${user}` ? user : undefined;
    const notebook = `${renderNotebook(notebookViewFor(this.notebook.read(), person), 1_200)}\n\n`;
    // m6: this person's preferences ride along only in their own DM, fresh each turn (the prompt layer reads them once, at start).
    const preferences = person ? readPerson(sdkBotRoot(this.context.config.stateRoot, this.bot.entry.id), person)?.preferences : undefined;
    return preferences?.length ? `${notebook}Preferences this person asked for:\n${preferences.map((line) => `- ${line.replace(/\s+/g, " ").trim()}`).join("\n")}\n\n` : notebook;
  }

  /** A click on a proposal card: the clicker's verified Slack email must be the owner's; the write happens here, in the host. */
  private async onProposalClick(payload: Record<string, any>, click: { proposalId: string; action: "apply" | "decline"; digest: string }): Promise<void> {
    const user = String(payload.user?.id ?? "");
    const channel = String(payload.channel?.id ?? "");
    const ts = String(payload.message?.ts ?? "");
    if (!user || !this.proposalPort) return;
    const verdict = await this.access.check(user);
    if (!verdict.ok || !verdict.isOwner) {
      await this.api.call("chat.postEphemeral", { channel, user, text: "Only the owner can answer this card." }).catch(() => undefined);
      return;
    }
    const outcome = await this.proposalPort.click(this.bot.entry.id, click.proposalId, click.action, click.digest, verdict.email);
    if (channel && ts) await this.sender.update(channel, ts, escapeForSlack(outcome.line)).catch(() => undefined);
    if (outcome.ok && click.action === "apply") await this.postCard(escapeForSlack(outcome.line)).catch(() => undefined);
    if (!outcome.ok) await this.api.call("chat.postEphemeral", { channel, user, text: outcome.line }).catch(() => undefined);
  }

  private async intake(
    eventId: string,
    kind: SlackEventKind,
    input: { channel: string; user: string; text: string; threadTs?: string; messageTs?: string; responseUrl?: string; known?: Extract<SenderVerdict, { ok: true }> },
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
      // For a top-level mention it goes to the channel: Slack hides an ephemeral in a thread with no replies yet.
      return this.sender
        .send(destination, text, { origin: "host", ...(kind === "mention" ? { ephemeralTo: input.user, ...(input.threadTs === input.messageTs ? { unthreaded: true } : {}) } : {}) })
        .catch((error: unknown) => this.context.log(`slack ${this.bot.entry.id}: notice failed (${error instanceof SlackSendError ? error.code : String(error)})`));
    };
    if (!verdict.ok) {
      await tell(refusalText(this.name));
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
    const gate = this.context.startsAllowed?.(this.bot.entry.id, verdict.isOwner);
    if (gate && !gate.ok) {
      await tell(`${this.name} is holding new conversations for now (too many sessions started); its owner has been told.`);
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
    this.notebook?.answered(input.user);

    let thread: { name: string; text: string }[] = [];
    if (input.threadTs) {
      try {
        thread = await this.threadContext(input.channel, input.threadTs, input.messageTs);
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
    const conversation = this.conversations ? { key: keyOfEvent({ kind, user: input.user, channel: input.channel, ...(input.threadTs ? { threadTs: input.threadTs } : {}), ...(input.messageTs ? { messageTs: input.messageTs } : {}) }), owner: verdict.isOwner } : undefined;
    if (conversation && this.conversations) {
      const held = this.conversations.get(conversation.key);
      const state = held ? this.context.session(held.sessionId)?.state : undefined;
      if (held && state !== undefined && state !== "failed") {
        try {
          this.context.host.agents.send(held.sessionId, `${this.notebookLine(input.user, conversation.key)}${payload.task}`, "queue");
          // n10: once anyone but the owner has written into a conversation it is no longer only the owner's; the flag never returns to true.
          this.conversations.set(conversation.key, { sessionId: held.sessionId, owner: held.owner && conversation.owner, user: input.user, live: !this.resultInFlight.has(held.sessionId) });
          this.store.putSession(held.sessionId, eventId);
          this.activeThreads.set(threadKey, held.sessionId);
          void this.watch(held.sessionId, eventId, record, threadKey);
          return;
        } catch (error) {
          this.context.log(`slack ${this.bot.entry.id}: could not resume ${held.sessionId} (${error instanceof Error ? error.message : String(error)}); starting a new session`);
        }
      }
    }
    const priorHeld = conversation ? this.conversations?.get(conversation.key) : undefined;
    const started = await this.context.host.automations.emit(slackEventType(this.bot.entry.id), payload as unknown as Record<string, unknown>);
    for (const { sessionId } of started) {
      this.store.putSession(sessionId, eventId);
      this.activeThreads.set(threadKey, sessionId);
      // n10 on the fresh-session path too: a conversation whose earlier session failed was not only the owner's if anyone else spoke in it.
      if (conversation) this.conversations?.set(conversation.key, { sessionId, owner: (priorHeld?.owner ?? true) && conversation.owner, user: input.user, live: true });
      void this.watch(sessionId, eventId, record, threadKey);
    }
    if (started.length === 0) {
      await tell(`${this.name} could not start a session for this (is the bot paused or its Slack agent missing?).`);
    }
  }

  /**
   * The newest messages of a thread up to the one being answered (that one is its own block, so it is left out). Slack
   * returns a thread oldest first, so the pages are read to the end and only the tail is kept.
   */
  private async threadContext(channel: string, threadTs: string, messageTs: string | undefined): Promise<{ name: string; text: string }[]> {
    let tail: Record<string, any>[] = [];
    let cursor: string | undefined;
    for (let page = 0; page < 5; page += 1) {
      const replies = await this.api.call<{ messages?: Record<string, any>[]; response_metadata?: { next_cursor?: string } }>("conversations.replies", {
        channel,
        ts: threadTs,
        limit: 200,
        ...(messageTs ? { latest: messageTs, inclusive: true } : {}),
        ...(cursor ? { cursor } : {}),
      });
      tail = [...tail, ...(replies.messages ?? [])].slice(-(MAX_THREAD_MESSAGES + 1));
      cursor = replies.response_metadata?.next_cursor || undefined;
      if (!cursor) break;
    }
    return tail
      .filter((message) => !messageTs || message.ts !== messageTs)
      .slice(-MAX_THREAD_MESSAGES)
      .map((message) => ({ name: message.bot_id ? "bot" : String(message.user ?? "someone"), text: String(message.text ?? "") }));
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
 * The risk of each named capability's permissions, from the runtime's own catalog. A `chat` session may call only its
 * bot's own capabilities whose every permission is `low`; a package marks anything that writes state, emits events or
 * costs money `medium` or higher.
 */
export async function runtimeCapabilityRisks(context: BotHostContext, names: readonly string[]): Promise<Map<string, string[]>> {
  const wanted = new Set(names);
  const risks = new Map<string, string[]>();
  const take = (found: unknown) => {
    for (const match of (found as { matches?: { capability?: { name?: unknown; permissions?: unknown } }[] } | undefined)?.matches ?? []) {
      const capability = match.capability;
      if (typeof capability?.name !== "string" || !wanted.has(capability.name) || risks.has(capability.name) || !Array.isArray(capability.permissions)) continue;
      risks.set(capability.name, capability.permissions.map((permission) => String((permission as { risk?: unknown }).risk ?? "unknown")));
    }
  };
  // One read of the whole catalog (the kernel's search without a query), then an exact-name search for what it missed.
  take(await context.host.search("", 500).catch(() => undefined));
  for (const name of names) if (!risks.has(name)) take(await context.host.search(name, 50));
  return risks;
}

const COMPOSER_TASK = "A person wrote to you in Slack; the message is in the event. Answer with marshal.bots.slack.reply, one point per message. Later messages of this conversation arrive in this same session.";
const CHAT_LINE = "You answer one Slack message. Reply only with marshal.bots.slack.reply (at most 3 replies); you keep no memory and post nowhere else.";
const WORK_LINE = "In Slack you post incident lines to your own channel with marshal.bots.channel.post, and nothing else.";

const TEXT_INPUT = {
  type: "object",
  additionalProperties: false,
  required: ["text"],
  properties: { text: { type: "string", minLength: 1, maxLength: 3000 } },
};
const REPLY_INPUT = { ...TEXT_INPUT, properties: { ...TEXT_INPUT.properties, ask: { type: "string", minLength: 1, maxLength: 600 } } };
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
  /** v4: the conversation a charter composer session holds (its key and whether its latest sender is the owner). */
  conversationOf(sessionId: string | undefined): { key: string; owner: boolean; live: boolean; user?: string } | undefined;
};

/** The Slack front as a bot-host plugin (v3 §6, lane S). A bot gets a front only when it has both `identity.slack` and settings. */
export function slackFrontPlugin(options: SlackFrontOptions): SlackFrontPlugin {
  const fronts = new Map<string, BotSlackFront>();
  const routes = new Map<string, SlackMirrorRoute>();
  /** The names of each Slack bot's own capabilities a `chat` session may call (read at start; none before). */
  const chatCapabilities = new Map<string, { version: string; names: readonly string[] }>();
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
      charterRoles: ["composer"],
      input: REPLY_INPUT,
      output: POSTED_OUTPUT,
      async run(call) {
        if (Object.keys(call.input).some((key) => key !== "text" && key !== "ask") || typeof call.input.text !== "string") throw new Error("slack.reply takes only {text} and an optional {ask}.");
        if (call.input.ask !== undefined && (typeof call.input.ask !== "string" || !call.input.ask.trim() || call.input.ask.length > 600)) throw new Error("slack.reply's ask is a question of at most 600 characters.");
        if (!call.sessionId) throw new Error("slack.reply needs a calling session.");
        await frontOf(call.bot).reply(call.sessionId, call.input.text, call.input.ask as string | undefined);
        return { posted: true };
      },
    },
    "marshal.bots.channel.post": {
      title: "Post to the bot's channel",
      description: "Posts one message to the bot's own Slack channel (incident lines, reports). The channel is fixed by the host. 30 posts a day a bot, 3,000 characters each; text that looks like a credential is refused.",
      caller: "bot",
      risk: "medium",
      roles: ["work"],
      charterRoles: ["composer"],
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
    conversationOf(sessionId) {
      if (!sessionId) return undefined;
      for (const front of fronts.values()) {
        const held = front.conversations?.ofSession(sessionId);
        if (held) return { key: held.key, owner: held.row.owner, live: front.isLive(sessionId), ...(held.row.user ? { user: held.row.user } : {}) };
      }
      return undefined;
    },
    operations,
    reservedStatePrefixes: ["host/", "slack/"],
    // A list read for another version of the bot's package is not trusted (a capability may have become `medium`).
    roleCapabilities: (bot, role) => {
      const read = role === "chat" ? chatCapabilities.get(bot.entry.id) : undefined;
      return read && read.version === bot.version ? read.names : [];
    },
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
          role: bot.identity === "charter" ? "composer" : "chat",
          input:
            bot.identity === "charter"
              ? { name: `${name} Slack`, prompt: COMPOSER_TASK, triggerType: "event", event: slackEventType(bot.entry.id), enabled }
              : { name: `${name} Slack`, extension: { id: bot.identity, agent: slack.agent }, triggerType: "event", event: slackEventType(bot.entry.id), enabled },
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
          const names = context.host.extensions.find((extension) => extension.identity === bot.identity)?.capabilities ?? [];
          const risks = await (options.capabilityRisks ?? runtimeCapabilityRisks)(context, names);
          chatCapabilities.set(bot.entry.id, {
            version: bot.version,
            names: names.filter((name) => {
              const own = risks.get(name);
              return own !== undefined && own.length > 0 && own.every((risk) => risk === "low");
            }),
          });
          const unreadable = names.filter((name) => !risks.has(name));
          if (unreadable.length) {
            await context.gap(bot.entry.id, `The Slack chat agent of ${bot.entry.identity?.displayName ?? bot.entry.id} does not get ${unreadable.join(", ")}: their risk could not be read from the runtime's catalog.`);
          }
        } catch (error) {
          chatCapabilities.set(bot.entry.id, { version: bot.version, names: [] });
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
