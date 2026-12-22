import fs from "node:fs";

import type { AgentLaunchOptions } from "../../agent-port.js";
import type { SessionRecord } from "../../session-store.js";
import { API_KEY_VARIABLES, botPreToolUseHook, type BotSessionInfo } from "./guards.js";

/** Minutes a run may need past its own time limit before the token must still be valid (Fable r2 M7). */
export const TOKEN_MARGIN_MINUTES = 10;
/** A session with no known time limit (a fork, a manual session) is treated as this long. */
const DEFAULT_RUN_MINUTES = 15;

/** Thrown when the token file is missing, empty or about to expire; the turn fails and the host raises one gap. */
export class ClaudeTokenError extends Error {
  readonly code = "claude_token";
}

export interface ClaudeLaunchConfig {
  tokenFile: string;
  configDir: string;
  /** The time limit of the agent a session runs, in minutes, when known. */
  timeoutMinutesOf: (session: SessionRecord) => number | undefined;
  botOf: (session: SessionRecord) => BotSessionInfo | undefined;
  cwd: string;
  now?: () => Date;
  log?: (line: string) => void;
  /** Called once per failure with the reason (no token text). */
  onTokenProblem?: (reason: string, session: SessionRecord) => void;
}

/** Reads the token and its expiry fresh on every call; never cached, never logged. */
export function readClaudeToken(tokenFile: string, needMinutes: number, now: Date, onNoExpiry?: () => void): string {
  let token: string;
  try {
    token = fs.readFileSync(tokenFile, "utf8").trim();
  } catch {
    throw new ClaudeTokenError(`Claude token file ${tokenFile} is missing.`);
  }
  if (!token) throw new ClaudeTokenError(`Claude token file ${tokenFile} is empty.`);
  let expires: string | undefined;
  try {
    expires = fs.readFileSync(`${tokenFile}.expires`, "utf8").trim();
  } catch {
    expires = undefined;
  }
  if (!expires) onNoExpiry?.();
  if (expires) {
    const at = Date.parse(expires);
    if (!Number.isFinite(at)) throw new ClaudeTokenError(`${tokenFile}.expires does not hold a time.`);
    const left = (at - now.getTime()) / 60_000;
    if (left < needMinutes) {
      throw new ClaudeTokenError(`The Claude token expires in ${Math.max(0, Math.floor(left))} min; this run needs ${needMinutes} min. Refresh the token file.`);
    }
  }
  return token;
}

/**
 * The bot host's launch options for every turn (DESIGN §12 "Claude on Coder", Fable r2 M3 and M7): the subscription
 * token read from its file into CLAUDE_CODE_OAUTH_TOKEN, a dedicated config dir, the API key variables removed, only the
 * host's MCP servers, no project settings, and for bot sessions the path-rule hook.
 */
export function claudeLaunchOptions(config: ClaudeLaunchConfig): (session: SessionRecord) => AgentLaunchOptions {
  let warnedNoExpiry = false;
  const noExpiry = () => {
    if (warnedNoExpiry) return;
    warnedNoExpiry = true;
    config.log?.(`claude token: ${config.tokenFile}.expires is missing, so runs are not checked against the token's expiry`);
  };
  return (session) => {
    const now = config.now?.() ?? new Date();
    const need = (config.timeoutMinutesOf(session) ?? DEFAULT_RUN_MINUTES) + TOKEN_MARGIN_MINUTES;
    let token: string;
    try {
      token = readClaudeToken(config.tokenFile, need, now, noExpiry);
    } catch (error) {
      config.onTokenProblem?.(error instanceof Error ? error.message : String(error), session);
      throw error;
    }
    const removed = Object.fromEntries(API_KEY_VARIABLES.map((name) => [name, null]));
    const info = config.botOf(session);
    return {
      env: { ...removed, ANTHROPIC_MODEL: null, CLAUDE_CODE_OAUTH_TOKEN: token, CLAUDE_CONFIG_DIR: config.configDir },
      strictMcpConfig: true,
      settingSources: [],
      ...(info ? { hooks: { PreToolUse: [{ hooks: [botPreToolUseHook(info, config.cwd, config.log)] }] } } : {}),
    };
  };
}
