/**
 * The driver for any web page the code runs in: Marshal's window, Marley's site, the bots app, or a page an extension's content script sits in.
 * The person's own input is told apart from the hands' by `isTrusted`: a synthetic event is never trusted.
 */
import type { Control, Driver, Look, Mark, Step } from "./driver.js";

export interface DomDriverOptions {
  readonly root?: Document;
  /** Leave parts of the page out of the hands' reach (the call's own buttons). */
  readonly ignore?: (element: Element) => boolean;
  /** Shows the hands' pointer moving to what they press. */
  readonly pointer?: boolean;
  readonly settleMs?: number;
}

const INTERACTIVE = 'a[href],button,input,select,textarea,summary,[role="button"],[role="link"],[role="tab"],[role="menuitem"],[role="option"],[role="checkbox"],[role="radio"],[role="switch"],[role="combobox"],[contenteditable="true"]';
const BUTTON_INPUTS = new Set(["button", "submit", "reset", "checkbox", "radio", "image", "file", "range", "color"]);
const LAYER_ID = "marshal-live-layer";
const MAX_CONTROLS = 120;
const QUIET_MS = 60;
const STOP_WITHIN_MS = 1_000;
/** What is open on top of the page: listed first, since a menu or dialog is added at the very end of it. */
const ON_TOP = 'dialog[open],[role="dialog"],[role="alertdialog"],[role="menu"],[role="listbox"],[popover]';
const TICKS = 'input[type="checkbox"],input[type="radio"]';
const HIDDEN = '[aria-hidden="true"],[inert]';

const clean = (value: string | null | undefined, max = 90): string => (value ?? "").replace(/\s+/g, " ").trim().slice(0, max);

export function createDomDriver(options: DomDriverOptions = {}): Driver {
  const root = options.root ?? document;
  const view = root.defaultView ?? window;
  const refs = new Map<string, Element>();
  let known = new WeakMap<Element, string>();
  let seq = 0;

  const refOf = (element: Element): string => {
    const old = known.get(element);
    if (old) return old;
    const ref = `e${++seq}`;
    known.set(element, ref);
    refs.set(ref, element);
    return ref;
  };
  const visible = (element: Element): boolean => {
    const box = element.getBoundingClientRect();
    if (box.width < 2 || box.height < 2 || box.bottom < 0 || box.top > view.innerHeight || box.right < 0 || box.left > view.innerWidth) return false;
    return element.checkVisibility?.({ opacityProperty: true, visibilityProperty: true } as CheckVisibilityOptions) ?? true;
  };
  /** A styled checkbox keeps the real input see-through (or a pixel wide) next to the drawing or label the person sees. */
  const drawn = (element: Element): boolean =>
    element.matches(TICKS) && ([...((element as HTMLInputElement).labels ?? [])].some(visible) || (view.getComputedStyle(element).opacity === "0" && element.parentElement !== null && visible(element.parentElement)));
  const labelOf = (element: Element): string => {
    const by = element.getAttribute("aria-labelledby");
    const input = element as HTMLInputElement;
    return (
      clean(element.getAttribute("aria-label")) ||
      clean(by?.split(/\s+/).map((id) => root.getElementById(id)?.textContent ?? "").join(" ")) ||
      clean(Array.from(input.labels ?? []).map((label) => (label.textContent ?? "").replace(element.textContent ?? "", "")).join(" ")) ||
      (element.matches("input,select,textarea") ? clean(input.placeholder) || clean(input.name) : clean(element.textContent)) ||
      clean(element.getAttribute("title")) ||
      (element.matches(TICKS) ? clean(element.closest('li,tr,[role="row"],[role="listitem"]')?.textContent) : "") ||
      clean(element.querySelector("img[alt]")?.getAttribute("alt"))
    );
  };
  const describe = (element: Element): Control => {
    const input = element as HTMLInputElement;
    const tag = element.tagName.toLowerCase();
    const type = tag === "input" ? input.type : "";
    const takesText = tag === "textarea" || (element as HTMLElement).isContentEditable || (tag === "input" && !BUTTON_INPUTS.has(type));
    const secret = type === "password" || input.autocomplete === "one-time-code";
    const on = type === "checkbox" ? input.checked : element.hasAttribute("aria-checked") ? element.getAttribute("aria-checked") === "true" : undefined;
    const state = [
      on || input.checked === true ? "checked" : on === false ? "not checked" : "",
      element.getAttribute("aria-selected") === "true" || element.getAttribute("aria-current") ? "current" : "",
      element.getAttribute("aria-expanded") === "true" ? "open" : "",
    ].filter(Boolean).join(", ");
    const value = secret ? "" : tag === "select" ? clean((element as unknown as HTMLSelectElement).selectedOptions[0]?.textContent) : takesText ? clean(input.value ?? element.textContent) : "";
    return {
      ref: refOf(element),
      role: element.getAttribute("role") ?? (tag === "a" ? "link" : tag === "select" ? "list" : takesText ? "field" : type === "checkbox" || type === "radio" ? type : "button"),
      label: labelOf(element),
      ...(value ? { value } : {}),
      ...(state ? { state } : {}),
      ...(on === undefined ? {} : { on }),
      ...(tag === "select" ? { options: Array.from((element as unknown as HTMLSelectElement).options, (option) => clean(option.textContent)) } : {}),
      ...(takesText ? { takesText } : {}),
      ...(secret ? { secret } : {}),
    };
  };
  const ignored = (element: Element) => Boolean(element.closest(`#${LAYER_ID}`)) || options.ignore?.(element) === true;

  /** The dialog that holds the page while it is open. */
  const modal = (): Element | undefined => [...root.querySelectorAll('dialog:modal,[aria-modal="true"]')].filter((element) => visible(element) && !ignored(element)).at(-1);
  /** What scrolls where the person is looking: the pane under the middle of the screen, or the page itself. */
  const pane = (): Element => {
    for (let at = root.elementFromPoint(view.innerWidth / 2, view.innerHeight / 2); at; at = at.parentElement) {
      const flow = view.getComputedStyle(at).overflowY;
      if (at.scrollHeight > at.clientHeight + 4 && (flow === "auto" || flow === "scroll")) return at;
    }
    return root.scrollingElement ?? root.documentElement;
  };

  /** Quiet for QUIET_MS, or the cap: an app that never stops changing (a ticking clock) must not hold the hands. */
  const settle = (cap = options.settleMs ?? 600): Promise<void> =>
    new Promise((resolve) => {
      let quiet = setTimeout(finish, QUIET_MS);
      const limit = setTimeout(finish, cap);
      const watch = new view.MutationObserver((changes) => {
        if (changes.every((change) => change.target instanceof view.Element && ignored(change.target))) return;
        clearTimeout(quiet);
        quiet = setTimeout(finish, QUIET_MS);
      });
      watch.observe(root.documentElement, { subtree: true, childList: true, attributes: true, characterData: true });
      function finish() {
        clearTimeout(quiet);
        clearTimeout(limit);
        watch.disconnect();
        resolve();
      }
    });

  const layer = (): HTMLElement => {
    const old = root.getElementById(LAYER_ID);
    if (old) return old;
    const made = root.createElement("div");
    made.id = LAYER_ID;
    made.setAttribute("aria-hidden", "true");
    made.style.cssText = "position:fixed;inset:0;pointer-events:none;z-index:2147483647;font:600 13px/1.35 system-ui,sans-serif";
    root.documentElement.append(made);
    return made;
  };
  let pointer: HTMLElement | undefined;
  const showPointer = (element: Element) => {
    if (options.pointer === false) return;
    const box = element.getBoundingClientRect();
    if (!pointer?.isConnected) {
      pointer = root.createElement("div");
      pointer.style.cssText = "position:absolute;left:0;top:0;width:22px;height:22px;margin:-11px;border-radius:50%;background:rgba(99,91,255,.35);border:2px solid #635bff;transition:transform .12s ease-out";
      layer().append(pointer);
    }
    pointer.style.transform = `translate(${box.left + box.width / 2}px,${box.top + box.height / 2}px)`;
  };
  const setText = (element: Element, text: string) => {
    if ((element as HTMLElement).isContentEditable) {
      element.textContent = text;
    } else {
      // Through the prototype's setter, so a framework that keeps its own copy of the value sees the change.
      const proto = element instanceof view.HTMLTextAreaElement ? view.HTMLTextAreaElement.prototype : view.HTMLInputElement.prototype;
      Object.getOwnPropertyDescriptor(proto, "value")?.set?.call(element, text);
    }
    element.dispatchEvent(new view.InputEvent("input", { bubbles: true, inputType: "insertText", data: text }));
    element.dispatchEvent(new view.Event("change", { bubbles: true }));
  };

  return {
    async look(): Promise<Look> {
      const controls: Control[] = [];
      const within = modal();
      const found = [...(within ?? root).querySelectorAll(INTERACTIVE)];
      const top = within ? [] : found.filter((element) => element.closest(ON_TOP));
      for (const element of new Set([...top, ...found])) {
        if (controls.length >= MAX_CONTROLS) break;
        if (ignored(element) || element.closest(HIDDEN) || (element as HTMLInputElement).disabled || element.getAttribute("aria-disabled") === "true" || !(visible(element) || drawn(element))) continue;
        const control = describe(element);
        if (control.label || control.value) controls.push(control);
      }
      return { url: view.location.href, title: root.title, text: clean(((within as HTMLElement | undefined) ?? root.body)?.innerText, 4_000), controls };
    },
    async act(step: Step, text, signal) {
      if (signal?.aborted) return { ok: false, error: "Stopped." };
      if (step.kind === "scroll") {
        const held = pane();
        held.scrollBy({ top: (step.direction === "down" ? 0.8 : -0.8) * held.clientHeight, behavior: "instant" });
        await settle();
        return { ok: true };
      }
      const element = step.ref ? refs.get(step.ref) : undefined;
      if (!element?.isConnected) return { ok: false, error: "That is no longer on the page." };
      showPointer(element);
      const target = element as HTMLElement;
      if (step.kind === "click") {
        for (const type of ["pointerdown", "mousedown", "pointerup", "mouseup"] as const) target.dispatchEvent(new (type.startsWith("pointer") ? view.PointerEvent : view.MouseEvent)(type, { bubbles: true, cancelable: true, button: 0 }));
        target.click();
      } else if (step.kind === "select") {
        const select = element as HTMLSelectElement;
        const option = Array.from(select.options).find((entry) => clean(entry.textContent) === step.option);
        if (!option) return { ok: false, error: `There is no "${step.option}" to choose.` };
        select.value = option.value;
        select.dispatchEvent(new view.Event("input", { bubbles: true }));
        select.dispatchEvent(new view.Event("change", { bubbles: true }));
      } else if (step.kind === "gesture") {
        const events: Record<string, string[]> = { hover: ["pointerover", "mouseover", "pointerenter", "mouseenter", "mousemove"], double_click: ["pointerdown", "mousedown", "pointerup", "mouseup", "click", "pointerdown", "mousedown", "pointerup", "mouseup", "click", "dblclick"], right_click: ["pointerdown", "mousedown", "contextmenu"] };
        const sequence = events[step.gesture];
        if (!sequence) return { ok: false, error: `This page cannot ${step.gesture.replace("_", " ")}.` };
        for (const type of sequence) target.dispatchEvent(new (type.startsWith("pointer") ? view.PointerEvent : view.MouseEvent)(type, { bubbles: true, cancelable: true, button: step.gesture === "right_click" ? 2 : 0, detail: type === "dblclick" ? 2 : 1 }));
      } else if (step.kind === "type") {
        if (describe(element).secret) return { ok: false, error: "That field is the person's to fill." };
        if (text === undefined) return { ok: false, error: "There were no words to write." };
        target.focus();
        setText(element, text);
      } else {
        target.focus();
        const enter = { key: "Enter", code: "Enter", bubbles: true, cancelable: true };
        const goesOn = target.dispatchEvent(new view.KeyboardEvent("keydown", enter));
        target.dispatchEvent(new view.KeyboardEvent("keyup", enter));
        if (goesOn) (element as HTMLInputElement).form?.requestSubmit();
      }
      await settle();
      return { ok: true };
    },
    annotate(marks: readonly Mark[]) {
      const host = layer();
      for (const old of host.querySelectorAll("[data-mark]")) old.remove();
      for (const mark of marks) {
        const element = "ref" in mark && mark.ref ? refs.get(mark.ref) : undefined;
        const box = element?.getBoundingClientRect();
        const add = (css: string, words?: string) => {
          const node = root.createElement("div");
          node.dataset.mark = mark.kind;
          node.style.cssText = `position:absolute;${css}`;
          if (words) node.textContent = words;
          host.append(node);
        };
        const tag = (x: number, y: number, words: string) => add(`left:${Math.max(8, x)}px;top:${Math.max(8, y)}px;max-width:280px;padding:6px 10px;border-radius:8px;background:#635bff;color:#fff;box-shadow:0 4px 16px rgba(0,0,0,.25)`, words);
        if (mark.kind === "outline" && box) {
          add(`left:${box.left - 5}px;top:${box.top - 5}px;width:${box.width + 10}px;height:${box.height + 10}px;border:3px solid #635bff;border-radius:10px;box-sizing:border-box`);
          if (mark.label) tag(box.left, box.bottom + 10, mark.label);
        } else if (mark.kind === "point") {
          add(`left:${mark.x - 14}px;top:${mark.y - 14}px;width:28px;height:28px;border-radius:50%;border:3px solid #635bff;box-sizing:border-box`);
          if (mark.label) tag(mark.x + 18, mark.y - 12, mark.label);
        } else if (mark.kind === "text") tag(box?.left ?? 24, box ? box.bottom + 10 : 24, mark.text);
      }
    },
    onStop(listener) {
      let last = -Infinity;
      const pressed = (event: KeyboardEvent) => {
        if (!event.isTrusted || event.key !== "Escape" || event.repeat) return;
        if (event.timeStamp - last <= STOP_WITHIN_MS) listener();
        last = event.timeStamp;
      };
      view.addEventListener("keydown", pressed, { capture: true });
      return () => view.removeEventListener("keydown", pressed, { capture: true });
    },
    onPersonInput(listener) {
      const heard = (event: Event) => {
        if (event.isTrusted) listener();
      };
      const kinds = ["pointerdown", "keydown", "wheel", "touchstart"] as const;
      for (const kind of kinds) view.addEventListener(kind, heard, { capture: true, passive: true });
      return () => {
        for (const kind of kinds) view.removeEventListener(kind, heard, { capture: true });
      };
    },
  };
}
