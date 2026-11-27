// Extract of zygstinct apps/agent-server/src/tasks/turn-asks.ts at 854edecba: only TurnAsk.
import { type AskValue } from "./result.js";

/**
 * The asks a chat turn handled itself (Omer, 2026-11-26, R4.4: every piece of an owner's request done with evidence or still owed, whether or not a worker
 * runs). The turn lists them with one typed call, `zs.asks.set {asks}` (the VM's asks_set tool queues it as an intent, like zs.state.set; LN01: nothing is read
 * out of its text), each with its status, kind and evidence as a worker's result carries them (tasks/result.ts). The server checks each done change against the
 * receipts of this turn's own intents (control_intent_receipts, after they were applied), stores the open ones, gives the composer a line for each it cannot
 * back, and shows the chat's later turns what is still owed until a turn closes it.
 */
export interface TurnAsk extends AskValue {
  /** The id of an ask still owed from an earlier turn of this chat (the <owed> block) that this entry finishes, or that they dropped. */
  closes?: string;
  /** With `closes`: they said they no longer want it (the turn's reading of their words). The entry is not an ask of its own. */
  dropped?: boolean;
}
