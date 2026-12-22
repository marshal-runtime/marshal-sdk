import https from "node:https";

/** One Slack Web API request, as the transport sees it. The token is the credential in the Authorization header. */
export interface SlackRequest {
  method: string;
  token?: string;
  body?: Record<string, unknown>;
  /** `apps.connections.open` and a few others only accept a form body. */
  form?: boolean;
  /** For a `response_url`: the full URL; `method` is then ignored. */
  url?: string;
}

export interface SlackResponse {
  status: number;
  retryAfterSeconds?: number;
  json: Record<string, unknown>;
}

export type SlackTransport = (request: SlackRequest) => Promise<SlackResponse>;

export class SlackError extends Error {
  constructor(
    readonly method: string,
    readonly code: string,
    readonly detail?: Record<string, unknown>,
  ) {
    super(`Slack ${method}: ${code}`);
    this.name = "SlackError";
  }
}

const MAX_RETRIES = 2;
const MAX_RETRY_WAIT_MS = 10_000;

/**
 * A Web API call's form body. Slack's read methods (`bots.info`, `users.info`, `users.lookupByEmail`, `conversations.info`,
 * `conversations.replies`) ignore a JSON body, so every method is sent as a form; objects and arrays (`blocks`) go as JSON text, which Slack reads.
 */
export function formBody(body: Record<string, unknown>): string {
  return new URLSearchParams(
    Object.entries(body)
      .filter(([, value]) => value !== undefined && value !== null)
      .map(([key, value]) => [key, typeof value === "string" ? value : typeof value === "object" ? JSON.stringify(value) : String(value)]),
  ).toString();
}

/** The content type and body the transport sends: a form for Web API calls, JSON for a `response_url`. */
export function requestShape(request: Pick<SlackRequest, "form" | "body">): { contentType: string; body: string } {
  return request.form
    ? { contentType: "application/x-www-form-urlencoded", body: formBody(request.body ?? {}) }
    : { contentType: "application/json; charset=utf-8", body: JSON.stringify(request.body ?? {}) };
}

/** The real transport over `node:https`. Tokens go in the header only and never into an error. */
export function httpsTransport(): SlackTransport {
  return (request) =>
    new Promise((resolve, reject) => {
      const url = new URL(request.url ?? `https://slack.com/api/${request.method}`);
      const { contentType, body } = requestShape(request);
      const req = https.request(
        {
          method: "POST",
          hostname: url.hostname,
          path: `${url.pathname}${url.search}`,
          headers: {
            "Content-Type": contentType,
            "Content-Length": Buffer.byteLength(body),
            ...(request.token ? { Authorization: `Bearer ${request.token}` } : {}),
          },
          timeout: 20_000,
        },
        (response) => {
          const chunks: Buffer[] = [];
          response.on("data", (chunk: Buffer) => chunks.push(chunk));
          response.on("end", () => {
            const text = Buffer.concat(chunks).toString("utf8");
            let json: Record<string, unknown> = {};
            try {
              const parsed: unknown = JSON.parse(text);
              if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) json = parsed as Record<string, unknown>;
            } catch {
              // A response_url answers plain text ("ok"); that is a success with no JSON.
              json = response.statusCode && response.statusCode < 300 ? { ok: true } : { ok: false, error: "bad_response" };
            }
            const retry = Number(response.headers["retry-after"]);
            resolve({ status: response.statusCode ?? 0, ...(Number.isFinite(retry) ? { retryAfterSeconds: retry } : {}), json });
          });
        },
      );
      req.on("timeout", () => req.destroy(new Error("Slack request timed out")));
      req.on("error", (error) => reject(new Error(`Slack request failed: ${error.message}`)));
      req.write(body);
      req.end();
    });
}

export interface SlackApiOptions {
  botToken: string;
  appToken: string;
  transport?: SlackTransport;
  sleep?: (ms: number) => Promise<void>;
}

/** The Slack Web API for one bot app: bot-token calls, app-token calls, and `response_url` posts. */
export class SlackApi {
  private readonly transport: SlackTransport;
  private readonly sleep: (ms: number) => Promise<void>;

  constructor(private readonly options: SlackApiOptions) {
    this.transport = options.transport ?? httpsTransport();
    this.sleep = options.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
  }

  async call<T = Record<string, unknown>>(method: string, args: Record<string, unknown> = {}, as: "bot" | "app" = "bot"): Promise<T & { ok: true }> {
    const token = as === "bot" ? this.options.botToken : this.options.appToken;
    for (let attempt = 0; ; attempt += 1) {
      const response = await this.transport({ method, token, body: args, form: true });
      if (response.status === 429 && attempt < MAX_RETRIES) {
        await this.sleep(Math.min((response.retryAfterSeconds ?? 1) * 1000, MAX_RETRY_WAIT_MS));
        continue;
      }
      if (response.status === 429) throw new SlackError(method, "ratelimited");
      if (response.json.ok !== true) throw new SlackError(method, typeof response.json.error === "string" ? response.json.error : "unknown_error", response.json);
      return response.json as T & { ok: true };
    }
  }

  /** A slash command's or interaction's `response_url`; only Slack's own host is accepted. */
  async postToUrl(responseUrl: string, body: Record<string, unknown>): Promise<void> {
    let url: URL;
    try {
      url = new URL(responseUrl);
    } catch {
      throw new SlackError("response_url", "invalid_url");
    }
    if (url.protocol !== "https:" || url.hostname !== "hooks.slack.com") throw new SlackError("response_url", "foreign_host");
    const response = await this.transport({ method: "response_url", url: url.toString(), body });
    if (response.status >= 300 || response.json.ok === false) throw new SlackError("response_url", typeof response.json.error === "string" ? response.json.error : `http_${response.status}`);
  }
}
