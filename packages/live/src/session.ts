/**
 * The driver for whatever @marshal/browser has a session on: a Chrome it started, a tab of the person's own Chrome, or a Mac app. Its snapshot and act are
 * the same for all three, so the hands need nothing else to work any website or native app.
 */
import type { Control, Driver, Look, Step } from "./driver.js";

/** What browser.session.snapshot answers, as far as the hands read it. */
export interface SessionSnapshot {
  readonly ok?: boolean;
  readonly error?: string;
  readonly url?: string;
  readonly title?: string;
  readonly text?: string;
  readonly elements?: readonly { readonly ref: string; readonly kind: string; readonly description: string; readonly options?: readonly { readonly value: string; readonly label: string }[] }[];
}

export interface EngineSession {
  snapshot(signal?: AbortSignal): Promise<SessionSnapshot>;
  /** browser.session.act's action. */
  act(action: Record<string, unknown>, signal?: AbortSignal): Promise<{ readonly ok?: boolean; readonly error?: string; readonly status?: string }>;
  onPersonInput?: Driver["onPersonInput"];
}

/** The engine writes an element as: role "name", what it holds, where it is. */
const DESCRIPTION = /^(\S+) "(.*?)"(?:, (.*))?$/s;
const HIDDEN = 'value "(hidden)"';
const TAKES_TEXT = "fill";
/** How the engine writes a checkbox or switch, first in what it holds. */
const ON: Readonly<Record<string, boolean>> = { checked: true, unchecked: false };

function controlOf({ ref, kind, description, options }: NonNullable<SessionSnapshot["elements"]>[number]): Control {
  const [, role = kind, label = description, state = ""] = DESCRIPTION.exec(description) ?? [];
  const on = ON[state.split(", ", 1)[0] ?? ""];
  return {
    ref,
    role,
    label,
    ...(state ? { state } : {}),
    ...(on === undefined ? {} : { on }),
    ...(options?.length ? { options: options.map((option) => option.label) } : {}),
    ...(kind === TAKES_TEXT ? { takesText: true } : {}),
    ...(state.startsWith(HIDDEN) ? { secret: true } : {}),
  };
}

export function createSessionDriver(session: EngineSession): Driver {
  let last: SessionSnapshot = {};
  const actionOf = (step: Step, text: string | undefined): Record<string, unknown> => {
    switch (step.kind) {
      case "select":
        return { kind: "select", ref: step.ref, value: last.elements?.find(({ ref }) => ref === step.ref)?.options?.find(({ label }) => label === step.option)?.value ?? step.option };
      case "gesture":
        if (step.gesture === "key") return { kind: "press", key: step.key ?? "Escape" };
        return { kind: step.gesture, ref: step.ref, ...(step.toRef ? { to: { ref: step.toRef } } : {}), ...(step.gesture === "set_value" ? { value: Number(text) } : {}) };
      case "type":
        return { kind: "type", ref: step.ref, text: text ?? "" };
      case "click":
      case "submit":
      case "scroll":
        return { ...step };
    }
  };
  return {
    async look(signal): Promise<Look> {
      const seen = await session.snapshot(signal);
      if (seen.ok === false) throw new Error(seen.error || "The screen could not be read.");
      last = seen;
      return { url: seen.url ?? "", title: seen.title ?? "", text: seen.text ?? "", controls: (seen.elements ?? []).map(controlOf) };
    },
    async act(step, text, signal) {
      if (step.kind === "type" && !text) return { ok: false, error: "There were no words to write." };
      const done = await session.act(actionOf(step, text), signal);
      return done.ok === false ? { ok: false, error: done.error || done.status || "The press did not go through." } : { ok: true };
    },
    ...(session.onPersonInput ? { onPersonInput: session.onPersonInput } : {}),
  };
}
