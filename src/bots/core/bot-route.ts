import type { AnswerResult, DecisionEntry, InboundAnswer, PersonRoute } from "../../decision-types.js";

/**
 * One bot's decision route (`bot:<id>`) over an inner route (a FilePersonRoute at `<out>/<bot>/desk/`). It delivers an
 * entry only when its session is labelled with this bot, or the entry names `to: ["bot:<id>"]`; otherwise
 * `{delivered: false, ref: "other bot"}`.
 */
export class BotRoute implements PersonRoute {
  readonly id: string;

  constructor(
    readonly bot: string,
    private readonly inner: PersonRoute,
    private readonly botOfSession: (sessionId: string) => string | undefined,
  ) {
    this.id = `bot:${bot}`;
  }

  async deliver(entry: DecisionEntry): Promise<{ delivered: boolean; ref?: string; error?: string }> {
    const addressed = entry.to?.includes(this.id) === true;
    const ownSession = entry.sessionId !== undefined && this.botOfSession(entry.sessionId) === this.bot;
    if (!addressed && !ownSession) return { delivered: false, ref: "other bot" };
    return this.inner.deliver(entry);
  }

  start(sink: (answer: InboundAnswer) => Promise<AnswerResult>): void | Promise<void> {
    return this.inner.start?.(sink);
  }

  stop(): void | Promise<void> {
    return this.inner.stop?.();
  }
}
