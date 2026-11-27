/**
 * Every place in the agent server that may hand a message to the gateway's send client without going through outbox material and the composer. Omer's rule
 * (R149, R12 of 2026-11-24: "I FORBID ANYTHING GOING TO THE USER WITHOUT GOING THROUGH THE OUTBOX"): every message to a person goes through the outbox and the
 * composer, templates included; the phone code is the gateway's own send and never passes the agent server. Pieces whose bytes are a contract (approval cards, action results, team invites, files, pictures, saved
 * files, reactions, an approved alert text) are fixed outbox material (`FixedPiece`), never a direct send. Anything else that sends is a bug, and
 * `send-paths-guard.test.ts` fails on it. Each entry names the file and the function (class.method, nested functions joined by dots) and why it may send
 * directly. The inventory, with what each path sends, is `docs/knowledge/send-paths-20261118.md`.
 */
export interface DirectSendException {
  file: string;
  fn: string;
  kind: "outbox" | "implementation" | "wrapper" | "template";
  why: string;
}

export const DIRECT_SEND_EXCEPTIONS: readonly DirectSendException[] = [
  { file: "router.ts", fn: "Router.flushOutbox.send.attempt", kind: "outbox", why: "the outbox's own send: carries out the composer's frozen decision for a moment, its words, its meme and its fixed pieces" },
  { file: "channel-sender.ts", fn: "ChannelSender.send", kind: "implementation", why: "the send client itself (inspector test chat or the gateway); every caller is listed here" },
  { file: "message-events.ts", fn: "MessageEvents.counting.send", kind: "wrapper", why: "counts sends for the inspector; it passes a send through, it starts none" },
  { file: "template-send.ts", fn: "sendOutOfWindowTemplate", kind: "template", why: "the outbox's own send of a template piece (a routine's offer, R151; the signup greeting, R12): no 24-hour window gate; it refuses anything that is not a template and is called only from the outbox's send" },
];

/**
 * Where routines and extensions live (R151: "routines must go through outbox too, no exception"): no direct send and no exception may sit under these, and a
 * routine's own contract checks run as dispatch guards of the outbox's send (dispatch-guards.ts). Paths are relative to the agent server's `src`.
 */
export const ROUTINE_PATHS: readonly string[] = ["routines/", "agent-extensions/", "proactive/", "nudges/", "ahead/", "onboarding"];

/**
 * Callers of `sendOutOfWindowTemplate` outside the outbox's own send: none (Omer R12, 2026-11-24). The signup greeting (SD12) and a routine's template (R151)
 * are fixed template pieces of the member's DM outbox (`Router.deliverTemplate`); the outbox's own send makes that call (`OUTBOX_TEMPLATE_SEND`).
 */
export const TEMPLATE_CALLERS: readonly { file: string; fn: string }[] = [];

/** Where the outbox itself sends a template piece the composer let go (`Router.deliverTemplate`), with no 24-hour window gate. */
export const OUTBOX_TEMPLATE_SEND: { file: string; fn: string } = { file: "router.ts", fn: "Router.flushOutbox.send.attempt" };
