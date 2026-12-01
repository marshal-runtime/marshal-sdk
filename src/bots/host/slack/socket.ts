import type { SlackApi } from "./api.js";

/** The part of a WebSocket the client uses; the real one is `ws`, tests pass a fake. */
export interface SocketLike {
  on(event: "open" | "close" | "error" | "message" | "ping" | "pong", listener: (...args: any[]) => void): unknown;
  send(data: string): void;
  close(): void;
  /** A WebSocket ping frame: the watchdog asks a quiet connection for a pong. Optional (a fake has none). */
  ping?(): void;
  /** Drops the connection without waiting for the closing handshake; a half-open one never finishes it. */
  terminate?(): void;
}

export interface SocketHandlers {
  onEventsApi?(payload: Record<string, any>, envelope: Record<string, any>): void | Promise<void>;
  onSlashCommand?(payload: Record<string, any>, envelope: Record<string, any>): void | Promise<void>;
  onInteractive?(payload: Record<string, any>, envelope: Record<string, any>): void | Promise<void>;
  /** The `hello` envelope's connection count (E26 reads it). */
  onHello?(numConnections: number | undefined): void;
}

export interface SocketModeOptions {
  api: SlackApi;
  handlers: SocketHandlers;
  log: (line: string) => void;
  connect?: (url: string) => SocketLike | Promise<SocketLike>;
  /** Reconnect waits in ms, the last one repeating. */
  backoffMs?: readonly number[];
  sleep?: (ms: number) => Promise<void>;
  /** Silence after which the connection counts as dead and is replaced (default 60 s). */
  idleMs?: number;
  now?: () => number;
}

/** `ws` is a dependency of the SDK but ships no types here; a computed specifier keeps it out of the type check and the bundle. */
async function wsConnect(url: string): Promise<SocketLike> {
  const specifier = "ws";
  const module = (await import(specifier)) as { default: new (url: string) => SocketLike };
  return new module.default(url);
}

const DEFAULT_BACKOFF = [1000, 2000, 5000, 10_000, 30_000];
const DEFAULT_IDLE_MS = 60_000;

/**
 * One Socket Mode connection for one Slack app (v3 §3.2). Every envelope is acknowledged at once, before any work, so
 * Slack does not redeliver; the handlers then run without blocking the socket. A dropped connection reconnects.
 */
export class SocketModeClient {
  private socket: SocketLike | undefined;
  private stopped = true;
  private failures = 0;
  private sawHello = false;
  private lastTraffic = 0;
  private watchdog: ReturnType<typeof setInterval> | undefined;
  private readonly idleMs: number;
  private readonly clock: () => number;
  private readonly connect: (url: string) => SocketLike | Promise<SocketLike>;
  private readonly backoff: readonly number[];
  private readonly sleep: (ms: number) => Promise<void>;

  constructor(private readonly options: SocketModeOptions) {
    this.connect = options.connect ?? wsConnect;
    this.backoff = options.backoffMs ?? DEFAULT_BACKOFF;
    this.sleep = options.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
    this.idleMs = options.idleMs ?? DEFAULT_IDLE_MS;
    this.clock = options.now ?? Date.now;
  }

  get running(): boolean {
    return !this.stopped;
  }

  async start(): Promise<void> {
    if (!this.stopped) return;
    this.stopped = false;
    await this.open();
  }

  stop(): void {
    this.stopped = true;
    this.stopWatchdog();
    const socket = this.socket;
    this.socket = undefined;
    try {
      socket?.close();
    } catch {
      // Already closed.
    }
  }

  private async open(): Promise<void> {
    while (!this.stopped) {
      try {
        const opened = await this.options.api.call<{ url: string }>("apps.connections.open", {}, "app");
        if (this.stopped) return;
        this.attach(await this.connect(opened.url));
        return;
      } catch (error) {
        const wait = this.backoff[Math.min(this.failures, this.backoff.length - 1)]!;
        this.failures += 1;
        this.options.log(`slack socket: could not connect (${error instanceof Error ? error.message : String(error)}); retrying in ${wait} ms`);
        await this.sleep(wait);
      }
    }
  }

  private stopWatchdog(): void {
    if (this.watchdog) clearInterval(this.watchdog);
    this.watchdog = undefined;
  }

  /**
   * A half-open connection never emits `close`, so a quiet socket is asked for a pong at half the idle limit and replaced
   * at the limit. Public so a test can drive it with a fake clock.
   */
  checkIdle(): void {
    const socket = this.socket;
    if (!socket || this.stopped) return;
    const quiet = this.clock() - this.lastTraffic;
    if (quiet > this.idleMs) {
      try {
        (socket.terminate ?? socket.close).call(socket);
      } catch {
        // Already gone.
      }
      void this.drop(socket, `no traffic for ${Math.round(quiet / 1000)} s`);
    } else if (quiet > this.idleMs / 2) {
      try {
        socket.ping?.();
      } catch {
        // The idle limit replaces it.
      }
    }
  }

  /** A connection ended: reconnect, after a backoff when it never got as far as `hello`. */
  private async drop(socket: SocketLike, why: string): Promise<void> {
    if (this.socket !== socket) return;
    this.socket = undefined;
    this.stopWatchdog();
    if (this.stopped) return;
    this.options.log(`slack socket: ${why}; reconnecting`);
    if (!this.sawHello) {
      const wait = this.backoff[Math.min(this.failures, this.backoff.length - 1)]!;
      this.failures += 1;
      await this.sleep(wait);
    }
    await this.open();
  }

  private attach(socket: SocketLike): void {
    this.socket = socket;
    this.sawHello = false;
    this.lastTraffic = this.clock();
    this.stopWatchdog();
    this.watchdog = setInterval(() => this.checkIdle(), Math.max(1000, Math.floor(this.idleMs / 4)));
    this.watchdog.unref?.();
    socket.on("ping", () => (this.lastTraffic = this.clock()));
    socket.on("pong", () => (this.lastTraffic = this.clock()));
    socket.on("message", (data: unknown) => {
      this.lastTraffic = this.clock();
      let envelope: Record<string, any>;
      try {
        const parsed: unknown = JSON.parse(String(data));
        if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return;
        envelope = parsed as Record<string, any>;
      } catch {
        return;
      }
      this.dispatch(socket, envelope);
    });
    socket.on("close", () => void this.drop(socket, "closed"));
    socket.on("error", (error: unknown) => {
      this.options.log(`slack socket: error (${error instanceof Error ? error.message : String(error)})`);
    });
  }

  private dispatch(socket: SocketLike, envelope: Record<string, any>): void {
    // Ack first, whatever the type: a slow handler must never make Slack resend the event.
    if (typeof envelope.envelope_id === "string") {
      try {
        socket.send(JSON.stringify({ envelope_id: envelope.envelope_id }));
      } catch (error) {
        this.options.log(`slack socket: ack failed (${error instanceof Error ? error.message : String(error)})`);
      }
    }
    const payload = envelope.payload && typeof envelope.payload === "object" ? (envelope.payload as Record<string, any>) : {};
    const run = (handler: ((payload: Record<string, any>, envelope: Record<string, any>) => void | Promise<void>) | undefined) => {
      if (!handler) return;
      void Promise.resolve()
        .then(() => handler(payload, envelope))
        .catch((error: unknown) => this.options.log(`slack socket: handler failed (${error instanceof Error ? error.message : String(error)})`));
    };
    switch (envelope.type) {
      case "hello": {
        const count = (envelope.num_connections ?? envelope.debug_info?.num_connections) as number | undefined;
        this.sawHello = true;
        this.failures = 0;
        this.options.log(`slack socket: hello num_connections=${String(count)}`);
        this.options.handlers.onHello?.(count);
        break;
      }
      case "disconnect":
        // Slack asks for a new connection; closing triggers the reconnect.
        try {
          socket.close();
        } catch {
          // Already closed.
        }
        break;
      case "events_api":
        run(this.options.handlers.onEventsApi);
        break;
      case "slash_commands":
        run(this.options.handlers.onSlashCommand);
        break;
      case "interactive":
        run(this.options.handlers.onInteractive);
        break;
      default:
        break;
    }
  }
}
