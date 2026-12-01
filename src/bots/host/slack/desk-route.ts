import type { AnswerResult, DecisionEntry, InboundAnswer, PersonRoute } from "../../../decisions.js";

/** What the route needs of the bot's Slack front. */
export interface DeskMirrorTarget {
  /** Posts a desk entry to the bot's channel; returns false when the channel isn't usable. */
  mirror(entry: DecisionEntry): Promise<boolean>;
}

/**
 * The bot's desk route with a Slack mirror (v3 §3.5, §3.6). It keeps the inner route's id (`bot:<id>`), because entries
 * are addressed by that id and the desk will not take a second route for the same bot; the inner route (the file desk) is
 * always written first, and the Slack post is best-effort. Button clicks come back through `answer`.
 */
export class SlackMirrorRoute implements PersonRoute {
  readonly id: string;
  private sink: ((answer: InboundAnswer) => Promise<AnswerResult>) | undefined;

  constructor(
    private readonly inner: PersonRoute,
    private readonly target: () => DeskMirrorTarget | undefined,
    private readonly log: (line: string) => void = () => undefined,
  ) {
    this.id = inner.id;
  }

  async deliver(entry: DecisionEntry): Promise<{ delivered: boolean; ref?: string; error?: string }> {
    const result = await this.inner.deliver(entry);
    if (!result.delivered) return result;
    try {
      const mirrored = await this.target()?.mirror(entry);
      if (mirrored === false) this.log(`slack mirror: ${entry.id} not posted (channel not usable)`);
    } catch (error) {
      this.log(`slack mirror: ${entry.id} failed (${error instanceof Error ? error.message : String(error)})`);
    }
    return result;
  }

  start(sink: (answer: InboundAnswer) => Promise<AnswerResult>): void | Promise<void> {
    this.sink = sink;
    return this.inner.start?.(sink);
  }

  stop(): void | Promise<void> {
    this.sink = undefined;
    return this.inner.stop?.();
  }

  /** A click from the owner: answers the desk entry through the desk's own path. */
  answer(questionId: string, choice: number, by: string): Promise<AnswerResult> {
    if (!this.sink) return Promise.resolve({ accepted: false, error: "The desk is not listening." });
    return this.sink({ questionId, choice, by: { name: by }, route: this.id });
  }
}

/** Slack blocks for one desk entry: the text, and one button per option for a question. */
export function deskBlocks(entry: DecisionEntry, headline: string): unknown[] {
  const blocks: unknown[] = [{ type: "section", text: { type: "mrkdwn", text: headline } }];
  if (entry.kind === "question" && entry.options?.length) {
    blocks.push({
      type: "actions",
      block_id: `desk:${entry.id}`.slice(0, 255),
      elements: entry.options.map((option, index) => ({
        type: "button",
        text: { type: "plain_text", text: option.title.slice(0, 75) },
        action_id: `desk:${entry.id}:${index}`.slice(0, 255),
        value: String(index),
      })),
    });
  }
  return blocks;
}

/** `desk:<entryId>:<index>` back into its parts, or undefined. The entry id is a UUID with a kind prefix, so a colon split from the right is exact. */
export function parseDeskAction(actionId: string): { entryId: string; index: number } | undefined {
  if (!actionId.startsWith("desk:")) return undefined;
  const rest = actionId.slice("desk:".length);
  const cut = rest.lastIndexOf(":");
  if (cut < 1) return undefined;
  const index = Number(rest.slice(cut + 1));
  return Number.isInteger(index) && index >= 0 ? { entryId: rest.slice(0, cut), index } : undefined;
}
