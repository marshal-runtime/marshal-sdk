import type { SlackApi } from "./api.js";

/** The part of a WebSocket the client uses; the real one is `ws`, tests pass a fake. */
export interface SocketLike {
  on(event: "open" | "close" | "error" | "message", listener: (...args: any[]) => void): unknown;
  send(data: string): void;
  close(): void;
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
}

/** `ws` is a dependency of the SDK but ships no types here; a computed specifier keeps it out of the type check and the bundle. */
async function wsConnect(url: string): Promise<SocketLike> {
  const specifier = "ws";
  const module = (await import(specifier)) as { default: new (url: string) => SocketLike };
  return new module.default(url);
}

const DEFAULT_BACKOFF = [1000, 2000, 5000, 10_000, 30_000];

/**
 * One Socket Mode connection for one Slack app (v3 §3.2). Every envelope is acknowledged at once, before any work, so
 * Slack does not redeliver; the handlers then run without blocking the socket. A dropped connection reconnects.
 */
export class SocketModeClient {
  private socket: SocketLike | undefined;
  private stopped = true;
  private failures = 0;
  private readonly connect: (url: string) => SocketLike | Promise<SocketLike>;
  private readonly backoff: readonly number[];
  private readonly sleep: (ms: number) => Promise<void>;

  constructor(private readonly options: SocketModeOptions) {
    this.connect = options.connect ?? wsConnect;
    this.backoff = options.backoffMs ?? DEFAULT_BACKOFF;
    this.sleep = options.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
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
        this.failures = 0;
        return;
      } catch (error) {
        const wait = this.backoff[Math.min(this.failures, this.backoff.length - 1)]!;
        this.failures += 1;
        this.options.log(`slack socket: could not connect (${error instanceof Error ? error.message : String(error)}); retrying in ${wait} ms`);
        await this.sleep(wait);
      }
    }
  }

  private attach(socket: SocketLike): void {
    this.socket = socket;
    socket.on("message", (data: unknown) => {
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
    const dropped = (why: string) => {
      if (this.socket !== socket) return;
      this.socket = undefined;
      if (this.stopped) return;
      this.options.log(`slack socket: ${why}; reconnecting`);
      void this.open();
    };
    socket.on("close", () => dropped("closed"));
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
