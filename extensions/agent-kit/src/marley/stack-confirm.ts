// Extract of zygstinct apps/agent-server/src/stack-confirm.ts at 854edecba: only ConfirmJudge.
import type { ConversationKey } from "./store.js";

/** Runs the judgement; resolves to the raw structured answer (validated by the caller). `schema` defaults to the confirm's (the history read passes its own). */
export type ConfirmJudge = (input: { key: ConversationKey; system: string; prompt: string; schema?: Record<string, unknown> }, signal: AbortSignal) => Promise<unknown>;
