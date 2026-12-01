import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import type { SlackRequest, SlackResponse, SlackTransport } from "../src/bots/host/slack/api.js";
import type { SocketLike } from "../src/bots/host/slack/socket.js";
import type { BotHostContext } from "../src/bots/host/plugins.js";
import type { LoadedBot } from "../src/bots/host/reconcile.js";

export const OWNER_EMAIL = "owner@example.com";

export interface Call {
  method: string;
  body: Record<string, any>;
  token?: string;
  url?: string;
}

type Handler = (body: Record<string, any>, request: SlackRequest) => Record<string, any> | SlackResponse | undefined;

/** A scripted Slack Web API: `handlers` answer by method, the defaults model a healthy workspace. */
export class FakeSlack {
  calls: Call[] = [];
  handlers: Record<string, Handler> = {};
  users: Record<string, Record<string, any>> = {
    UOWN: { id: "UOWN", team_id: "T1", profile: { email: OWNER_EMAIL, display_name: "Omer" } },
    UCOL: { id: "UCOL", team_id: "T1", profile: { email: "colleague@example.com", display_name: "Col" } },
    UOUT: { id: "UOUT", team_id: "T1", is_restricted: true, profile: { email: "guest@example.com" } },
  };
  private ts = 100;

  readonly transport: SlackTransport = async (request) => {
    const call: Call = { method: request.method, body: { ...(request.body ?? {}) }, ...(request.token ? { token: request.token } : {}), ...(request.url ? { url: request.url } : {}) };
    this.calls.push(call);
    const custom = this.handlers[request.method];
    const result = custom?.(call.body, request) ?? this.defaults(request.method, call.body);
    if (result && "status" in result && "json" in result) return result as SlackResponse;
    return { status: 200, json: { ok: true, ...(result ?? {}) } };
  };

  private defaults(method: string, body: Record<string, any>): Record<string, any> {
    switch (method) {
      case "auth.test":
        return { team_id: "T1", user_id: "UBOT", bot_id: "B1" };
      case "bots.info":
        return { bot: { app_id: "A0TESTAPP1" } };
      case "users.lookupByEmail":
        return { user: { id: body.email === OWNER_EMAIL ? "UOWN" : "UX" } };
      case "users.info":
        return this.users[String(body.user)] ? { user: this.users[String(body.user)] } : { ok: false, error: "user_not_found" };
      case "conversations.create":
        return { channel: { id: "CCHAN" } };
      case "conversations.info":
        return { channel: { id: body.channel, creator: "UBOT", is_private: true, is_member: true } };
      case "conversations.replies":
        return { messages: [] };
      case "chat.postMessage":
        return { channel: body.channel, ts: `${(this.ts += 1)}.000` };
      case "apps.connections.open":
        return { url: "wss://fake.example/link" };
      default:
        return {};
    }
  }

  of(method: string): Call[] {
    return this.calls.filter((call) => call.method === method);
  }

  posts(): Call[] {
    return this.calls.filter((call) => call.method === "chat.postMessage" || call.method === "chat.postEphemeral" || call.method === "response_url");
  }
}

/** A WebSocket stand-in: the test pushes messages in and reads what the client sent. */
export class FakeSocket implements SocketLike {
  sent: any[] = [];
  closed = false;
  private listeners: Record<string, ((...args: any[]) => void)[]> = {};
  on(event: string, listener: (...args: any[]) => void): this {
    (this.listeners[event] ??= []).push(listener);
    return this;
  }
  send(data: string): void {
    this.sent.push(JSON.parse(data));
  }
  close(): void {
    this.closed = true;
    for (const listener of this.listeners.close ?? []) listener();
  }
  push(message: Record<string, unknown>): void {
    for (const listener of this.listeners.message ?? []) listener(JSON.stringify(message));
  }
}

export function tmpDir(prefix = "slack-test-"): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

export function tokenFile(dir: string, name: string, value: string, mode = 0o600): string {
  const file = path.join(dir, name);
  fs.writeFileSync(file, `${value}\n`, { mode });
  fs.chmodSync(file, mode);
  return file;
}

export function loadedBot(dir: string, overrides: Partial<LoadedBot["entry"]> = {}): LoadedBot & { outDir: string; stateDir: string } {
  return {
    entry: {
      id: "fx",
      title: "Fixture",
      description: "A bot",
      owner: OWNER_EMAIL,
      agents: ["chat", "work"],
      routines: [],
      identity: { displayName: "Fixture", handle: "fx", slack: { appId: "A0TESTAPP1", agent: "chat" } },
      ...overrides,
    } as LoadedBot["entry"],
    identity: "@fixture/bots",
    version: "0.1.0",
    packageRoot: path.join(dir, "pkg"),
    outDir: path.join(dir, "out", "fx"),
    stateDir: path.join(dir, "state", "bots", "fx", "state"),
  };
}

export interface FakeContext extends BotHostContext {
  emitted: { type: string; payload: any }[];
  gaps: string[];
  logs: string[];
  sessionStates: Map<string, "running" | "idle" | "failed">;
  paused: boolean;
  answers: any[];
  decisionEntries: Map<string, any>;
  nextSessionId: string;
  noSessions: boolean;
}

export function fakeContext(dir: string, bot: LoadedBot & { outDir: string; stateDir: string }): FakeContext {
  const context = {
    emitted: [] as { type: string; payload: any }[],
    gaps: [] as string[],
    logs: [] as string[],
    sessionStates: new Map<string, "running" | "idle" | "failed">(),
    paused: false,
    answers: [] as any[],
    nextSessionId: "sess-1",
    noSessions: false,
    host: {
      extensions: [{ identity: "@fixture/bots", capabilities: ["fx.read", "fx.write"] }],
      automations: {
        emit: async (type: string, payload: any) => {
          context.emitted.push({ type, payload });
          if (context.noSessions) return [];
          const sessionId = context.nextSessionId;
          context.sessionStates.set(sessionId, context.sessionStates.get(sessionId) ?? "idle");
          return [{ automationId: "auto-1", sessionId }];
        },
      },
      decisions: { get: (id: string) => context.decisionEntries?.get(id) },
    },
    decisionEntries: new Map<string, any>(),
    bots: new Map([[bot.entry.id, bot]]),
    config: { stateRoot: path.join(dir, "state") },
    ledger: {},
    runState: {},
    hostId: "host-1",
    now: () => new Date("2026-12-01T10:00:00.000Z"),
    log: (line: string) => context.logs.push(line),
    gap: async (_bot: string, text: string) => {
      context.gaps.push(text);
      return { id: `gap-${context.gaps.length}` };
    },
    session: (id: string | undefined) => (id && context.sessionStates.has(id) ? ({ id, state: context.sessionStates.get(id) } as any) : undefined),
    botOfSession: () => bot.entry.id,
    roleOfSession: () => "chat",
    isPaused: () => context.paused,
  };
  return context as unknown as FakeContext;
}

export const flush = () => new Promise((resolve) => setImmediate(resolve));
export async function settle(times = 6): Promise<void> {
  for (let index = 0; index < times; index += 1) await flush();
}
