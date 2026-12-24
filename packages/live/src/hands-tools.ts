/**
 * The tools of HANDS_TOOLS over one pair of hands. A call with hands answers them itself (call.ts). A host whose hands are somewhere else than its call (an extension's
 * process, while the app holds the call) makes them here, and answers each with `run`.
 */
import type { CallTool } from "./call.js";
import type { Area, Mark } from "./driver.js";
import { Hands, type HandsOptions } from "./hands.js";
import type { Reflex } from "./reflex.js";

export interface HandsToolsOptions extends HandsOptions {
  /** The eyes whose pictures show exactly what these hands work on, and which of the call's eyes is open now. */
  readonly eye?: string | readonly string[];
  readonly seeing?: () => string | undefined;
  readonly reflex?: () => Pick<Reflex, "outlined" | "marked"> | undefined;
  /** What stop_hands stops, where that is more than the hands. */
  readonly stop?: () => void;
}

/** What these tools use of a call. */
export type HandsTool = Omit<CallTool, "run"> & { run(args: Record<string, unknown>, context: { readonly signal: AbortSignal }): Promise<Record<string, unknown>> };

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);
const words = (value: unknown): string => (typeof value === "string" ? value : "");
/** A model's box, [top, left, bottom, right] from 0 to 1000, as shares of the view. */
function areaOf(box: unknown): Area | undefined {
  if (!Array.isArray(box) || box.length !== 4) return undefined;
  const [top, left, bottom, right] = box.map((edge) => Math.min(1, Math.max(0, Number(edge) / 1_000)));
  return top !== undefined && left !== undefined && bottom !== undefined && right !== undefined && bottom > top && right > left ? [left, top, right, bottom] : undefined;
}

export function createHandsTools(options: HandsToolsOptions): { readonly hands: Hands; readonly tools: Readonly<Record<"do" | "stop_hands" | "read_screen" | "point_at", HandsTool>> } {
  /** They said yes to the step that was waiting. */
  let okay = false;
  const hands = new Hands({ ...options, allowChange: async (...step) => okay || (await (options.allowChange?.(...step) ?? false)) });
  const stop = options.stop ?? (() => hands.stop());
  const tools = {
    do: {
      doing: (args) => words(args.goal) || "Working on it",
      run: async (args, { signal }) => {
        const values = (Array.isArray(args.values) ? args.values : []).flatMap((value) => (isRecord(value) && words(value.name) && words(value.text) ? [{ name: words(value.name), about: words(value.about), text: words(value.text) }] : []));
        okay = args.their_yes === true;
        try {
          const result = await hands.run(words(args.goal), values, signal, words(args.window) || undefined);
          const already = hands.history.filter((step) => step.by === "heard").slice(-4).map((step) => step.did);
          return { ok: result.state === "done", ...result, ...(already.length ? { already_done_as_they_spoke: already } : {}) };
        } finally {
          okay = false;
        }
      },
    },
    stop_hands: {
      parallel: true,
      doing: () => "Stopping",
      run: async () => {
        stop();
        return { ok: true };
      },
    },
    read_screen: {
      parallel: true,
      doing: () => "Looking",
      run: async (args, { signal }) => {
        const [window, find] = [words(args.window), words(args.find)];
        const { picture: _picture, ...look } = await hands.options.driver.look(signal, { things: true, ...(find ? { find } : {}), ...(window ? { window } : {}) });
        const outlined = options.reflex?.()?.outlined;
        return { ok: true, ...look, ...(outlined ? { already_outlined_as_they_spoke: outlined } : {}) };
      },
    },
    point_at: {
      parallel: true,
      doing: () => "Pointing",
      run: async (args) => {
        if (!hands.options.driver.annotate) return { ok: false, error: "Nothing can be drawn on this screen." };
        const asked = (Array.isArray(args.marks) ? args.marks : []).filter(isRecord);
        const seen = [options.eye ?? []].flat();
        const eye = seen.find((name) => name === options.seeing?.());
        if (asked.some((mark) => mark.box && !words(mark.ref)) && !eye) return { ok: false, error: seen.length ? `A box needs your eyes on ${seen.join(" or ")}: look there first, or use a ref from read_screen.` : "Use a ref from read_screen." };
        const marks = asked.flatMap((mark): Mark[] => {
          const label = words(mark.label);
          if (words(mark.ref)) return [{ kind: "outline", ref: words(mark.ref), label }];
          const area = areaOf(mark.box);
          return area ? [{ kind: "area", area, label, ...(eye ? { eye } : {}) }] : mark.box ? [] : [{ kind: "text", text: label }];
        });
        options.reflex?.()?.marked();
        const drawn = await hands.options.driver.annotate(marks);
        const missing = asked.length - (drawn ?? marks.length);
        return missing > 0 ? { ok: missing < asked.length, marked: asked.length - missing, error: `${missing} of them could not be found on the screen now. Read the screen again.` } : { ok: true };
      },
    },
  } satisfies Record<string, HandsTool>;
  return { hands, tools };
}
