import * as fs from "node:fs";
import * as path from "node:path";

import type { Logger } from "./logger.js";
import type { Usage } from "./proxy.js";

/** config.ts parseModelId's shape, kept here so config.ts can import this module without a cycle. */
const parseModelId = (raw: string): string | null => (/^[a-z0-9][a-z0-9._-]{0,63}$/.test(raw) ? raw : null);

/**
 * Gemini behind the model proxy (the "Vertex route", named for its first upstream), for a model runtime that runs on the brand VM (the Antigravity
 * bridge): the VM gets a loopback base URL and a per-session key, never a credential. The proxy authenticates the key, allows a fixed set of model
 * paths, strips every client credential header, sends the call to Zyg's LiteLLM (its native Gemini pass-through, the only upstream since
 * 2026-11-24) with the LiteLLM key, charges the call's estimated cost to this calendar month's spend ledger (UTC) and refuses every call once that
 * month's spend reaches the monthly budget. The route is on when VERTEX_PROJECT and its monthly budget are set (production and staging set them).
 */
export interface VertexConfig {
  /** The project the route was authorized for; it turns the route on (no request goes to Google Cloud with it any more). */
  project: string;
  /** The only model ids a session may call. */
  models: readonly string[];
  /** Monthly budget in USD: a hard cap on the estimated spend of every Vertex call this server made in one calendar month, UTC (persisted in `spendFile`). */
  monthlySpendCapUsd: number;
  /** Held against the cap while a call is in flight, and charged when the call's real usage is unknown. */
  reserveUsd: number;
  prices: VertexPrices;
  spendFile: string;
  /**
   * VERTEX_LITELLM_URL (default `https://litellm.nolos.io`, Zyg's LiteLLM; decisions 2026-11-24): every call goes to its native Gemini pass-through
   * (`<origin>/gemini/v1beta/models/<model>:<action>`, Google AI Studio behind it) with the LiteLLM key. There is no other upstream.
   */
  litellm: string;
  /** SECRET_LITELLM_KEY: the Secret Manager name of the LiteLLM key (default `zs-litellm-key`, the same secret the Claude pool reads). */
  litellmKeySecret: string;
}

/** USD per million tokens. Estimates the operator sets (VERTEX_PRICES_PER_MTOK), not a price list: Google's real bill is the authority. */
export interface VertexPrices {
  input: number;
  cachedInput: number;
  output: number;
}

/**
 * Gemini 4 Neon defaults: an ESTIMATE for the spend cap ($3 input, $0.15 cached input, $15 output and thinking per million tokens). Change it with
 * VERTEX_PRICES_PER_MTOK="input,cached,output" when Google's published price differs.
 */
export const DEFAULT_VERTEX_PRICES: VertexPrices = { input: 3, cachedInput: 0.15, output: 15 };
const PROJECT = /^[a-z][a-z0-9-]{4,28}[a-z0-9]$/;

/** VERTEX_* settings; null when VERTEX_PROJECT is unset. A malformed setting fails startup naming the setting only. */
export function parseVertexConfig(env: Record<string, string | undefined>, stateDir: string): VertexConfig | null {
  const project = env.VERTEX_PROJECT?.trim() ?? "";
  if (!project) return null;
  if (!PROJECT.test(project)) throw new Error("VERTEX_PROJECT must be a GCP project id");
  const modelsRaw = env.VERTEX_MODELS?.trim() || "gemini-4-neon";
  const models = modelsRaw.split(",").map((item) => item.trim());
  if (models.length === 0 || models.length > 8 || models.some((model) => parseModelId(model) !== model || !model.startsWith("gemini-") || model.includes(".."))) {
    throw new Error("VERTEX_MODELS must be 1 to 8 gemini-* model ids");
  }
  const cap = Number(env.VERTEX_MONTHLY_SPEND_CAP_USD?.trim() ?? "");
  // A Vertex proxy without a monthly budget is refused: it is the only bound on pay-per-token spend.
  if (!env.VERTEX_MONTHLY_SPEND_CAP_USD?.trim() || !Number.isFinite(cap) || cap <= 0 || cap > 10_000) throw new Error("VERTEX_MONTHLY_SPEND_CAP_USD must be a positive number up to 10000 when VERTEX_PROJECT is set");
  const reserveRaw = env.VERTEX_CALL_RESERVE_USD?.trim();
  const reserve = reserveRaw ? Number(reserveRaw) : 2;
  if (!Number.isFinite(reserve) || reserve <= 0 || reserve > cap) throw new Error("VERTEX_CALL_RESERVE_USD must be a positive number not above the cap");
  let prices = DEFAULT_VERTEX_PRICES;
  const pricesRaw = env.VERTEX_PRICES_PER_MTOK?.trim();
  if (pricesRaw) {
    const parts = pricesRaw.split(",").map((item) => Number(item.trim()));
    if (parts.length !== 3 || parts.some((value) => !Number.isFinite(value) || value < 0 || value > 1000)) throw new Error("VERTEX_PRICES_PER_MTOK must be input,cached,output in USD per million tokens");
    prices = { input: parts[0]!, cachedInput: parts[1]!, output: parts[2]! };
  }
  const spendFile = env.VERTEX_SPEND_FILE?.trim() || path.join(stateDir, "vertex-spend.json");
  if (!path.isAbsolute(spendFile)) throw new Error("VERTEX_SPEND_FILE must be an absolute path");
  const litellm = litellmOrigin(env.VERTEX_LITELLM_URL) ?? DEFAULT_LITELLM_URL;
  const litellmKeySecret = env.SECRET_LITELLM_KEY?.trim() || "zs-litellm-key";
  if (!/^[A-Za-z0-9_-]{1,255}$/.test(litellmKeySecret)) throw new Error("SECRET_LITELLM_KEY must be a Secret Manager secret name");
  return { project, models, monthlySpendCapUsd: cap, reserveUsd: reserve, prices, spendFile, litellm, litellmKeySecret };
}

export const DEFAULT_LITELLM_URL = "https://litellm.nolos.io";

/** VERTEX_LITELLM_URL: unset or empty is null (the default origin); anything else must be a bare https origin. */
function litellmOrigin(raw: string | undefined): string | null {
  const value = raw?.trim();
  if (!value) return null;
  let url: URL;
  try { url = new URL(value); } catch { throw new Error("VERTEX_LITELLM_URL must be an https origin"); }
  if (url.protocol !== "https:" || url.username || url.password || url.search || url.hash || (url.pathname !== "/" && url.pathname !== "")) throw new Error("VERTEX_LITELLM_URL must be an https origin");
  return url.origin;
}

/** The upstream of one allowed call: LiteLLM's Gemini pass-through; the host is fixed by the configuration, never by the request. */
export function vertexUpstreamUrl(config: Pick<VertexConfig, "litellm">, model: string, action: VertexAction, sse: boolean): string {
  // LiteLLM's Gemini pass-through takes the same request and answers in the same format (usageMetadata, SSE) as Vertex did; the model path is AI Studio's.
  return `${config.litellm}/gemini/v1beta/models/${model}:${action}${sse ? "?alt=sse" : ""}`;
}

export type VertexAction = "streamGenerateContent" | "generateContent" | "countTokens";
const VERTEX_PATH = /^\/vertex\/v1beta1\/publishers\/google\/models\/([a-z0-9][a-z0-9.-]{0,62}):(streamGenerateContent|generateContent|countTokens)$/;

/**
 * Parses the raw request target of a Vertex call. Only `/vertex/v1beta1/publishers/google/models/<allowed model>:<action>` with no query, or with
 * exactly `alt=sse` on streamGenerateContent. Anything else (another resource, an encoded character, a dot segment, an extra parameter) is null.
 */
export function parseVertexTarget(rawUrl: string, models: readonly string[]): { model: string; action: VertexAction; sse: boolean } | null {
  if (rawUrl.length > 512 || /[%\\]/.test(rawUrl)) return null;
  const query = rawUrl.indexOf("?");
  const pathname = query < 0 ? rawUrl : rawUrl.slice(0, query);
  const search = query < 0 ? null : rawUrl.slice(query + 1);
  const match = VERTEX_PATH.exec(pathname);
  if (!match) return null;
  const model = match[1]!;
  const action = match[2] as VertexAction;
  if (model.includes("..") || !models.includes(model)) return null;
  if (search !== null && !(search === "alt=sse" && action === "streamGenerateContent")) return null;
  return { model, action, sse: search === "alt=sse" };
}

/** Top-level request fields a generate or count call may carry. `cachedContent` (a resource name in this project), `labels` and anything else are refused. */
const BODY_FIELDS = new Set(["contents", "systemInstruction", "tools", "toolConfig", "generationConfig", "safetySettings"]);
/** Tool kinds a call may declare: function declarations only (no retrieval against a datastore of this project, no billed search grounding). */
const TOOL_FIELDS = new Set(["functionDeclarations"]);

/** Why the body may not be forwarded with this server's credential, or null when it may. */
export function vertexBodyRefusal(body: Buffer): string | null {
  let parsed: unknown;
  try { parsed = JSON.parse(body.toString("utf8")); } catch { return "request is not JSON"; }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return "request is not a JSON object";
  for (const key of Object.keys(parsed)) if (!BODY_FIELDS.has(key)) return `field ${key.slice(0, 40)} is not allowed`;
  const tools = (parsed as { tools?: unknown }).tools;
  if (tools !== undefined) {
    if (!Array.isArray(tools)) return "tools must be a list";
    for (const tool of tools) {
      if (!tool || typeof tool !== "object" || Array.isArray(tool)) return "a tool must be an object";
      for (const key of Object.keys(tool)) if (!TOOL_FIELDS.has(key)) return `tool ${key.slice(0, 40)} is not allowed`;
    }
  }
  return null;
}

/** Estimated USD of one call from its Vertex usage (Usage: input excludes cached tokens; output includes thinking tokens). */
export function estimateVertexCostUsd(usage: Usage, prices: VertexPrices): number {
  return (usage.inputTokens * prices.input + usage.cacheReadTokens * prices.cachedInput + usage.outputTokens * prices.output) / 1_000_000;
}

/** About four characters of ASCII text per token: the estimate the ledger uses for text whose tokens Vertex did not report. */
const CHARS_PER_TOKEN = 4;
/** Tokens Gemini counts for one image part at its highest image resolution; an inline media part is charged this, never its base64 length. */
const MEDIA_PART_TOKENS = 1120;
/**
 * Output tokens a second that no Gemini model is taken to exceed, thinking included: the stated speed behind the bound on a call's unseen output.
 * Gemini's observed output speeds are a few hundred tokens a second, so the bound sits above them.
 */
export const VERTEX_MAX_OUTPUT_TOKENS_PER_SECOND = 1000;
/** How long Google may go on generating after the call went away (closed, aborted, cut) before it stops. */
export const VERTEX_STOP_GRACE_MS = 2000;
/** Gemini's largest output of one call, thinking included: the output limit of a request that sets none of its own. */
export const VERTEX_MODEL_MAX_OUTPUT_TOKENS = 65_536;

function nonAsciiChars(text: string): number {
  let other = 0;
  for (let i = 0; i < text.length; i += 1) if (text.charCodeAt(i) > 0x7f) other += 1;
  return other;
}

/**
 * The request's counted input: the tokens of a generate request estimated from its own JSON (every string and field name, ASCII at four characters
 * a token and every other character, Hebrew or emoji, as a token of its own; each inline media part at an image's highest-resolution 1,120), for a
 * call whose prompt tokens Vertex never reported (closed, cut or never answered). An estimate that leans high (field names and JSON text count as
 * prompt), never a price list: Google's bill is the authority. A video or audio part counts as one image, which can be below its real tokens.
 */
export function countedInputTokens(body: Buffer | string): number {
  const text = typeof body === "string" ? body : body.toString("utf8");
  let ascii = 0;
  let other = 0;
  let media = 0;
  const add = (value: string): void => {
    const wide = nonAsciiChars(value);
    other += wide;
    ascii += value.length - wide;
  };
  let parsed: unknown;
  try { parsed = JSON.parse(text); } catch { add(text); return Math.ceil(ascii / CHARS_PER_TOKEN) + other; }
  const walk = (value: unknown): void => {
    if (typeof value === "string") add(value);
    else if (typeof value === "number" || typeof value === "boolean") add(String(value));
    else if (Array.isArray(value)) for (const item of value) walk(item);
    else if (value && typeof value === "object") {
      for (const [key, item] of Object.entries(value)) {
        if (key === "inlineData" || key === "fileData") { media += 1; continue; }
        add(key);
        walk(item);
      }
    }
  };
  walk(parsed);
  return Math.ceil(ascii / CHARS_PER_TOKEN) + other + media * MEDIA_PART_TOKENS;
}

/**
 * The request's own output limit: `generationConfig.maxOutputTokens` plus `thinkingConfig.thinkingBudget` when both are set as counts; otherwise
 * Gemini's largest output (a request with no limit, a thinking level or a dynamic budget may think up to it).
 */
export function requestOutputLimit(body: Buffer | string): number {
  let parsed: unknown;
  try { parsed = JSON.parse(typeof body === "string" ? body : body.toString("utf8")); } catch { return VERTEX_MODEL_MAX_OUTPUT_TOKENS; }
  const config = (parsed as { generationConfig?: { maxOutputTokens?: unknown; thinkingConfig?: { thinkingBudget?: unknown } } } | null)?.generationConfig;
  const count = (raw: unknown): number | null => (typeof raw === "number" && Number.isFinite(raw) && raw >= 0 ? Math.ceil(raw) : null);
  const max = count(config?.maxOutputTokens);
  const thinking = count(config?.thinkingConfig?.thinkingBudget);
  return max !== null && thinking !== null ? max + thinking : VERTEX_MODEL_MAX_OUTPUT_TOKENS;
}

/**
 * The most output (thinking included) a call that ended without its final totals may be billed for: its own output limit, or what the time since
 * it was sent allows (plus `VERTEX_STOP_GRACE_MS` for Google to notice it went away) at `VERTEX_MAX_OUTPUT_TOKENS_PER_SECOND`, whichever is less.
 */
export function vertexOutputBound(limit: number, elapsedMs: number): number {
  return Math.min(limit, Math.ceil(((Math.max(0, elapsedMs) + VERTEX_STOP_GRACE_MS) * VERTEX_MAX_OUTPUT_TOKENS_PER_SECOND) / 1000));
}

/** What a call with no answer at all is charged: its counted input and the output bound. */
export function nothingBackUsage(countedInput: number, outputBound: number, model: string | null = null): Usage {
  return { model, inputTokens: countedInput, outputTokens: Math.max(0, outputBound), cacheWriteTokens: 0, cacheReadTokens: 0 };
}

/** Collects `usageMetadata` from a Vertex response (SSE `data:` lines, a JSON object or a JSON array of chunks) without keeping its content. */
export class VertexUsageParser {
  readonly usage: Usage = { model: null, inputTokens: 0, outputTokens: 0, cacheWriteTokens: 0, cacheReadTokens: 0 };
  /** True once a usageMetadata block was read. */
  seen = false;
  errorStatus: string | null = null;
  private tail = "";
  private body: Buffer[] = [];
  private bodyBytes = 0;
  /** Characters of answer received so far (text, thought text and function calls of every candidate part), counted, never kept. */
  private outputChars = 0;
  /** A non-streamed body that parsed as a response: false for one cut before its end. */
  private parsed = false;
  private finished = false;

  constructor(private readonly sse: boolean) {}

  push(chunk: Buffer): void {
    if (!this.sse) {
      if (this.bodyBytes < 8 * 1024 * 1024) this.body.push(chunk);
      this.bodyBytes += chunk.length;
      return;
    }
    this.tail += chunk.toString("utf8");
    let newline: number;
    while ((newline = this.tail.indexOf("\n")) >= 0) {
      this.line(this.tail.slice(0, newline).trim());
      this.tail = this.tail.slice(newline + 1);
    }
    // A line longer than 8 MiB is not a usage line worth keeping in memory.
    if (this.tail.length > 8 * 1024 * 1024) this.tail = "";
  }

  /** The totals read; calling it again reads nothing twice. */
  finish(): Usage {
    if (this.finished) return this.usage;
    this.finished = true;
    if (this.sse) this.line(this.tail.trim());
    else {
      try {
        const value = JSON.parse(Buffer.concat(this.body).toString("utf8")) as unknown;
        for (const item of Array.isArray(value) ? value : [value]) this.apply(item);
        this.parsed = true;
      } catch { /* not a response body, or one cut before its end */ }
    }
    return this.usage;
  }

  /**
   * What a call that ended without its final totals (closed, cut, never finished, or answered with no usage) is charged: the prompt tokens Vertex
   * reported, else `countedInput` (the request's own count, `countedInputTokens`); and for output the largest of what Vertex reported, what was
   * received so far (its characters, or a cut non-streamed body's bytes, at four a token) and `outputBound` (`vertexOutputBound`: Google may have
   * generated more than it sent, thinking included, before it stopped).
   */
  known(countedInput: number, outputBound = 0): Usage {
    const usage = this.finish();
    const received = Math.ceil((this.sse || this.parsed ? this.outputChars : this.bodyBytes) / CHARS_PER_TOKEN);
    return {
      model: usage.model,
      inputTokens: this.seen ? usage.inputTokens : countedInput,
      cacheReadTokens: this.seen ? usage.cacheReadTokens : 0,
      cacheWriteTokens: 0,
      outputTokens: Math.max(usage.outputTokens, received, outputBound),
    };
  }

  private line(text: string): void {
    if (!text.startsWith("data:")) return;
    try { this.apply(JSON.parse(text.slice(5).trim()) as unknown); } catch { /* partial or non-JSON event */ }
  }

  private apply(value: unknown): void {
    if (!value || typeof value !== "object") return;
    const chunk = value as { modelVersion?: unknown; usageMetadata?: Record<string, unknown>; error?: { status?: unknown }; candidates?: unknown };
    if (typeof chunk.error?.status === "string") this.errorStatus = chunk.error.status.slice(0, 64);
    if (typeof chunk.modelVersion === "string") this.usage.model = chunk.modelVersion.slice(0, 64);
    // Streamed parts are deltas: their lengths add up to the answer received so far.
    if (Array.isArray(chunk.candidates)) {
      for (const candidate of chunk.candidates as { content?: { parts?: unknown } }[]) {
        const parts = candidate?.content?.parts;
        if (!Array.isArray(parts)) continue;
        for (const part of parts as { text?: unknown; functionCall?: unknown }[]) {
          if (typeof part?.text === "string") this.outputChars += part.text.length;
          if (part?.functionCall !== undefined) this.outputChars += JSON.stringify(part.functionCall)?.length ?? 0;
        }
      }
    }
    const meta = chunk.usageMetadata;
    if (!meta || typeof meta !== "object") return;
    const count = (name: string): number => {
      const raw = meta[name];
      return typeof raw === "number" && Number.isFinite(raw) && raw >= 0 ? raw : 0;
    };
    // Each streamed chunk carries the running totals: the latest block wins, never a sum.
    const prompt = count("promptTokenCount");
    const cached = Math.min(count("cachedContentTokenCount"), prompt);
    this.usage.inputTokens = prompt - cached;
    this.usage.cacheReadTokens = cached;
    this.usage.outputTokens = count("candidatesTokenCount") + count("thoughtsTokenCount") + count("toolUsePromptTokenCount");
    this.seen = true;
  }
}

export interface VertexSpendSnapshot {
  /** The calendar month (UTC, `YYYY-MM`) the spend belongs to. */
  month: string;
  spentUsd: number;
  reservedUsd: number;
  capUsd: number;
  calls: number;
}

/**
 * Why the budget has no room for a call: `budget` = the month's spend reached the budget; `ledger` = the ledger could not be written, so every call is
 * refused until a restart with a writable ledger, whatever was spent. Carried beside the month into the fallback's INFO lines and a failed run's reason.
 */
export type VertexRefusalKind = "budget" | "ledger";
export interface VertexBudgetRefusal {
  month: string;
  kind: VertexRefusalKind;
}
/** `room`: whether one more call fits now; `kind` is present exactly when it does not. */
export interface VertexBudgetRoom {
  room: boolean;
  month: string;
  kind?: VertexRefusalKind;
}

/**
 * This calendar month's Vertex spend (UTC) against the monthly budget, persisted with its month so a restart keeps it and a new month starts at zero.
 * One server process owns the file. A call reserves `reserveUsd` before it is forwarded (refused when spent plus every reservation plus this one would
 * pass the budget) and ends exactly once: settled with its estimated cost (a call that ended without its totals is priced by what is known of it,
 * `VertexUsageParser.known`, never by the whole reservation) or released when it certainly cost nothing. Each caller logs that end in one line
 * (`proxy.vertex_call`; the proxy's /vertex route is the only caller). The ledger fails closed: an unreadable file at start throws, and a failed write refuses every later
 * call. A file without a month (written before the budget was monthly) counts as this month's.
 * Known limit: a single call costing more than its reservation can pass the budget by that difference, never more than the calls then in flight; a call
 * reserved in one month and settled in the next is charged to the new month; a call that ended without its totals is charged a stated output bound
 * (`vertexOutputBound`), which a model faster than 1,000 tokens a second, or a video or audio part, can exceed.
 */
/** The share of the budget past which the spend is reported once a month (vertex.spend_cap_near), and how often a reached budget is reported while it refuses. */
const SPEND_NEAR_FRACTION = 0.8;
const SPEND_REACHED_LOG_MS = 3_600_000;
const MONTH = /^\d{4}-(0[1-9]|1[0-2])$/;

export class VertexSpendCap {
  private month: string;
  private spent = 0;
  private reserved = 0;
  private calls = 0;
  private broken: string | null = null;
  private nearLogged = false;
  private reachedLoggedAt: number | null = null;

  /**
   * `capUsd` is the monthly budget. `logger`: where a failed ledger write is reported at ERROR, once, when it happens (every later call is then refused
   * with 402); the month's spend first crossing 80% of the budget at INFO (`vertex.spend_cap_near`, once a month per process); and the month's budget
   * reached (its own spend leaves no room for one more call) at INFO (`vertex.spend_cap_reached`, at most once an hour while calls are refused): at
   * the settle that spent the last room, then at a refused `reserve` or a `room` that finds no room (a model choice that finds no room falls back to
   * Claude and never reserves). Both are the budget working as designed (OB01, INFO) and reach a monitor by name through the export's `log_filter`
   * (OB02; the datadog unit's terragrunt.hcl and monitors.json `vertex-budget-reached`, which counts the last 2 hours, so the hourly line keeps it on
   * while calls are refused). Past the budget
   * every Gemini call is refused until the month ends or the budget is raised; those per-call refusals are the callers' INFO lines.
   */
  constructor(private readonly options: { capUsd: number; reserveUsd: number; file: string | null; now?: () => number; logger?: Pick<Logger, "error" | "info"> }) {
    this.month = this.currentMonth();
    if (options.file) this.load(options.file);
    this.noteNear();
  }

  private currentMonth(): string {
    return new Date((this.options.now ?? Date.now)()).toISOString().slice(0, 7);
  }

  /** A new calendar month starts the ledger at zero; calls in flight keep their reservations. */
  private roll(): void {
    const month = this.currentMonth();
    if (month === this.month) return;
    this.month = month;
    this.spent = 0;
    this.calls = 0;
    this.nearLogged = false;
    this.reachedLoggedAt = null;
  }

  private load(file: string): void {
    let raw: string;
    try {
      raw = fs.readFileSync(file, "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
      throw new Error("vertex spend ledger is unreadable");
    }
    const parsed = (() => { try { return JSON.parse(raw) as { month?: unknown; spentUsd?: unknown; calls?: unknown }; } catch { return null; } })();
    if (!parsed || typeof parsed.spentUsd !== "number" || !Number.isFinite(parsed.spentUsd) || parsed.spentUsd < 0) throw new Error("vertex spend ledger is malformed");
    if (parsed.month !== undefined && (typeof parsed.month !== "string" || !MONTH.test(parsed.month))) throw new Error("vertex spend ledger is malformed");
    // An earlier month's spend is not this month's: the ledger starts at zero (the file is rewritten by the next call).
    if (typeof parsed.month === "string" && parsed.month !== this.month) return;
    this.spent = parsed.spentUsd;
    this.calls = typeof parsed.calls === "number" && Number.isSafeInteger(parsed.calls) && parsed.calls >= 0 ? parsed.calls : 0;
  }

  snapshot(): VertexSpendSnapshot {
    this.roll();
    return { month: this.month, spentUsd: this.spent, reservedUsd: this.reserved, capUsd: this.options.capUsd, calls: this.calls };
  }

  /**
   * Whether the month's budget has room for one more call now (the check `reserve` makes, without taking anything), with the month it read. A
   * model choice asks it before it picks a Gemini model, so a run or turn starts on its Claude model instead of on a refused one.
   */
  room(): VertexBudgetRoom {
    this.roll();
    const kind: VertexRefusalKind | null = this.broken ? "ledger" : this.full() ? "budget" : null;
    // A turn or run that finds no room falls back to Claude and never calls reserve(), so the month's reached line is noted here too.
    if (kind === "budget") this.noteReached();
    return kind ? { room: false, month: this.month, kind } : { room: true, month: this.month };
  }

  private full(): boolean {
    return this.spent + this.reserved + this.options.reserveUsd > this.options.capUsd;
  }

  /** The month's own spend leaves no room for one more call, whatever is in flight: the budget is reached, not only busy. */
  private spentOut(): boolean {
    return this.spent + this.options.reserveUsd > this.options.capUsd;
  }

  /** Why no call may start now, or null after the call's reservation was taken (synchronously, so two calls cannot both pass one check). */
  reserve(): string | null {
    if (this.broken) return this.broken;
    this.roll();
    if (this.full()) {
      this.noteReached();
      return `vertex monthly spend cap reached (spent ${this.spent.toFixed(4)} of ${this.options.capUsd} USD in ${this.month})`;
    }
    this.reserved += this.options.reserveUsd;
    return null;
  }

  /**
   * Ends a reserved call: charges `costUsd`, or the reservation itself when the cost is not a number (null; no caller of this server passes one now:
   * a call that ended without its totals is priced by what is known of it, `VertexUsageParser.known`).
   */
  settle(costUsd: number | null): number {
    this.reserved = Math.max(0, this.reserved - this.options.reserveUsd);
    this.roll();
    const known = costUsd !== null && Number.isFinite(costUsd) && costUsd >= 0;
    const charged = known ? costUsd : this.options.reserveUsd;
    this.spent += charged;
    this.calls += 1;
    this.persist();
    this.noteNear();
    // The call that spent the month's last room notes it at once, so the line does not wait for a later call that may never come.
    this.noteReached();
    return charged;
  }

  private noteNear(): void {
    if (this.nearLogged || this.spent < SPEND_NEAR_FRACTION * this.options.capUsd) return;
    this.nearLogged = true;
    this.options.logger?.info("vertex.spend_cap_near", { month: this.month, spentUsd: this.spent, capUsd: this.options.capUsd, calls: this.calls });
  }

  /** Logs the month's budget reached, at most once an hour, only when the month's own spend leaves no room (calls in flight alone never do). */
  private noteReached(): void {
    if (this.broken || !this.spentOut()) return;
    const now = (this.options.now ?? Date.now)();
    if (this.reachedLoggedAt !== null && now - this.reachedLoggedAt < SPEND_REACHED_LOG_MS) return;
    this.reachedLoggedAt = now;
    this.options.logger?.info("vertex.spend_cap_reached", { month: this.month, spentUsd: this.spent, capUsd: this.options.capUsd, calls: this.calls });
  }

  /** Ends a reserved call that certainly cost nothing (refused before it was sent, or a provider error answer). */
  release(): void {
    this.reserved = Math.max(0, this.reserved - this.options.reserveUsd);
  }

  private persist(): void {
    const file = this.options.file;
    if (!file) return;
    const tmp = `${file}.${process.pid}.tmp`;
    try {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(tmp, JSON.stringify({ month: this.month, spentUsd: this.spent, calls: this.calls, capUsd: this.options.capUsd, updatedAt: new Date((this.options.now ?? Date.now)()).toISOString() }), { mode: 0o600 });
      fs.renameSync(tmp, file);
    } catch (error) {
      // A spend that cannot be recorded cannot be bounded: every later call is refused until the server restarts with a readable ledger.
      if (!this.broken) this.options.logger?.error("vertex.spend_ledger_write_failed", { code: (error as NodeJS.ErrnoException).code ?? "unknown", spentUsd: this.spent, calls: this.calls, capUsd: this.options.capUsd });
      this.broken = "vertex spend ledger could not be written";
    }
  }
}

/** A Google access token for this server only. Never handed to a VM, a prompt or a log. */
export interface VertexAuth {
  headers(): Promise<Record<string, string>>;
}

/**
 * The LiteLLM key as `x-goog-api-key` (its Gemini pass-through refuses a Bearer key), read from Secret Manager and kept for five minutes so a
 * rotated key is picked up without a restart. A missing or empty key throws: the proxy answers 502 and charges nothing.
 */
export function liteLlmAuth(secrets: { get(name: string): Promise<string | null> }, name: string, now: () => number = Date.now): VertexAuth {
  let cached: { key: string; at: number } | null = null;
  return {
    headers: async () => {
      if (!cached || now() - cached.at > 300_000) {
        const key = (await secrets.get(name))?.trim();
        if (!key) throw new Error(`LiteLLM key secret ${name} has no value`);
        cached = { key, at: now() };
      }
      return { "x-goog-api-key": cached.key };
    },
  };
}
