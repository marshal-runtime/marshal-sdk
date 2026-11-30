import type { AnswerResult, DecisionEntry, InboundAnswer, PersonRoute } from "../../decisions.js";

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
    void entry; void this.inner; void this.botOfSession;
    throw new Error("not implemented yet (Lane A core)");
  }

  start(sink: (answer: InboundAnswer) => Promise<AnswerResult>): void | Promise<void> {
    return this.inner.start?.(sink);
  }

  stop(): void | Promise<void> {
    return this.inner.stop?.();
  }
}
