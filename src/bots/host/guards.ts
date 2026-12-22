import fs from "node:fs";
import path from "node:path";

import type { PermissionBroker } from "@marshal/runtime";

import { callerSessionId } from "../../agent-provider.js";
import type { RuntimePermissionHandler, RuntimePermissionRequest } from "../../providers.js";
import { BASE_BOT_TOOLS, decideBotCall, type BotOfSession, type BotSessionInfo } from "../core/roles.js";
import { decideCharterCall, type CharterSessionInfo } from "../core/charter-roles.js";
import type { BotToolRule } from "./plugins.js";

export { BASE_BOT_TOOLS, decideBotCall, type BotOfSession, type BotSessionInfo };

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

/** Whether a call comes from inside another execution (a TypeScript block): the runtime's lineage, or the parent id it puts in scope. */
export function isNestedCall(context: unknown): boolean {
  const { lineage, scope } = (context ?? {}) as { lineage?: { parentExecutionId?: unknown; depth?: unknown }; scope?: { parentExecutionId?: unknown } };
  return lineage?.parentExecutionId !== undefined || (typeof lineage?.depth === "number" && lineage.depth > 0) || scope?.parentExecutionId !== undefined;
}

const MEMORY_WRITE_TOOLS = new Set(["marshal.tool.remember", "marshal.tool.forget"]);

/** The allow-list broker for bot sessions; calls from the host, the CLI or a link client (no bot label) pass. */
export function botBroker(
  botOf: BotOfSession,
  log?: (line: string) => void,
  rules: Readonly<Record<string, BotToolRule>> = {},
  /** A bot whose memory writes are off (r4 N9.2: the Brain caller is not its owner). */
  blocked?: (bot: string) => boolean,
  /** Plugin operations and rules that write memory (`writesMemory`): refused, like remember and forget, while the bot's owner check fails. */
  memoryWriters: ReadonlySet<string> = new Set(),
): PermissionBroker {
  return {
    decide(check) {
      const info = botOf(callerSessionId(check.context as never));
      if (!info) return { decision: "allow" };
      if ((MEMORY_WRITE_TOOLS.has(check.capability.name) || memoryWriters.has(check.capability.name)) && blocked?.(info.bot)) {
        log?.(`bot ${info.bot}: denied ${check.capability.name} (bot_owner_mismatch)`);
        return { decision: "deny", reason: "This bot's memory writes are off: the Brain's signed-in person is not the bot's owner.", code: "bot_owner_mismatch" };
      }
      const input = (check.request as { input?: unknown }).input;
      const decision = decideBotCall(info, check.capability.name, input && typeof input === "object" && !Array.isArray(input) ? (input as Record<string, unknown>) : {}, rules, { nested: isNestedCall(check.context) });
      if (decision.decision === "deny") log?.(`bot ${info.bot}: denied ${check.capability.name} (${decision.code})`);
      return decision;
    },
  } as PermissionBroker;
}

/**
 * The broker for a charter bot's sessions (DESIGN-v4 §4): each role's table over the profile surface, the never-served list
 * and `decideBotCall`'s argument checks. A session that is not a charter bot's goes to `inner` (the v3 broker).
 */
export function charterBroker(
  charterOf: (sessionId: string | undefined) => CharterSessionInfo | undefined,
  inner: PermissionBroker,
  log?: (line: string) => void,
  blocked?: (bot: string) => boolean,
  memoryWriters: ReadonlySet<string> = new Set(),
): PermissionBroker {
  return {
    decide(check) {
      const info = charterOf(callerSessionId(check.context as never));
      if (!info) return inner.decide(check);
      const name = check.capability.name;
      if ((MEMORY_WRITE_TOOLS.has(name) || memoryWriters.has(name)) && blocked?.(info.bot)) {
        log?.(`bot ${info.bot}: denied ${name} (bot_owner_mismatch)`);
        return { decision: "deny", reason: "This bot's memory writes are off: the Brain's signed-in person is not the bot's owner.", code: "bot_owner_mismatch" };
      }
      const input = (check.request as { input?: unknown }).input;
      const decision = decideCharterCall(info, name, input && typeof input === "object" && !Array.isArray(input) ? (input as Record<string, unknown>) : {}, { nested: isNestedCall(check.context) });
      if (decision.decision === "deny") log?.(`bot ${info.bot}: denied ${name} (${decision.code})`);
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
