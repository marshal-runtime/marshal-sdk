// The desk's types, with no imports, so a type-only reader (`@marshal/sdk/bots`'s declarations) needn't reach
// `@marshal/runtime` through `decisions.ts`.
export type DecisionKind = "decision" | "question" | "gap";

export interface DecisionOption {
  title: string;
  description?: string;
}

export interface DecisionAnswer {
  /** The option picked, when the person picked one. */
  choice?: number;
  /** The option's title, or the person's own words. */
  text: string;
  by: { personId?: string; name?: string };
  route: string;
  at: string;
}

/** One record of the run: a decision a session took, a question for a person, or a gap. */
export interface DecisionEntry {
  id: string;
  kind: DecisionKind;
  text: string;
  /** For a question: the default the session went ahead with. */
  defaultTaken?: string;
  ref?: string;
  options?: DecisionOption[];
  recommendedIndex?: number;
  /** askUser: the session waits for this answer as its next message. */
  asked?: boolean;
  /** Which route(s) to deliver to (route ids); all routes when omitted. */
  to?: string[];
  sessionId?: string;
  sessionTitle?: string;
  runId: string;
  host: string;
  createdAt: string;
  status: "recorded" | "open" | "answered";
  answer?: DecisionAnswer;
  deliveries: { route: string; delivered: boolean; ref?: string; error?: string }[];
}

/** An answer coming back from a person through a route. */
export interface InboundAnswer {
  questionId: string;
  /** Index into the question's options. */
  choice?: number;
  /** Free text, or the option title. */
  text?: string;
  by?: { personId?: string; name?: string };
  route: string;
}

export interface AnswerResult {
  accepted: boolean;
  error?: string;
  /** The session message the answer became. */
  messageId?: string;
}

/**
 * Carries records and questions to people and brings their answers back. A route is a channel: a file folder (here),
 * a test double (here), WhatsApp for Marley, or a specific Marshal instance (the link adds that one). `deliver` sends
 * one entry; a route that can hear answers calls the sink it got in `start`.
 */
export interface PersonRoute {
  readonly id: string;
  deliver(entry: DecisionEntry): Promise<{ delivered: boolean; ref?: string; error?: string }>;
  start?(sink: (answer: InboundAnswer) => Promise<AnswerResult>): void | Promise<void>;
  stop?(): void | Promise<void>;
}
