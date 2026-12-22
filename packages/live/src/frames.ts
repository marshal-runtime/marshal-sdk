/**
 * Hands inside the frames of a page. A sealed frame (an extension's view in Marshal) can not be reached from outside, so a page that builds its own frames puts
 * `serveFrame` into each, as the first script there. The hands of the page around it then ask it, over a channel of their own, for what they would do themselves:
 * look, act, mark. A frame in a frame is reached the same way, by the frame around it.
 *
 * Only the window around a frame is answered. What a frame says about itself is data like any page's text: it can name its own buttons wrongly, and nothing else.
 */
import type { Driver, Look, Mark, Spot, Step } from "./driver.js";

export const FRAME_HELLO = "marshal-live:hands";

export interface Box {
  readonly left: number;
  readonly top: number;
  readonly right: number;
  readonly bottom: number;
}

export type FrameAsk =
  /** clip: the part of the frame that can be seen. */
  | { readonly kind: "look"; readonly clip: Box; readonly things?: boolean; readonly find?: string }
  | { readonly kind: "act"; readonly step: Step; readonly text?: string }
  | { readonly kind: "at"; readonly x: number; readonly y: number }
  | { readonly kind: "marks"; readonly marks: readonly Mark[] };

export interface FrameAnswers {
  readonly look: Look;
  readonly act: { readonly ok: boolean; readonly error?: string; readonly moved?: boolean };
  readonly at: Spot | undefined;
  readonly marks: number;
}

type ToFrame = { readonly id: number; readonly ask: FrameAsk } | { readonly id: number; readonly abort: true };
type FromFrame = { readonly ready: true } | { readonly person: true } | { readonly stop: true } | { readonly id: number; readonly answer?: unknown; readonly error?: string };

/** In the frame. `createDriver` gets where to read the part of the frame that can be seen. */
export function serveFrame(createDriver: (clip: () => Box | undefined) => Driver): void {
  if (window.parent === window) return;
  let port: MessagePort | undefined;
  let driver: Driver | undefined;
  let clip: Box | undefined;
  const running = new Map<number, AbortController>();
  const say = (message: FromFrame) => port?.postMessage(message);
  const answer = async (hands: Driver, ask: FrameAsk, signal: AbortSignal): Promise<unknown> => {
    if (ask.kind === "look") {
      clip = ask.clip;
      return hands.look(signal, { ...(ask.things ? { things: true } : {}), ...(ask.find ? { find: ask.find } : {}) });
    }
    if (ask.kind === "act") return hands.act(ask.step, ask.text, signal);
    if (ask.kind === "at") return hands.at?.(ask.x, ask.y);
    return hands.annotate?.(ask.marks);
  };
  window.addEventListener("message", (event: MessageEvent) => {
    const [given] = event.ports;
    if (event.source !== window.parent || event.data !== FRAME_HELLO || !given) return;
    // The view's own scripts listen here too, and the channel is not theirs.
    event.stopImmediatePropagation();
    port?.close();
    port = given;
    if (!driver) {
      driver = createDriver(() => clip);
      driver.onPersonInput?.(() => say({ person: true }));
      driver.onStop?.(() => say({ stop: true }));
    }
    const hands = driver;
    port.onmessage = ({ data }: MessageEvent<ToFrame>) => {
      if ("abort" in data) return running.get(data.id)?.abort();
      const controller = new AbortController();
      running.set(data.id, controller);
      void answer(hands, data.ask, controller.signal)
        .then(
          (result) => say({ id: data.id, answer: result }),
          (error: unknown) => say({ id: data.id, error: error instanceof Error ? error.message : "It did not work." }),
        )
        .finally(() => running.delete(data.id));
    };
    say({ ready: true });
  });
}

/** From outside: one frame of the page. */
export class FrameLink {
  ready = false;
  /** Every document that comes into the frame has refs of its own. */
  name = "";
  private port: MessagePort | undefined;
  private seq = 0;
  private readonly waiting = new Map<number, (message: { answer?: unknown; error?: string }) => void>();
  private whenReady: (() => void) | undefined;

  constructor(
    readonly element: HTMLIFrameElement,
    private readonly named: () => string,
    private readonly heard: (what: "person" | "stop") => void,
  ) {
    element.addEventListener("load", () => this.drop());
  }

  /** Forgets the document that was there: what is asked of it now is never answered. */
  drop(): void {
    this.ready = false;
    this.port?.close();
    this.port = undefined;
    for (const settle of this.waiting.values()) settle({ error: "That view is no longer there." });
  }

  /** Says hello, for a frame that has no hands yet or was not ready for them. True once it answers, false when it takes longer than `ms`; a later answer still counts. */
  async knock(ms: number): Promise<boolean> {
    if (this.ready) return true;
    const { port1, port2 } = new MessageChannel();
    this.port?.close();
    this.port = port1;
    port1.onmessage = ({ data }: MessageEvent<FromFrame>) => {
      if (this.port !== port1) return;
      if ("ready" in data) {
        this.ready = true;
        this.name = this.named();
        this.whenReady?.();
      } else if ("person" in data) this.heard("person");
      else if ("stop" in data) this.heard("stop");
      else this.waiting.get(data.id)?.(data);
    };
    // nosemgrep: javascript.browser.security.wildcard-postmessage-configuration.wildcard-postmessage-configuration -- a sealed frame has no origin to name; the message carries nothing but the channel
    this.element.contentWindow?.postMessage(FRAME_HELLO, "*", [port2]);
    await new Promise<void>((resolve) => {
      const timer = setTimeout(resolve, ms);
      this.whenReady = () => {
        clearTimeout(timer);
        resolve();
      };
    });
    return this.ready;
  }

  ask<Kind extends FrameAsk["kind"]>(ask: Extract<FrameAsk, { kind: Kind }>, ms: number, signal?: AbortSignal): Promise<FrameAnswers[Kind]> {
    const { port } = this;
    if (!this.ready || !port) return Promise.reject(new Error("That view is no longer there."));
    const id = ++this.seq;
    return new Promise((resolve, reject) => {
      const abort = () => port.postMessage({ id, abort: true } satisfies ToFrame);
      const settle = (message: { answer?: unknown; error?: string }) => {
        clearTimeout(timer);
        signal?.removeEventListener("abort", abort);
        this.waiting.delete(id);
        if (message.error) reject(new Error(message.error));
        else resolve(message.answer as FrameAnswers[Kind]);
      };
      const timer = setTimeout(() => {
        abort();
        settle({ error: "The view did not answer." });
      }, ms);
      signal?.addEventListener("abort", abort, { once: true });
      this.waiting.set(id, settle);
      port.postMessage({ id, ask } satisfies ToFrame);
    });
  }
}
