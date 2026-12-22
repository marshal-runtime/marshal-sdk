/**
 * What the hands need from an interface to drive it. A web page, someone's Chrome tab, a Mac app and Marshal's own window each implement this once;
 * the loop (hands.ts), the reflex (reflex.ts) and the call know nothing else about them.
 */
export interface Control {
  readonly ref: string;
  readonly role: string;
  readonly label: string;
  readonly value?: string;
  /** checked, selected, expanded, disabled... in words. */
  readonly state?: string;
  /** For what is either on or off (a checkbox, a switch): which one it is now. Pressing it again takes the first press back. */
  readonly on?: boolean;
  /** The choices of a list to pick from. */
  readonly options?: readonly string[];
  /** The control takes text. */
  readonly takesText?: boolean;
  /** A password or a one-time code: the hands never write there. */
  readonly secret?: boolean;
}

/** Something on the screen that is not a control: a heading, a picture, a row, a passage. It can be pointed at, not pressed. */
export interface Thing {
  readonly ref: string;
  readonly role: string;
  readonly label: string;
  /** Scrolled out of sight. */
  readonly away?: true;
}

/** What is at one spot of the screen. */
export interface Spot extends Thing {
  readonly text: string;
}

/** One of the windows on the screen of a driver that reaches more than one. */
export interface ScreenWindow {
  readonly window: string;
  readonly app: string;
  readonly title?: string;
  /** The one the person works in. */
  readonly front?: true;
}

export interface LookOptions {
  readonly things?: boolean;
  /** With `things`: only those that have these words, from everywhere in it. A long list has more than one look can hold. */
  readonly find?: string;
  /** One of the look's windows. Without it, the one the person works in. */
  readonly window?: string;
}

export interface Look {
  readonly url: string;
  readonly title: string;
  readonly text: string;
  readonly controls: readonly Control[];
  /** Only when asked for: a decision about a press has no use for them. */
  readonly things?: readonly Thing[];
  /** Everything open on the screen, for a driver that reaches more than one window. */
  readonly windows?: readonly ScreenWindow[];
  /** Base64 JPEG, when the driver has one at no extra wait. */
  readonly picture?: string;
}

export type Step =
  | { readonly kind: "click"; readonly ref: string }
  | { readonly kind: "select"; readonly ref: string; readonly option: string }
  /** value is the name of one of the run's values, or THEIR_WORDS; the text itself never reaches a decision. */
  | { readonly kind: "type"; readonly ref: string; readonly value: string }
  | { readonly kind: "submit"; readonly ref: string }
  | { readonly kind: "scroll"; readonly direction: "up" | "down" }
  /**
   * What else a hand does besides a press: rest on something that opens on hover, press twice or with the other button, carry one thing onto another
   * (`toRef`), set a slider to a number (`value` as for a type step), press a key. A driver that cannot do one answers so, and the next decision looks again.
   */
  | { readonly kind: "gesture"; readonly gesture: Gesture; readonly ref?: string; readonly toRef?: string; readonly value?: string; readonly key?: string };

export const GESTURES = ["hover", "double_click", "right_click", "drag", "set_value", "key"] as const;
export type Gesture = (typeof GESTURES)[number];

/** The value of a type step whose text is in what the person is saying. */
export const THEIR_WORDS = "their words";

/** Left, top, right and bottom, each a share (0 to 1) of the view. */
export type Area = readonly [number, number, number, number];

/** A mark belongs to what it was put on: it moves along when that moves, and is gone while that is out of sight. */
export type Mark =
  | { readonly kind: "outline"; readonly ref: string; readonly label?: string }
  /** A part of a picture or a chart, or anything that has no ref. */
  | { readonly kind: "area"; readonly area: Area; readonly label?: string; /** The eye whose picture it is a part of, where the hands' own view has more than one. */ readonly eye?: string }
  | { readonly kind: "point"; readonly x: number; readonly y: number; readonly label?: string }
  | { readonly kind: "text"; readonly text: string; readonly ref?: string };

export interface Driver {
  look(signal?: AbortSignal, options?: LookOptions): Promise<Look>;
  /** Resolves once the interface has settled. `text` is the words for a type step. */
  act(step: Step, text: string | undefined, signal?: AbortSignal): Promise<{ ok: boolean; error?: string }>;
  /** Draws on top of the interface; an empty list clears it. Answers how many of the marks are there, where it can tell. */
  annotate?(marks: readonly Mark[]): void | Promise<number>;
  /** What is at a spot of the view, in its own pixels: for a person who points at something. */
  at?(x: number, y: number): Promise<Spot | undefined>;
  /** Called when the person uses the mouse or keyboard themselves. Returns how to stop listening. */
  onPersonInput?(listener: () => void): () => void;
  /** Called when the person asks for everything to stop without a word (Esc twice within a second). */
  onStop?(listener: () => void): () => void;
}

/** A step in the words a person would use, for the history a decision reads and the line on screen. `text` is what the person dictated. */
export function stepWords(step: Step, look: Look, text?: string): string {
  const control = "ref" in step && step.ref ? look.controls.find(({ ref }) => ref === step.ref) : undefined;
  const name = "ref" in step && step.ref ? (control?.label ?? "it") : "";
  switch (step.kind) {
    case "click":
      if (control?.on === undefined) return `clicked "${name}"`;
      return control.role === "checkbox" ? `${control.on ? "unticked" : "ticked"} "${name}"` : `turned ${control.on ? "off" : "on"} "${name}"`;
    case "select":
      return `chose "${step.option}" in "${name}"`;
    case "type":
      return `wrote ${text && step.value === THEIR_WORDS ? `"${text}"` : step.value} in "${name}"`;
    case "submit":
      return `pressed Enter in "${name}"`;
    case "scroll":
      return `scrolled ${step.direction}`;
    case "gesture":
      return `${{ hover: "rested on", double_click: "double-clicked", right_click: "right-clicked", drag: "dragged", set_value: "set", key: "pressed a key on" }[step.gesture]} "${name}"${step.gesture === "drag" ? ` onto "${look.controls.find((control) => control.ref === step.toRef)?.label ?? "the target"}"` : ""}${step.gesture === "set_value" ? ` to ${step.value}` : ""}${step.gesture === "key" ? ` (${step.key ?? "key"})` : ""}`;
  }
}
