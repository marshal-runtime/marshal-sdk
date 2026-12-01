import fs from "node:fs";
import path from "node:path";

import type { PermissionBroker } from "@marshal/runtime";

import { callerSessionId } from "../../agent-provider.js";
import type { RuntimePermissionHandler, RuntimePermissionRequest } from "../../providers.js";
import type { BotRole } from "../types.js";
import type { BotToolRule } from "./plugins.js";

/** What the guards know about a bot session: its bot, its role, the capabilities its package contributes and where it may read. */
export interface BotSessionInfo {
  bot: string;
  /** From the session's `botRole` label; `work` when absent. */
  role: BotRole;
  ownCapabilities: ReadonlySet<string>;
  readRoots: readonly string[];
}

export type BotOfSession = (sessionId: string | undefined) => BotSessionInfo | undefined;

/** Variables that would put a model process on an API key instead of the approved subscription (Omer's rule). */
export const API_KEY_VARIABLES = ["ANTHROPIC_API_KEY", "CLAUDE_API_KEY", "ANTHROPIC_AUTH_TOKEN"] as const;

/**
 * DESIGN §10 item 5: refuses to start when the runtime would let TypeScript import Node built-ins, and removes the API
 * key variables from this process, so neither a model process nor a tool a capability starts inherits them. Returns the
 * names it removed (never values).
 */
export function prepareBotEnvironment(env: NodeJS.ProcessEnv = process.env): string[] {
  if (env.MARSHAL_RUNTIME_ALLOWED_BUILTINS) {
    throw new Error("MARSHAL_RUNTIME_ALLOWED_BUILTINS is set; a bot host never runs TypeScript with Node built-ins. Unset it and start again.");
  }
  const removed: string[] = [];
  // An inherited OAuth token (the Coder template exports one) is dropped too: each turn gets the token file's, nothing else.
  for (const name of [...API_KEY_VARIABLES, "CLAUDE_CODE_OAUTH_TOKEN"]) {
    if (name in env) {
      delete env[name];
      removed.push(name);
    }
  }
  return removed;
}

/** Capabilities every bot session may call besides its own package's (DESIGN §10 item 2). */
const BOT_TOOLS = new Set([
  "marshal.bots.state.get",
  "marshal.bots.state.put",
  "marshal.bots.state.delete",
  "marshal.bots.state.list",
  "marshal.bots.self",
  "marshal.tool.recordDecision",
  "marshal.tool.askUser",
  "marshal.tool.remember",
  "marshal.tool.recall",
  "knowledge.search",
  "knowledge.context",
  "knowledge.impact",
  "knowledge.path",
  "knowledge.schema",
]);

/** A Slack turn reads and answers; it keeps nothing and asks nothing (v3 C9). Plugins add its reply capability. */
const CHAT_TOOLS = new Set(["marshal.bots.self", "marshal.tool.recall", "knowledge.search", "knowledge.context", "knowledge.impact", "knowledge.path", "knowledge.schema"]);

/** Every base bot tool of every role: a plugin rule may not name one (it may only add capabilities). */
export const BASE_BOT_TOOLS: ReadonlySet<string> = new Set([...BOT_TOOLS, ...CHAT_TOOLS]);

/**
 * The base tools of each role; a plugin's rules add capabilities by role (v3 C9). The consolidator has only its plugin's.
 * A session's `ownCapabilities` is already narrowed to its role by the host (all of them for `work`).
 */
const ROLE_TOOLS: Record<BotRole, ReadonlySet<string>> = { work: BOT_TOOLS, chat: CHAT_TOOLS, consolidator: new Set() };
/** Whether a role may call its package's own capabilities. */
const OWN_CAPABILITIES: Record<BotRole, boolean> = { work: true, chat: true, consolidator: false };

type Decision = { decision: "allow" } | { decision: "deny"; reason: string; code: string };

const deny = (reason: string, code = "bot_not_allowed"): Decision => ({ decision: "deny", reason, code });

/**
 * A Brain node id names its kind after an optional graph prefix (`cloud:memory:mem-…`, `memory:mem-…`). Targets come
 * as id strings (knowledge.path's from and to) or as `{kind, id}` objects; anything that is not a readable id is
 * treated as a memory, so an unknown shape is refused rather than let through.
 */
function isMemoryNode(target: unknown): boolean {
  if (target === undefined) return false;
  const id = typeof target === "string" ? target : (target as { id?: unknown } | null)?.id;
  if ((target as { kind?: unknown } | null)?.kind === "code") return false;
  if (typeof id !== "string") return true;
  const segments = id.split(":");
  return segments[0] === "memory" || segments[1] === "memory";
}

/**
 * The decision for one capability call from a bot session; `undefined` input fields are treated as absent. `rules` are
 * the plugins' (capabilities outside the base role tables).
 */
export function decideBotCall(info: BotSessionInfo, name: string, input: Record<string, unknown>, rules: Readonly<Record<string, BotToolRule>> = {}): Decision {
  const rule = rules[name];
  if (rule) {
    if (!rule.roles.includes(info.role)) return deny(`${name} is not a tool of a ${info.role} session.`, "bot_role");
    const problem = rule.check?.(input);
    return problem ? deny(problem.reason, problem.code) : { decision: "allow" };
  }
  if (info.ownCapabilities.has(name)) {
    return OWN_CAPABILITIES[info.role] ? { decision: "allow" } : deny(`A ${info.role} session may not call its package's capabilities; ${name} is one.`, "bot_role");
  }
  if (!ROLE_TOOLS[info.role].has(name)) {
    return deny(`Bot sessions may call only their own capabilities and the bot tools of their role (${info.role}); ${name} is not one.`, BOT_TOOLS.has(name) ? "bot_role" : "bot_not_allowed");
  }
  switch (name) {
    case "marshal.tool.recordDecision":
    case "marshal.tool.askUser":
      if (input.to !== undefined) return deny("A bot may not address a route; its owner's route is chosen by the host.", "bot_route");
      return { decision: "allow" };
    case "marshal.tool.remember":
      if (input.category === "preference" || input.alwaysOn === true) {
        return deny("Bots keep facts in their slice; preferences belong to people.", "bot_preference");
      }
      if (input.replaces !== undefined) return deny("A bot may not supersede a memory; write a new one in its slice.", "bot_replaces");
      if (input.appliesTo !== undefined && input.appliesTo !== "bot") return deny("A bot writes memories only to its own slice (appliesTo \"bot\").", "bot_scope");
      return { decision: "allow" };
    case "knowledge.search": {
      const kinds = input.kinds;
      if (!Array.isArray(kinds) || kinds.length === 0) {
        return deny("knowledge.search from a bot needs explicit kinds without memory (a search without kinds returns people's memories).", "bot_kinds");
      }
      if (kinds.includes("memory")) return deny("Bots read memories only through marshal.tool.recall, which keeps to their slice.", "bot_kinds");
      return { decision: "allow" };
    }
    case "knowledge.context":
    case "knowledge.impact":
      if (isMemoryNode(input.target)) return deny("Bots read memories only through marshal.tool.recall.", "bot_memory_node");
      return { decision: "allow" };
    case "knowledge.path":
      if (isMemoryNode(input.from) || isMemoryNode(input.to)) return deny("Bots read memories only through marshal.tool.recall.", "bot_memory_node");
      return { decision: "allow" };
    default:
      return { decision: "allow" };
  }
}

const MEMORY_WRITE_TOOLS = new Set(["marshal.tool.remember", "marshal.tool.forget"]);

/** The allow-list broker for bot sessions; calls from the host, the CLI or a link client (no bot label) pass. */
export function botBroker(
  botOf: BotOfSession,
  log?: (line: string) => void,
  rules: Readonly<Record<string, BotToolRule>> = {},
  /** A bot whose memory writes are off (r4 N9.2: the Brain caller is not its owner). */
  blocked?: (bot: string) => boolean,
): PermissionBroker {
  return {
    decide(check) {
      const info = botOf(callerSessionId(check.context as never));
      if (!info) return { decision: "allow" };
      if (MEMORY_WRITE_TOOLS.has(check.capability.name) && blocked?.(info.bot)) {
        log?.(`bot ${info.bot}: denied ${check.capability.name} (bot_owner_mismatch)`);
        return { decision: "deny", reason: "This bot's memory writes are off: the Brain's signed-in person is not the bot's owner.", code: "bot_owner_mismatch" };
      }
      const input = (check.request as { input?: unknown }).input;
      const decision = decideBotCall(info, check.capability.name, input && typeof input === "object" && !Array.isArray(input) ? (input as Record<string, unknown>) : {}, rules);
      if (decision.decision === "deny") log?.(`bot ${info.bot}: denied ${check.capability.name} (${decision.code})`);
      return decision;
    },
  } as PermissionBroker;
}

/** The real path of a path that may not exist: its nearest existing ancestor resolved, the rest appended. */
export function realPathOf(target: string): string {
  const missing: string[] = [];
  let current = path.resolve(target);
  while (!fs.existsSync(current)) {
    const parent = path.dirname(current);
    if (parent === current) return path.resolve(target);
    missing.unshift(path.basename(current));
    current = parent;
  }
  return path.join(fs.realpathSync(current), ...missing);
}

/** Whether `target` (relative paths against `cwd`) lies under one of `roots` once links are resolved. */
export function underRoots(target: string, roots: readonly string[], cwd: string): boolean {
  const real = realPathOf(path.isAbsolute(target) ? target : path.join(cwd, target));
  return roots.some((root) => {
    const base = realPathOf(root);
    return real === base || real.startsWith(`${base}${path.sep}`);
  });
}

/** Tools of the host's `marshal` server, in the request's canonical names. */
export const MARSHAL_SERVER_TOOLS = new Set(["runtime_search", "runtime_exec", "runtime_read_resource"]);
/** Native tools that read nothing and change nothing. */
const HARMLESS_NATIVE = new Set(["TodoWrite", "ToolSearch"]);

function searchRefusal(toolName: string, args: Record<string, unknown>, roots: readonly string[], cwd: string): string | undefined {
  const where = typeof args.path === "string" && args.path ? args.path : cwd;
  if (!underRoots(where, roots, cwd)) return `${toolName} outside the bot's workspace and output folder is not allowed.`;
  if (toolName === "Glob") {
    const pattern = typeof args.pattern === "string" ? args.pattern : "";
    if (path.isAbsolute(pattern) || pattern.split(/[\\/]/).includes("..")) return "Glob patterns must be relative and stay inside the folder.";
  }
  return undefined;
}

/**
 * The backend's own tool requests (DESIGN §10 item 4, Fable r2 M2): the `marshal` server's tools are allowed, Read,
 * Grep and Glob only under the bot's roots, everything else denied. Non-bot sessions (none on a bot host) pass.
 */
export function botCanUseTool(botOf: BotOfSession, cwd: string, log?: (line: string) => void): RuntimePermissionHandler {
  return (request: RuntimePermissionRequest, invocation) => {
    const info = botOf(invocation.sessionId);
    if (!info) return { kind: "approve-once" };
    const refusal = toolRefusal(request, info, cwd);
    if (refusal === undefined) return { kind: "approve-once" };
    log?.(`bot ${info.bot}: refused tool ${String(request.toolName ?? request.kind)}`);
    return { kind: "reject", feedback: refusal };
  };
}

function toolRefusal(request: RuntimePermissionRequest, info: BotSessionInfo, cwd: string): string | undefined {
  const toolName = String(request.toolName ?? "");
  const args = (request.arguments && typeof request.arguments === "object" ? request.arguments : {}) as Record<string, unknown>;
  if (request.kind === "read") {
    const target = typeof request.path === "string" ? request.path : "";
    return target && underRoots(target, info.readRoots, cwd) ? undefined : "Read outside the bot's workspace and output folder is not allowed.";
  }
  if (request.kind === "custom-tool") {
    if (MARSHAL_SERVER_TOOLS.has(toolName)) return undefined;
    if (toolName === "Grep" || toolName === "Glob") return searchRefusal(toolName, args, info.readRoots, cwd);
    if (HARMLESS_NATIVE.has(toolName)) return undefined;
  }
  return `Bot sessions may use only Read, Grep, Glob and the marshal tools; ${toolName || request.kind} is not allowed.`;
}

/**
 * The same rule as a PreToolUse hook (Fable r2 N2, second layer): hooks run on every tool call, including reads
 * Claude Code approves by itself inside its working folder.
 */
export function botPreToolUseHook(info: BotSessionInfo, cwd: string, log?: (line: string) => void) {
  return async (input: Record<string, unknown>) => {
    const toolName = String(input.tool_name ?? "");
    const args = (input.tool_input && typeof input.tool_input === "object" ? input.tool_input : {}) as Record<string, unknown>;
    let refusal: string | undefined;
    if (toolName.startsWith("mcp__")) {
      refusal = toolName.startsWith("mcp__marshal__") ? undefined : `${toolName} is not a tool bot sessions have.`;
    } else if (toolName === "Read") {
      const target = typeof args.file_path === "string" ? args.file_path : typeof args.path === "string" ? args.path : "";
      refusal = target && underRoots(target, info.readRoots, cwd) ? undefined : "Read outside the bot's workspace and output folder is not allowed.";
    } else if (toolName === "Grep" || toolName === "Glob") {
      refusal = searchRefusal(toolName, args, info.readRoots, cwd);
    } else if (!HARMLESS_NATIVE.has(toolName)) {
      refusal = `Bot sessions may use only Read, Grep, Glob and the marshal tools; ${toolName} is not allowed.`;
    }
    if (refusal === undefined) return {};
    log?.(`bot ${info.bot}: hook refused ${toolName}`);
    return { hookSpecificOutput: { hookEventName: "PreToolUse" as const, permissionDecision: "deny" as const, permissionDecisionReason: refusal } };
  };
}
