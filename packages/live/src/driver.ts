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
  /** The choices of a list to pick from. */
  readonly options?: readonly string[];
  /** The control takes text. */
  readonly takesText?: boolean;
  /** A password or a one-time code: the hands never write there. */
  readonly secret?: boolean;
}

export interface Look {
  readonly url: string;
  readonly title: string;
  readonly text: string;
  readonly controls: readonly Control[];
  /** Base64 JPEG, when the driver has one at no extra wait. */
  readonly picture?: string;
}

export type Step =
  | { readonly kind: "click"; readonly ref: string }
  | { readonly kind: "select"; readonly ref: string; readonly option: string }
  /** value is the name of one of the run's values, or THEIR_WORDS; the text itself never reaches a decision. */
  | { readonly kind: "type"; readonly ref: string; readonly value: string }
  | { readonly kind: "submit"; readonly ref: string }
  | { readonly kind: "scroll"; readonly direction: "up" | "down" };

/** The value of a type step whose text is in what the person is saying. */
export const THEIR_WORDS = "their words";

export type Mark =
  | { readonly kind: "outline"; readonly ref: string; readonly label?: string }
  | { readonly kind: "point"; readonly x: number; readonly y: number; readonly label?: string }
  | { readonly kind: "text"; readonly text: string; readonly ref?: string };

export interface Driver {
  look(signal?: AbortSignal): Promise<Look>;
  /** Resolves once the interface has settled. `text` is the words for a type step. */
  act(step: Step, text: string | undefined, signal?: AbortSignal): Promise<{ ok: boolean; error?: string }>;
  /** Draws on top of the interface; an empty list clears it. */
  annotate?(marks: readonly Mark[]): void;
  /** Called when the person uses the mouse or keyboard themselves. Returns how to stop listening. */
  onPersonInput?(listener: () => void): () => void;
  /** Called when the person asks for everything to stop without a word (Esc twice within a second). */
  onStop?(listener: () => void): () => void;
}

/** A step in the words a person would use, for the history a decision reads and the line on screen. */
export function stepWords(step: Step, look: Look): string {
  const name = "ref" in step ? (look.controls.find((control) => control.ref === step.ref)?.label ?? "it") : "";
  switch (step.kind) {
    case "click":
      return `clicked "${name}"`;
    case "select":
      return `chose "${step.option}" in "${name}"`;
    case "type":
      return `wrote ${step.value} in "${name}"`;
    case "submit":
      return `pressed Enter in "${name}"`;
    case "scroll":
      return `scrolled ${step.direction}`;
  }
}
