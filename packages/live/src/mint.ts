/**
 * The server's end: makes a call and the one-use token a client opens it with. The key stays in this process.
 * gateway.base is a Gemini pass-through (LiteLLM's /gemini) or Google's own endpoint.
 */
import type { LiveTicket } from "./wire.js";

export interface LiveGateway {
  readonly base: string;
  readonly key: string;
}

export interface LiveTool {
  readonly name: string;
  readonly description: string;
  /** JSON schema with lower-case types. */
  readonly parameters?: Record<string, unknown>;
}

export interface LiveSetup {
  readonly model?: string;
  readonly instructions: string;
  readonly tools: readonly LiveTool[];
  /** What the call opens knowing. A duplex call takes no text later, so everything it must know at the start goes here. */
  readonly opening?: string;
  readonly voice?: string;
  readonly thinking?: "minimal" | "low" | "medium" | "high";
  readonly expiresAt?: string;
  /** Also a listen-only line that writes down every word they say, for a call whose hands act on them (see LiveTicket.ears). */
  readonly ears?: boolean;
}

export const DUPLEX_MODEL = "gemini-live-duplex-1";
export const BIDI_MODEL = "gemini-4-live";
export const EARS_MODEL = "gemini-3.5-transcribe-live";
export const DEFAULT_VOICE = "Charon";
const GOOGLE = "wss://generativelanguage.googleapis.com";
const BIDI_SOCKET = `${GOOGLE}/ws/google.ai.generativelanguage.v1alpha.GenerativeService.BidiGenerateContentConstrained`;
const TIMEOUT_MS = 12_000;
/** The ears' line may drop and be opened again within one call. */
const EARS_USES = 20;

export class LiveMintError extends Error {
  constructor(readonly stage: "create" | "token", readonly status: number, readonly detail: string) {
    super(`The voice model refused the call (${stage}, HTTP ${status}).`);
    this.name = "LiveMintError";
  }
}

const upperTypes = (value: unknown): unknown =>
  Array.isArray(value)
    ? value.map(upperTypes)
    : typeof value === "object" && value !== null
      ? Object.fromEntries(Object.entries(value).map(([key, inner]) => [key, key === "type" && typeof inner === "string" ? inner.toUpperCase() : upperTypes(inner)]))
      : value;

export async function mintLiveCall(gateway: LiveGateway, setup: LiveSetup, fetchFn: typeof fetch = fetch): Promise<LiveTicket> {
  const model = (setup.model ?? DUPLEX_MODEL).replace(/^models\//, "");
  const expiresAt = setup.expiresAt ?? new Date(Date.now() + 30 * 60_000).toISOString();
  const voice = setup.voice ?? DEFAULT_VOICE;
  const post = async (path: string, body: unknown, stage: "create" | "token"): Promise<Record<string, unknown>> => {
    const response = await fetchFn(new URL(path, gateway.base).href, {
      method: "POST",
      headers: { "x-goog-api-key": gateway.key, "content-type": "application/json" },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    // oxlint-disable-next-line zygstinct/no-swallowed-catch -- the refusal is reported with its status either way; the body is only a hint for the message
    if (!response.ok) throw new LiveMintError(stage, response.status, (await response.text().catch(() => "")).slice(0, 300));
    return (await response.json()) as Record<string, unknown>;
  };
  // As a duplex call's create-time input, an opening that says to speak first was often followed by 10 s to over 40 s of silence (bench/greeting.ts).
  const instructions = setup.opening?.trim() ? `${setup.instructions}\n\n${setup.opening}` : setup.instructions;
  const rates = { inputRate: 16_000, outputRate: 24_000 };
  // The call is worth having without them, so a refusal is told and not thrown.
  const ears: Promise<Pick<LiveTicket, "ears" | "earsRefused">> = !setup.ears
    ? Promise.resolve({})
    : post(
        "/gemini/v1alpha/auth_tokens",
        { uses: EARS_USES, expireTime: expiresAt, newSessionExpireTime: expiresAt, bidiGenerateContentSetup: { model: `models/${EARS_MODEL}`, generationConfig: { responseModalities: ["TEXT"] }, inputAudioTranscription: {} } },
        "token",
      ).then(
        ({ name }) => (typeof name === "string" ? { ears: { protocol: "ears", model: EARS_MODEL, token: name, socketUrl: BIDI_SOCKET, expiresAt, ...rates } } : { earsRefused: "no token name" }),
        (error: unknown) => ({ earsRefused: error instanceof LiveMintError ? `${error.message} ${error.detail}` : String(error) }),
      );
  if (model === DUPLEX_MODEL) {
    const created = await post(
      "/gemini/v1beta/interactions",
      {
        model,
        input_mode: "silent",
        store: false,
        system_instruction: instructions,
        ...(setup.tools.length ? { tools: setup.tools.map((tool) => ({ type: "function", ...tool })) } : {}),
        generation_config: { speech_config: [{ voice }], thinking_level: setup.thinking ?? "low" },
      },
      "create",
    );
    const interactionId = typeof created.id === "string" ? created.id : "";
    if (!interactionId) throw new LiveMintError("create", 200, "no interaction id");
    const minted = await post(`/gemini/v1beta/interactions/${encodeURIComponent(interactionId)}/auth_tokens`, { expire_time: expiresAt }, "token");
    if (typeof minted.auth_token !== "string") throw new LiveMintError("token", 200, "no auth_token");
    return { protocol: "interactions", model, interactionId, token: minted.auth_token, socketUrl: `${GOOGLE}/v1beta/interactions/live`, expiresAt, ...rates, ...(await ears) };
  }
  const minted = await post(
    "/gemini/v1alpha/auth_tokens",
    {
      uses: 1,
      expireTime: expiresAt,
      bidiGenerateContentSetup: {
        model: `models/${model}`,
        generationConfig: {
          responseModalities: ["AUDIO"],
          speechConfig: { voiceConfig: { prebuiltVoiceConfig: { voiceName: voice } } },
          ...(setup.thinking ? { thinkingConfig: { thinkingLevel: setup.thinking.toUpperCase() } } : {}),
        },
        systemInstruction: { parts: [{ text: instructions }] },
        ...(setup.tools.length ? { tools: [{ functionDeclarations: setup.tools.map((tool) => upperTypes(tool)) }] } : {}),
        inputAudioTranscription: {},
        outputAudioTranscription: {},
        contextWindowCompression: { slidingWindow: {} },
      },
    },
    "token",
  );
  if (typeof minted.name !== "string") throw new LiveMintError("token", 200, "no token name");
  return { protocol: "bidi", model, token: minted.name, socketUrl: BIDI_SOCKET, expiresAt, ...rates, ...(await ears) };
}
