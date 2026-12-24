/**
 * What the person is looking at, one picture a second. Seeing it, a Duplex model does what it is asked far more often (HOST.md "Sight"), so every surface says who
 * supplies the pictures, or that nobody does.
 */
import type { Eye } from "./call.js";
import { bytesFromBase64, base64FromBytes } from "./pcm.js";

/** Who supplies the pictures. `frame` answers with what the person is on now, also after they went to another tab or window, or throws why it can't. */
export interface FrameSource extends Eye {
  /** "captured": real pixels, from a host that can take them. "drawn": the page draws its own view. */
  readonly kind: "captured" | "drawn";
}

/** One source, several in the order they are asked in, or "none": a call that is not about a screen. */
export type Sight = "none" | FrameSource | readonly FrameSource[];

export interface SightOptions {
  readonly sources: readonly FrameSource[];
  readonly everyMs: number;
  /** False when it did not go: no line is up, or it came too soon after another. */
  readonly send: (jpeg: string) => boolean;
  /** The longest the line carries; undefined without a limit. */
  readonly maxChars: () => number | undefined;
  readonly onChange: (sees: { readonly kind?: FrameSource["kind"]; readonly problem?: string }) => void;
}

export const SIGHT_STREAM = "screen";
/** Google's most for a picture's long edge. */
const LONG_EDGE = 1_280;
/** A source that takes longer has no picture this time, and after this long without one the call is told that it sees nothing. */
const ANSWER_WITHIN_MS = 3_000;
export const BLIND_AFTER_MS = 3_000;
/** Drawing a page takes at the most one part in this many of its time. */
const DRAWING_SHARE = 5;
const QUALITIES = [0.8, 0.65, 0.5, 0.4];
const SMALLER = [1, 0.75, 0.56, 0.42];

const sleep = (ms: number) => (ms > 0 ? new Promise<void>((resolve) => setTimeout(resolve, ms)) : undefined);
const within = <Value>(work: Promise<Value>, ms: number): Promise<Value> =>
  new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("The picture took too long.")), ms);
    work.then(resolve, reject).finally(() => clearTimeout(timer));
  });

export class SightLoop {
  private ended = false;
  private timer: ReturnType<typeof setTimeout> | undefined;
  private readonly started = new Map<FrameSource, Promise<void>>();
  /** Sources that have not answered yet are not asked again. */
  private readonly busy = new Set<FrameSource>();
  private sawAt = Date.now();
  private sentAt = 0;

  constructor(private readonly options: SightOptions) {
    void this.look();
  }

  stop(): void {
    this.ended = true;
    clearTimeout(this.timer);
    for (const source of this.started.keys()) source.stop?.();
  }

  private async look(): Promise<void> {
    const { sources, everyMs } = this.options;
    const began = Date.now();
    let problem = "No picture came.";
    let drawingMs = 0;
    let seen: FrameSource | undefined;
    for (const source of sources) {
      const askedAt = Date.now();
      try {
        const jpeg = await this.ask(source);
        if (this.ended) return;
        if (source.kind === "drawn") drawingMs += Date.now() - askedAt;
        if (!jpeg) continue;
        // One that came quicker than the last waits its second: sent early, it is dropped.
        await sleep(this.sentAt + everyMs - Date.now());
        if (this.ended) return;
        if (this.options.send(jpeg)) this.sentAt = Date.now();
        seen = source;
        break;
      } catch (error) {
        if (this.ended) return;
        // The first source is the one that should have worked: its reason is the one to tell.
        if (source === sources[0]) problem = error instanceof Error && error.message ? error.message : problem;
      }
    }
    if (seen) {
      this.sawAt = Date.now();
      this.options.onChange({ kind: seen.kind });
    } else if (Date.now() - this.sawAt >= BLIND_AFTER_MS) this.options.onChange({ problem });
    this.timer = setTimeout(() => void this.look(), Math.max(everyMs - (Date.now() - began), drawingMs * (DRAWING_SHARE - 1), 0));
  }

  private async ask(source: FrameSource): Promise<string | null> {
    if (this.busy.has(source)) throw new Error("The picture took too long.");
    this.busy.add(source);
    const work = (async () => {
      let start = this.started.get(source);
      if (!start) this.started.set(source, (start = Promise.resolve(source.start?.())));
      try {
        await start;
      } catch (error) {
        // It is started again at the next look.
        this.started.delete(source);
        throw error;
      }
      const jpeg = this.ended ? null : await source.frame();
      return jpeg ? fitPicture(jpeg, this.options.maxChars()) : null;
    })();
    void work.catch(() => {}).finally(() => this.busy.delete(source));
    return within(work, ANSWER_WITHIN_MS);
  }
}

/** Width and height from a JPEG's header; undefined when it has none. */
export function jpegSize(base64: string): { readonly width: number; readonly height: number } | undefined {
  const bytes = new Uint8Array(bytesFromBase64(base64));
  if (bytes[0] !== 0xff || bytes[1] !== 0xd8) return undefined;
  for (let at = 2; at + 9 < bytes.length && bytes[at] === 0xff; ) {
    const marker = bytes[at + 1]!;
    // Every start of a frame; C4, C8 and CC are tables.
    if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) return { height: (bytes[at + 5]! << 8) | bytes[at + 6]!, width: (bytes[at + 7]! << 8) | bytes[at + 8]! };
    at += 2 + ((bytes[at + 2]! << 8) | bytes[at + 3]!);
  }
  return undefined;
}

/** The picture as Google takes it and the line can carry it: as it is when it fits, else made smaller. Throws where it can't be. */
export async function fitPicture(jpeg: string, maxChars = Infinity): Promise<string> {
  const size = jpegSize(jpeg);
  const longEdge = size ? Math.max(size.width, size.height) : 0;
  if (jpeg.length <= maxChars && longEdge <= LONG_EDGE) return jpeg;
  if (typeof OffscreenCanvas === "undefined" || typeof createImageBitmap === "undefined") throw new Error("The picture is too large for this call.");
  const image = await createImageBitmap(new Blob([bytesFromBase64(jpeg)], { type: "image/jpeg" }));
  try {
    const whole = Math.min(1, LONG_EDGE / Math.max(image.width, image.height));
    for (const scale of SMALLER) {
      const canvas = new OffscreenCanvas(Math.round(image.width * whole * scale), Math.round(image.height * whole * scale));
      canvas.getContext("2d")?.drawImage(image, 0, 0, canvas.width, canvas.height);
      for (const quality of QUALITIES) {
        const made = base64FromBytes(new Uint8Array(await (await canvas.convertToBlob({ type: "image/jpeg", quality })).arrayBuffer()));
        if (made.length <= maxChars) return made;
      }
    }
  } finally {
    image.close();
  }
  throw new Error("The picture is too large for this call.");
}
