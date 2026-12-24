/**
 * The moments of a call at which the agent is told something nobody said aloud: news from its work, and that the line went quiet. Read from when each side was last
 * heard and what is running, never from what was said.
 */

/** News waits for this long with nobody speaking after the person's words. */
export const NEWS_QUIET_MS = 3_000;
/** After the agent's own turn the floor is the person's: with 3 s here, news went in while the person was about to answer, and the agent answered its own question. */
export const NEWS_AFTER_AGENT_MS = 8_000;
/** On a call that never falls quiet it still gets through: after this long a moment without the agent's voice or a tool is enough, and after NEWS_LAST_MS one inside a turn that never closed. Never while they talk or wait for an answer, and never into a sentence of the agent's: that cuts it off. */
export const NEWS_HOLD_MS = 45_000;
export const NEWS_LAST_MS = 90_000;
/** They heard this much of a piece of news before they spoke over it: a phrase, enough to know what it is about. */
export const NEWS_HEARD_MS = 2_000;
/** The person's words wait on the agent for this long; after it they are not going to be answered. */
export const PERSON_WAITS_MS = 20_000;
/** This long with nothing said, playing, running or held is a line that went quiet. An Interactions model takes a quiet talk up by itself, so there it is longer. */
export const LINE_QUIET_MS = { bidi: 8_000, interactions: 20_000 } as const;
/** No sound for this long inside an open turn: the sentence is over, whatever the line says of the turn (a tool call can cut one off for good). */
export const SENTENCE_OVER_MS = 1_200;
/** Nobody heard for this long is a pause in which the call can move to another line. */
export const MOVE_QUIET_MS = 1_500;
/** Tool answers never wait longer than this for a sentence to end. */
export const ANSWER_HOLD_MAX_MS = 8_000;

export interface NewsMoment {
  readonly now: number;
  /** A tool runs, the agent's turn is open, or its voice is playing. */
  readonly agentTurn: boolean;
  /** The person is speaking, or their words wait on the agent. */
  readonly personTurn: boolean;
  /** They said something and the answer has not begun: news now would be told in its place. */
  readonly unanswered: boolean;
  /** When the agent was last heard, and the person, at the microphone or by their words (0: not yet). */
  readonly agentAt: number;
  readonly personAt: number;
  /** When the oldest news still held came in. */
  readonly since: number;
}

export function newsMayGo(at: NewsMoment): boolean {
  if (at.unanswered) return false;
  // They were heard this lately: they may not have finished, and the agent must not start over them.
  if (at.personAt && at.now - at.personAt < NEWS_QUIET_MS) return false;
  const quietFor = at.now - Math.max(at.agentAt, at.personAt);
  const quiet = !at.agentTurn && !at.personTurn && quietFor >= (at.agentAt > at.personAt ? NEWS_AFTER_AGENT_MS : NEWS_QUIET_MS);
  const held = at.now - at.since;
  // A line can say the voice fell quiet between two words of a sentence.
  if (at.now - at.agentAt < SENTENCE_OVER_MS) return false;
  return quiet || (held > NEWS_HOLD_MS && !at.agentTurn) || held > NEWS_LAST_MS;
}

/** How long the answers to the agent's tool calls still wait on a line where an answer sent into a sentence starts a turn that says it again. 0: they go now. */
export function answersWaitMs(at: { readonly now: number; readonly turnOpen: boolean; /** When its last sound arrived. */ readonly soundAt: number; readonly doneAt: number }): number {
  const quietFor = at.now - at.soundAt;
  const held = at.now - at.doneAt;
  if (!at.turnOpen || quietFor >= SENTENCE_OVER_MS || held >= ANSWER_HOLD_MAX_MS) return 0;
  return Math.max(1, Math.min(SENTENCE_OVER_MS - quietFor, ANSWER_HOLD_MAX_MS - held));
}

/** What a host turns into words for the agent when the line went quiet. */
export interface QuietLine {
  readonly seconds: number;
  /** Whose words were the last: the person's wait on the agent; its own may be half a sentence a tool call cut off. */
  readonly last: "agent" | "person" | "none";
}
