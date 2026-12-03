import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import type { JobRequest } from "../../automations.js";
import type { DecisionEntry } from "../../decisions.js";
import { scopeString, type BrainDescribe } from "../../memory.js";
import type { SessionRecord } from "../../session-store.js";
import { botSliceScope } from "../core/memory-slice.js";
import type { BotHostContext, BotHostPlugin, BotOperation, PluginUnit } from "../host/plugins.js";
import type { LoadedBot } from "../host/reconcile.js";
import type { RunRow } from "../types.js";
import { applyForConsolidator, classify, consolidatorStore, deferredOf, listForConsolidator, pageBadGap, readSlice, recordConsolidation, skipReason, type RunRecord } from "./consolidate.js";
import { pollPromotions, settlePromotion, type Settled } from "./promotion.js";

/** The kit package's identity: its agent is every bot's consolidator. */
export const BOT_KIT_IDENTITY = "@marshal/bot-kit";
export const KIT_VERSION = "0.1.0";
export const KIT_JOBS = { consolidate: "bot.consolidate", promotion: "bot.promotion" } as const;
/** `bots.json` `consolidate.schedule` default: 02:30 UTC. */
export const DEFAULT_CONSOLIDATE_SCHEDULE = "30 2 * * *";
/** How often the host looks for answered promotion questions that no front handed over. */
export const PROMOTION_POLL_SCHEDULE = "*/10 * * * *";
/** The never-emitted event type of the manual-trigger automation that starts the consolidator (`runNow` fires it). */
export const KIT_EVENT = "bot.kit.consolidate";
/** The consolidator's own time limit (its agent profile, minutes) and what the job waits beyond it. */
const CONSOLIDATOR_TIMEOUT_MS = (12 + 3) * 60_000;
/** How long the record of a consolidator session nobody waits on is kept after it ends. */
const RUN_RECORD_GRACE_MS = 60_000;

/** The one prompt line the kit adds to a work session of a bot whose playbook is on (v3 §2.5, "The prompt layer"). */
export const PLAYBOOK_LINE = "Your playbook opens your memory block. To correct a rule, save an episode that cites its id.";

/** The kit package's folder: `extensions/bot-kit` beside the SDK's own package.json (from `src/` or `dist/src/`). */
export function botKitRoot(): string {
  let dir = path.dirname(fileURLToPath(import.meta.url));
  while (!fs.existsSync(path.join(dir, "package.json")) && path.dirname(dir) !== dir) dir = path.dirname(dir);
  return path.join(dir, "extensions", "bot-kit");
}

const sha = (...parts: string[]) => createHash("sha256").update(parts.join("\u0000")).digest("hex");
const json = (value: unknown): Record<string, unknown> => ({ type: "object", ...(value as object) });

const LIST_OUTPUT = json({
  additionalProperties: false,
  required: ["success"],
  properties: {
    success: { type: "boolean" },
    error: { type: "string" },
    patterns: { type: "array", items: { type: "object" } },
    legacy: { type: "array", items: { type: "object" } },
    episodes: { type: "array", items: { type: "object" } },
    deferred: { type: "number" },
    sourceHash: { type: "string" },
    previousPage: {},
  },
});
const PAGE_OUTPUT = json({
  additionalProperties: false,
  required: ["success"],
  properties: {
    success: { type: "boolean" },
    error: { type: "string" },
    playbook: { type: "boolean" },
    state: { type: "string", enum: ["none", "ok", "bad"] },
    problem: { type: "string" },
    id: { type: "string" },
    compiledAt: { type: "string" },
    ageDays: { type: "number" },
    rules: { type: "array", items: { type: "object" } },
  },
});
const RESTORE_OUTPUT = json({ additionalProperties: false, required: ["success"], properties: { success: { type: "boolean" }, error: { type: "string" }, id: { type: "string" }, version: { type: "number" } } });
const PLAYBOOK_OUTPUT = json({ additionalProperties: false, required: ["success"], properties: { success: { type: "boolean" }, error: { type: "string" }, bot: { type: "string" }, playbook: { type: "boolean" } } });
const BOT_NAME = { type: "string", minLength: 1, maxLength: 64 };
const APPLY_OUTPUT = json({
  additionalProperties: false,
  required: ["success"],
  properties: { success: { type: "boolean" }, error: { type: "string" }, applied: { type: "boolean" }, retry: { type: "boolean" }, diagnostics: { type: "array", items: { type: "string" } }, receipts: { type: "array", items: { type: "object" } }, pageWritten: { type: "boolean" }, pageNote: { type: "string" } },
});
const ID = { type: "string", minLength: 1, maxLength: 200 };
const PLAN_INPUT = json({
  additionalProperties: false,
  required: ["plan"],
  properties: {
    plan: {
      type: "object",
      additionalProperties: false,
      required: ["ops", "page"],
      properties: {
        ops: {
          type: "array",
          maxItems: 20,
          items: {
            oneOf: [
              { type: "object", required: ["op", "ids", "fact"], properties: { op: { const: "merge" }, ids: { type: "array", minItems: 2, maxItems: 10, items: ID }, fact: { type: "string", maxLength: 600 } } },
              { type: "object", required: ["op", "ids", "fact"], properties: { op: { const: "promote" }, ids: { type: "array", minItems: 2, maxItems: 10, items: ID }, fact: { type: "string", maxLength: 600 } } },
              { type: "object", required: ["op", "id", "newerId"], properties: { op: { const: "retire" }, id: ID, newerId: ID } },
              { type: "object", required: ["op", "patternId", "fact", "why"], properties: { op: { const: "proposeTeam" }, patternId: ID, fact: { type: "string", maxLength: 600 }, why: { type: "string", maxLength: 300 } } },
              { type: "object", required: ["op", "id"], properties: { op: { const: "rehome" }, id: ID } },
            ],
          },
        },
        page: {
          type: "object",
          additionalProperties: false,
          required: ["rules"],
          properties: {
            rules: {
              type: "array",
              items: { type: "object", additionalProperties: false, required: ["replaces", "text", "cites"], properties: { id: { type: "string", description: "Ignored: the host numbers rules; replaces keeps a rule's id." }, replaces: { type: ["string", "null"] }, text: { type: "string", maxLength: 300 }, cites: { type: "array", minItems: 1, items: ID } } },
            },
          },
        },
      },
    },
  },
});

/** The kit plugin and the call a front makes with the desk entry of an answered promotion question. */
export interface BotKitPlugin extends BotHostPlugin {
  /** Settles a promotion question's answer now (the Slack front's button); a poll settles the ones nobody hands over. */
  settlePromotion(entry: DecisionEntry): Promise<Settled>;
}

/**
 * The memory kit (v3 §2.4-§2.6): one nightly consolidation job per bot, the consolidator agent it starts, the two operations
 * that agent has (`memory.list`, `memory.apply`), and team promotion. Every Brain write goes through the bot's slice route in
 * the consolidator role.
 */
export function botKitPlugin(options: { schedule?: string; root?: string } = {}): BotKitPlugin {
  const schedule = options.schedule ?? DEFAULT_CONSOLIDATE_SCHEDULE;
  const root = options.root ?? botKitRoot();
  const runs = new Map<string, RunRecord>();
  const waiters = new Map<string, (state: "idle" | "failed") => void>();
  const told = new Set<string>();
  let current: BotHostContext | undefined;

  const describeOf = (context: BotHostContext): BrainDescribe => async (name) => {
    const found = (await context.host.search(name, 5, undefined, { name, detail: "full" })) as { matches?: { capability?: { name?: string; inputSchema?: { properties?: Record<string, unknown> } } }[] } | undefined;
    return found?.matches?.find((match) => match.capability?.name === name)?.capability;
  };
  const storeFor = (context: BotHostContext) => (bot: string) => consolidatorStore(context, bot, describeOf(context));
  const enabledFor = (bot: LoadedBot) => bot.entry.memory?.slice !== false && bot.entry.memory?.playbook !== false;
  /** One desk gap per bot and reason for the life of this host. */
  const gapOnce = async (context: BotHostContext, bot: string, reason: string, text: string) => {
    if (told.has(`${bot}:${reason}`)) return;
    told.add(`${bot}:${reason}`);
    await context.gap(bot, text);
  };

  /** `shape` is what makes the unit a different one (its schedule, its target); `enabled` is not part of it, or a pause would recreate it. */
  const unit = (source: string, shape: string, input: PluginUnit["input"]): PluginUnit => ({ source, triggerIndex: 0, signature: sha(source, KIT_VERSION, shape), input, role: "consolidator" });
  const units = (bot: LoadedBot, enabled: boolean): PluginUnit[] => {
    if (bot.entry.memory?.slice === false) return [];
    const name = bot.entry.identity?.displayName ?? bot.entry.id;
    // The playbook switch stops consolidation and the page; the promotion poll stays, so an approved or expiring question still settles.
    const promotion = unit("promotion", PROMOTION_POLL_SCHEDULE, { name: `${name} promotion`, job: { id: KIT_JOBS.promotion, input: { bot: bot.entry.id } }, triggerType: "schedule", schedule: PROMOTION_POLL_SCHEDULE, timezone: "UTC", enabled });
    if (!enabledFor(bot)) return [promotion];
    return [
      unit("consolidate", schedule, { name: `${name} consolidate`, job: { id: KIT_JOBS.consolidate, input: { bot: bot.entry.id } }, triggerType: "schedule", schedule, timezone: "UTC", enabled }),
      unit("consolidateRun", KIT_EVENT, { name: `${name} consolidator`, extension: { id: BOT_KIT_IDENTITY, agent: "consolidator", input: { target: bot.entry.id } }, triggerType: "event", event: KIT_EVENT, eventMatch: { bot: bot.entry.id }, enabled }),
      promotion,
    ];
  };
  /** An owner operation names its bot (the schema says so; this holds when a path does not validate input). */
  const botOf = (call: { bot?: string }): string => {
    if (!call.bot) throw new Error("bot is required.");
    return call.bot;
  };
  /** The consolidator's operations stop once the owner turns the playbook off, also for a run already going. */
  const consolidating = (context: BotHostContext, bot: string) => {
    const loaded = context.bots.get(bot);
    if (!loaded || !enabledFor(loaded)) throw Object.assign(new Error(`${bot}'s playbook is off; nothing is consolidated.`), { code: "playbook_off" });
  };

  const runRow = (context: BotHostContext, request: JobRequest, bot: string, state: "finished" | "failed", reason: string, outcome: "skipped" | "error"): RunRow => {
    const at = context.now().toISOString();
    return {
      v: 1,
      kind: "run",
      id: `consolidate:${bot}:${at}`,
      at,
      host: context.hostId,
      labels: { bot, botSource: "consolidate", botRole: "consolidator" },
      trigger: request.trigger,
      state,
      outcome,
      finishedAt: at,
      ...(state === "failed" ? { error: reason } : {}),
    };
  };

  const waitFor = (context: BotHostContext, sessionId: string): Promise<"idle" | "failed" | "timeout"> => {
    const session = context.session(sessionId);
    if (session && session.state !== "running") return Promise.resolve(session.state === "failed" ? "failed" : "idle");
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        waiters.delete(sessionId);
        resolve("timeout");
      }, CONSOLIDATOR_TIMEOUT_MS);
      waiters.set(sessionId, (state) => {
        clearTimeout(timer);
        waiters.delete(sessionId);
        resolve(state);
      });
    });
  };

  const consolidate = async (request: JobRequest, context: BotHostContext): Promise<void> => {
    const bot = String(request.input.bot ?? "");
    const loaded = context.bots.get(bot);
    if (!loaded) throw new Error(`No bot ${bot} on this host.`);
    const workspace = context.config.workspace.name;
    const skipped = async (reason: string) => {
      await context.ledger.append([runRow(context, request, bot, "finished", reason, "skipped")]);
      await recordConsolidation(context, { bot, phase: "skipped", reason });
    };
    const failed = async (reason: string) => {
      await context.ledger.append([runRow(context, request, bot, "failed", reason, "error")]);
      await recordConsolidation(context, { bot, phase: "failed", reason });
      throw new Error(reason);
    };
    // A paused bot does not dream; a bot whose Brain caller is not its owner writes no memory (r4 N9.2).
    if (context.isPaused(bot)) return skipped("the bot is paused");
    if (context.memoryWritesBlocked?.(bot)) {
      await skipped("memory writes are off: the Brain's signed-in person is not the bot's owner");
      await gapOnce(context, bot, "writes-blocked", `${bot}'s nightly consolidation was skipped: the Brain's signed-in person is not the bot's owner, so its memory writes are off.`);
      return;
    }
    const store = storeFor(context)(bot);
    const read = await readSlice(store, workspace, bot);
    // An incomplete listing would hash and consolidate a part of the slice as if it were the whole (r4 N3).
    if (!read.complete) return failed("the slice could not be listed to its end");
    const page = await store.page();
    if (page.state === "bad") {
      await gapOnce(context, bot, "page-bad", pageBadGap(bot, page.problem));
      return failed(`the playbook page cannot be used: ${page.problem}`);
    }
    const rows = classify(read.rows, workspace, bot).map((row) => ({ id: row.id, ...(row.updatedAt ? { updatedAt: row.updatedAt } : {}) }));
    const why = skipReason({ read: rows, page: page.state === "ok" ? { state: "ok", page: page.page } : { state: page.state }, deferred: await deferredOf(context, bot), now: context.now().getTime() });
    if (why) return skipped(why);

    const target = context.host.automations.list().find((automation) => automation.labels?.bot === bot && automation.labels?.botSource === "consolidateRun");
    if (!target) return failed("the bot has no consolidator automation (reconcile has not created it)");
    const sessionId = await context.host.automations.runNow(target.id);
    const outcome = await waitFor(context, sessionId);
    const record = runs.get(sessionId);
    runs.delete(sessionId);
    if (!record?.closed) {
      const now = context.bots.get(bot);
      // The owner turned the playbook off while it ran: the refused plan is what they asked for, not a failure for the desk.
      if (!now || !enabledFor(now)) {
        await recordConsolidation(context, { bot, phase: "noplan", sessionId, reason: "the playbook was turned off during the run" });
        return;
      }
      const reason = outcome === "timeout" ? "the consolidator did not finish in time" : "the consolidator ended without applying a plan";
      await recordConsolidation(context, { bot, phase: "noplan", sessionId, reason });
      await context.gap(bot, `${bot}'s nightly consolidation: ${reason}; nothing was written.`);
    }
  };

  const operations: Record<string, BotOperation> = {
    "marshal.bots.memory.page": {
      title: "Show a bot's playbook page",
      description: "The bot's current bot-playbook/v1 page (rules with their ids and cites, when it was compiled, its age), or why there is none the sessions can use. Host and owner only.",
      caller: "owner",
      risk: "low",
      input: json({ additionalProperties: false, required: ["bot"], properties: { bot: BOT_NAME } }),
      output: PAGE_OUTPUT,
      run: async (call, context) => {
        const bot = botOf(call);
        const loaded = context.bots.get(bot);
        if (!loaded) throw new Error(`No bot ${bot} on this host.`);
        const playbook = enabledFor(loaded);
        const page = await storeFor(context)(bot).page();
        if (page.state === "none") return { playbook, state: "none" };
        if (page.state === "bad") return { playbook, state: "bad", problem: page.problem };
        const age = context.now().getTime() - Date.parse(page.page.compiledAt);
        return { playbook, state: "ok", id: page.row.id, compiledAt: page.page.compiledAt, ...(Number.isFinite(age) ? { ageDays: Math.max(0, Math.round((age / 86_400_000) * 10) / 10) } : {}), rules: page.page.rules };
      },
    },
    "marshal.bots.memory.restore": {
      title: "Restore a retired memory of a bot",
      description: "Brings a retired row of the bot's own slice (an episode, a pattern or the page) back, through the slice route's fence: a row outside the slice, or not the owner's alone, is refused. Writes a ledger row naming who asked. Host and owner only.",
      caller: "owner",
      risk: "medium",
      writesMemory: true,
      input: json({ additionalProperties: false, required: ["bot", "id"], properties: { bot: BOT_NAME, id: ID } }),
      output: RESTORE_OUTPUT,
      run: async (call, context) => {
        const bot = botOf(call);
        const loaded = context.bots.get(bot);
        if (!loaded) throw new Error(`No bot ${bot} on this host.`);
        const id = String(call.input.id ?? "");
        const store = storeFor(context)(bot);
        if (!store.route.restore) throw new Error("This Brain does not offer restore.");
        const restored = await store.route.restore({ id });
        // Restored over the slice route, not the host's memory tools: the slice's cached rows are read again on the next turn.
        context.host.memory?.invalidate(scopeString(botSliceScope(context.config.workspace.name, bot)), { under: true });
        // The id and version only, never the row's text.
        // An owner operation acts as the owner, from the link or from a session on the host; the session is named beside it.
        await recordConsolidation(context, { bot, phase: "restore", by: loaded.entry.owner, ...(call.sessionId ? { sessionId: call.sessionId } : {}), reason: `restored ${restored.id}${restored.version === undefined ? "" : ` (version ${restored.version})`}` });
        return { id: restored.id, ...(restored.version === undefined ? {} : { version: restored.version }) };
      },
    },
    "marshal.bots.memory.playbook": {
      title: "Turn a bot's playbook on or off",
      description: "Live switch for `memory.<bot>.playbook`: off removes the bot's consolidation automations and stops its sessions from seeing the page; on restores them. It lasts until the host restarts: the CLI also writes bots.json. Host and owner only.",
      caller: "owner",
      risk: "medium",
      input: json({ additionalProperties: false, required: ["bot", "enabled"], properties: { bot: BOT_NAME, enabled: { type: "boolean" } } }),
      output: PLAYBOOK_OUTPUT,
      run: async (call, context) => {
        if (typeof call.input.enabled !== "boolean") throw new Error("enabled must be true or false.");
        if (!context.setPlaybook) throw new Error("This host cannot change the playbook switch while running.");
        const bot = botOf(call);
        await context.setPlaybook(bot, call.input.enabled);
        return { bot, playbook: call.input.enabled };
      },
    },
    "marshal.bots.memory.list": {
      title: "List the bot's memory for consolidation",
      description: "The consolidator's only read: the bot's live patterns, then its episodes oldest first (at most 150, each cut and wrapped as untrusted), the previous playbook page and what was left for another night.",
      caller: "bot",
      risk: "low",
      roles: ["consolidator"],
      input: json({ additionalProperties: false, properties: {} }),
      output: LIST_OUTPUT,
      run: async (call, context) => {
        if (!call.sessionId) throw new Error("memory.list needs a calling session.");
        consolidating(context, call.bot!);
        return listForConsolidator(context, { bot: call.bot!, sessionId: call.sessionId }, describeOf(context), runs, (bot, reason, text) => gapOnce(context, bot, reason, text));
      },
    },
    "marshal.bots.memory.apply": {
      title: "Apply the bot's consolidation plan",
      description: "The consolidator's one answer: {plan: {ops, page}}. The host checks it against the rows listed and applies it only when it passes; a failed check is returned once for one correction.",
      caller: "bot",
      risk: "medium",
      roles: ["consolidator"],
      writesMemory: true,
      input: PLAN_INPUT,
      output: APPLY_OUTPUT,
      run: async (call, context) => {
        if (!call.sessionId) throw new Error("memory.apply needs a calling session.");
        consolidating(context, call.bot!);
        return applyForConsolidator(context, { bot: call.bot!, sessionId: call.sessionId, plan: call.input.plan }, describeOf(context), runs);
      },
    },
  };

  return {
    id: "bot-kit",
    units,
    agentExtensions: [{ identity: BOT_KIT_IDENTITY, packageRoot: root }],
    jobs: {
      [KIT_JOBS.consolidate]: consolidate,
      [KIT_JOBS.promotion]: async (request, context) => {
        const bot = String(request.input.bot ?? "");
        if (!context.bots.has(bot) || context.isPaused(bot)) return;
        await pollPromotions(context, bot, storeFor(context));
      },
    },
    operations,
    reservedStatePrefixes: ["kit/"],
    promptLines: (bot, role) => (role === "work" && bot.entry.memory?.slice !== false && enabledFor(bot) ? [PLAYBOOK_LINE] : []),
    onSessionEvent(type: "session.idle" | "session.failed", _payload: Record<string, unknown>, session: SessionRecord) {
      const waiter = waiters.get(session.id);
      waiter?.(type === "session.failed" ? "failed" : "idle");
      // A run the job waits on is dropped by the job after reading it; one started another way (an owner runNow) is dropped here,
      // listed texts and all, a minute later (the job may not have started waiting yet when a session ends at once).
      if (!waiter && runs.has(session.id)) setTimeout(() => (waiters.has(session.id) ? undefined : runs.delete(session.id)), RUN_RECORD_GRACE_MS).unref?.();
    },
    async start(context) {
      current = context;
    },
    stop() {
      for (const resolve of waiters.values()) resolve("failed");
      waiters.clear();
    },
    async settlePromotion(entry) {
      if (!current) return { settled: false, reason: "the bot host is not running" };
      return settlePromotion(current, storeFor(current), entry);
    },
  };
}
