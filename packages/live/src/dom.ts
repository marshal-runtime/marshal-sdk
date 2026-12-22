/**
 * The driver for any web page the code runs in: Marshal's window, Marley's site, the bots app, or a page an extension's content script sits in.
 * The person's own input is told apart from the hands' by `isTrusted`: a synthetic event is never trusted.
 */
import type { Area, Control, Driver, Look, Mark, Spot, Step, Thing } from "./driver.js";
import { FrameLink, type Box } from "./frames.js";

export interface DomDriverOptions {
  readonly root?: Document;
  /** Leave parts of the page out of the hands' reach (the call's own buttons). */
  readonly ignore?: (element: Element) => boolean;
  /** Shows the hands' pointer moving to what they press. */
  readonly pointer?: boolean;
  readonly settleMs?: number;
  /** Reach into the page's frames that have hands of their own (serveFrame). */
  readonly frames?: boolean;
  /** For hands inside a frame: the part of it that can be seen. */
  readonly clip?: () => Box | undefined;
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
/** What can be pointed at besides the controls. */
const THINGS = 'h1,h2,h3,h4,[role="heading"],img,svg,canvas,video,figure,[role="img"],tr,[role="row"],li,[role="listitem"],p';
const PICTURES = 'img,svg,canvas,video,figure,[role="img"]';
const MAX_THINGS = 60;
/** Of what is scrolled out of sight. */
const MAX_AWAY = 80;
/** The most controls a page gives up for those in its frames. */
const FRAME_CONTROLS = 60;
const FRAME_TEXT = 1_500;
/** The hands' pointer stays this long where they last pressed. */
const POINTER_MS = 1_500;
/** A frame seen for the first time gets this long to answer; after that it is asked again at every look, without waiting. */
const KNOCK_MS = 120;
const FRAME_LOOK_MS = 400;
const FRAME_ACT_MS = 8_000;
/** Stands for a view that is there but did not answer a look, so nobody takes it for empty. */
const UNSEEN = "This view did not answer, so what is in it is not known.";
const COLOUR = "#635bff";
/** An area belongs to the smallest thing that holds most of it. */
const HOLDS = 0.6;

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
  const overlap = (one: Box, other: Box): Box => ({ left: Math.max(one.left, other.left), top: Math.max(one.top, other.top), right: Math.min(one.right, other.right), bottom: Math.min(one.bottom, other.bottom) });
  const empty = (box: Box): boolean => box.right - box.left < 2 || box.bottom - box.top < 2;
  /** The part of the page that can be seen. */
  const inSight = (): Box => {
    const all = { left: 0, top: 0, right: view.innerWidth, bottom: view.innerHeight };
    const clip = options.clip?.();
    return clip ? overlap(all, clip) : all;
  };
  const shows = (element: Element): boolean => element.checkVisibility?.({ opacityProperty: true, visibilityProperty: true } as CheckVisibilityOptions) ?? true;
  const visible = (element: Element): boolean => {
    const box = element.getBoundingClientRect();
    if (box.width < 2 || box.height < 2 || empty(overlap(box, inSight()))) return false;
    return shows(element);
  };
  /** Up or down from what is in sight. What waits beside the page (a closed drawer) is not something to scroll to. */
  const away = (element: Element): boolean => {
    const box = element.getBoundingClientRect();
    const sight = inSight();
    if (box.width < 2 || box.height < 2 || box.right <= sight.left || box.left >= sight.right) return false;
    return !seenOf(element) && shows(element);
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
  const personListeners = new Set<() => void>();
  const stopListeners = new Set<() => void>();
  const links = new Map<HTMLIFrameElement, FrameLink>();
  let frameSeq = 0;
  /** The panes an element can scroll out of, nearest first. */
  const panesOf = (element: Element): Element[] => {
    const panes: Element[] = [];
    for (let at = element.parentElement; at && at !== root.body && at !== root.documentElement; at = at.parentElement) if (view.getComputedStyle(at).overflow !== "visible") panes.push(at);
    return panes;
  };
  /** The part of an element that can be seen; nothing when it is scrolled away. */
  const seenOf = (element: Element, panes = panesOf(element)): Box | undefined => {
    const box = panes.reduce<Box>((left, pane) => overlap(left, pane.getBoundingClientRect()), overlap(element.getBoundingClientRect(), inSight()));
    return empty(box) ? undefined : box;
  };
  /** The same place in a frame's own pixels. */
  const inside = (frame: HTMLIFrameElement, box: Box): Box => {
    const { left, top } = frame.getBoundingClientRect();
    const [x, y] = [left + frame.clientLeft, top + frame.clientTop];
    return { left: box.left - x, top: box.top - y, right: box.right - x, bottom: box.bottom - y };
  };
  /** The frames in sight that have hands. */
  const framesIn = async (within: ParentNode): Promise<{ link: FrameLink; clip: Box }[]> => {
    if (!options.frames) return [];
    for (const [element, link] of links)
      if (!element.isConnected) {
        link.drop();
        links.delete(element);
      }
    const found = await Promise.all(
      [...within.querySelectorAll("iframe")].map(async (frame) => {
        if (ignored(frame) || frame.closest(HIDDEN) || !visible(frame)) return undefined;
        const seen = seenOf(frame);
        if (!seen) return undefined;
        let link = links.get(frame);
        const known = link !== undefined;
        if (!link) {
          link = new FrameLink(frame, () => `f${++frameSeq}`, (what) => {
            for (const listener of what === "person" ? personListeners : stopListeners) listener();
          });
          links.set(frame, link);
        }
        return (await link.knock(known ? 0 : KNOCK_MS)) ? { link, clip: inside(frame, seen) } : undefined;
      }),
    );
    return found.filter((entry) => entry !== undefined);
  };
  /** Which frame a ref belongs to, and what it is called there. */
  const inFrame = (ref: string): { link: FrameLink; ref: string } | undefined => {
    const [name = "", rest] = [ref.slice(0, ref.indexOf(".")), ref.slice(ref.indexOf(".") + 1)];
    const link = name && [...links.values()].find((entry) => entry.ready && entry.name === name);
    return link ? { link, ref: rest } : undefined;
  };
  const linkAt = (element: Element | null): FrameLink | undefined => {
    const link = element && links.get(element as HTMLIFrameElement);
    return link?.ready ? link : undefined;
  };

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
  let fade: ReturnType<typeof setTimeout> | undefined;
  const showPointer = (element: Element) => {
    if (options.pointer === false) return;
    const box = element.getBoundingClientRect();
    if (!pointer?.isConnected) {
      pointer = root.createElement("div");
      pointer.style.cssText = "position:absolute;left:0;top:0;width:22px;height:22px;margin:-11px;border-radius:50%;background:rgba(99,91,255,.35);border:2px solid #635bff;transition:transform .12s ease-out,opacity .3s";
      layer().append(pointer);
    }
    const shown = pointer;
    shown.style.transform = `translate(${box.left + box.width / 2}px,${box.top + box.height / 2}px)`;
    shown.style.opacity = "1";
    // Gone once the hands are done here: the page scrolls on under it, and in another frame they have a pointer of their own.
    clearTimeout(fade);
    fade = setTimeout(() => (shown.style.opacity = "0"), POINTER_MS);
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

  const thingsIn = (within: ParentNode, find = ""): Thing[] => {
    const wanted = (label: string) => label.toLowerCase().includes(find.toLowerCase());
    const things: Thing[] = [];
    const further: Thing[] = [];
    for (const element of within.querySelectorAll(`${THINGS},${INTERACTIVE}`)) {
      const control = element.matches(INTERACTIVE);
      // A picture inside a button is the button, and a passage inside a row is the row.
      if (ignored(element) || element.closest(HIDDEN) || (!control && element.parentElement?.closest(`${INTERACTIVE},${THINGS}`))) continue;
      if (away(element)) {
        const { ref, role, label } = control ? describe(element) : thingOf(element);
        if (label && wanted(label) && further.length < MAX_AWAY) further.push({ ref, role, label, away: true });
        continue;
      }
      if (control || things.length >= MAX_THINGS || !visible(element) || !seenOf(element)) continue;
      const thing = thingOf(element);
      if (find ? wanted(thing.label) : thing.label || thing.role === "picture") things.push(thing);
    }
    return [...things, ...further];
  };
  const thingOf = (element: Element): Thing => {
      const picture = element.matches(PICTURES);
      const label = labelOf(element) || (picture ? clean(element.querySelector("title,figcaption")?.textContent) : "");
      return { ref: refOf(element), role: picture ? "picture" : element.matches('h1,h2,h3,h4,[role="heading"]') ? "heading" : element.matches('tr,li,[role="row"],[role="listitem"]') ? "row" : "passage", label };
  };

  /** What a mark is on, where it is on it, and what is drawn for it. */
  interface Drawn {
    readonly on: Element;
    readonly panes: Element[];
    /** The marked part, as shares of the element. */
    readonly part: Area;
    readonly ring: HTMLElement | undefined;
    readonly tag: HTMLElement | undefined;
    at: string;
  }
  let marked: Drawn[] = [];
  let following: number | undefined;
  /** Puts every mark where its element is now. Runs with the screen's own frames while there are marks, so they move with a scroll. */
  const follow = () => {
    marked = marked.filter((mark) => {
      if (mark.on.isConnected) return true;
      mark.ring?.remove();
      mark.tag?.remove();
      return false;
    });
    // Inside a frame the page around it cuts off what it scrolls away; the part in sight when this was marked says nothing about now.
    const all = { left: 0, top: 0, right: view.innerWidth, bottom: view.innerHeight };
    for (const mark of marked) {
      const { left, top, width, height } = mark.on.getBoundingClientRect();
      const [from, over, to, under] = mark.part;
      const whole = { left: left + from * width, top: top + over * height, right: left + to * width, bottom: top + under * height };
      const seen = mark.panes.reduce<Box>((box, pane) => overlap(box, pane.getBoundingClientRect()), overlap(whole, all));
      const at = empty(seen) ? "" : [seen.left, seen.top, seen.right, seen.bottom, all.right, all.bottom].map(Math.round).join();
      if (at === mark.at) continue;
      mark.at = at;
      for (const node of [mark.ring, mark.tag]) if (node) node.style.visibility = at ? "visible" : "hidden";
      if (!at) continue;
      if (mark.ring) Object.assign(mark.ring.style, { left: `${seen.left - 5}px`, top: `${seen.top - 5}px`, width: `${seen.right - seen.left + 10}px`, height: `${seen.bottom - seen.top + 10}px` });
      if (mark.tag) {
        const { offsetWidth, offsetHeight } = mark.tag;
        const below = seen.bottom + 10;
        const fits = below + offsetHeight <= all.bottom - 4;
        Object.assign(mark.tag.style, { left: `${Math.max(all.left + 8, Math.min(seen.left, all.right - offsetWidth - 8))}px`, top: `${fits ? below : Math.max(all.top + 4, seen.top - offsetHeight - 10)}px` });
      }
    }
    following = marked.length ? view.requestAnimationFrame(follow) : undefined;
  };
  const node = (css: string, words?: string): HTMLElement => {
    const made = root.createElement("div");
    made.dataset.mark = "";
    made.style.cssText = `position:absolute;box-sizing:border-box;${css}`;
    if (words) made.textContent = words;
    layer().append(made);
    return made;
  };
  const TAG = `max-width:280px;padding:6px 10px;border-radius:8px;background:${COLOUR};color:#fff;box-shadow:0 4px 16px rgba(0,0,0,.25)`;
  const draw = (on: Element, part: Area, ring: boolean, words?: string) => {
    marked.push({
      on,
      panes: panesOf(on),
      part,
      ring: ring ? node(`visibility:hidden;border:3px solid ${COLOUR};border-radius:10px`) : undefined,
      tag: words ? node(`visibility:hidden;${TAG}`, words) : undefined,
      at: "new",
    });
  };

  return {
    async look(_signal, asked): Promise<Look> {
      const controls: Control[] = [];
      const within = modal();
      const views = (
        await Promise.all(
          (await framesIn(within ?? root)).map(async ({ link, clip }) => {
            const { name } = link;
            const look = await link
              .ask({ kind: "look", clip, ...(asked?.things ? { things: true } : {}), ...(asked?.find ? { find: asked.find } : {}) }, FRAME_LOOK_MS)
              .catch(() => (link.element.isConnected ? { title: name, text: UNSEEN, controls: [], things: [] } : undefined));
            const own = <Entry extends Thing>(entries: readonly Entry[] = []): Entry[] => entries.map((entry) => ({ ...entry, ref: `${name}.${entry.ref}` }));
            return look && { title: clean(link.element.title) || look.title, text: look.text, controls: own(look.controls), things: own(look.things) };
          }),
        )
      ).filter((entry) => entry !== undefined);
      const theirs = views.flatMap((entry) => entry.controls).slice(0, FRAME_CONTROLS);
      const found = [...(within ?? root).querySelectorAll(INTERACTIVE)];
      const top = within ? [] : found.filter((element) => element.closest(ON_TOP));
      for (const element of new Set([...top, ...found])) {
        if (controls.length >= MAX_CONTROLS - theirs.length) break;
        if (ignored(element) || element.closest(HIDDEN) || (element as HTMLInputElement).disabled || element.getAttribute("aria-disabled") === "true" || !(visible(element) || drawn(element))) continue;
        const control = describe(element);
        if (control.label || control.value) controls.push(control);
      }
      const shown = views.map(({ title, text }) => `[${title}] ${text.slice(0, FRAME_TEXT)}`).join(" ");
      const text = `${shown}${shown ? " " : ""}${clean(((within as HTMLElement | undefined) ?? root.body)?.innerText, 4_000)}`.slice(0, 4_000);
      return { url: view.location.href, title: root.title, text, controls: [...controls, ...theirs], ...(asked?.things ? { things: [...thingsIn(within ?? root, asked.find), ...views.flatMap((entry) => entry.things)].sort((one, other) => Number(one.away ?? false) - Number(other.away ?? false)).slice(0, MAX_THINGS + MAX_AWAY) } : {}) };
    },
    async act(step: Step, text, signal) {
      if (signal?.aborted) return { ok: false, error: "Stopped." };
      if (step.kind === "scroll") {
        const middle = linkAt(root.elementFromPoint(view.innerWidth / 2, view.innerHeight / 2));
        // A view with nothing left to scroll leaves it to the page around it, as a wheel does.
        if (middle && (await middle.ask({ kind: "act", step }, FRAME_ACT_MS, signal)).moved) return { ok: true, moved: true };
        const held = pane();
        const from = held.scrollTop;
        held.scrollBy({ top: (step.direction === "down" ? 0.8 : -0.8) * held.clientHeight, behavior: "instant" });
        await settle();
        return { ok: true, moved: held.scrollTop !== from };
      }
      const there = step.ref ? inFrame(step.ref) : undefined;
      if (there) {
        const onto = "toRef" in step && step.toRef ? inFrame(step.toRef) : undefined;
        if ("toRef" in step && step.toRef && onto?.link !== there.link) return { ok: false, error: "That can't be carried from one view to another." };
        // Once it is asked, it may be done whatever comes back.
        const done = await there.link.ask({ kind: "act", step: { ...step, ref: there.ref, ...(onto ? { toRef: onto.ref } : {}) }, ...(text === undefined ? {} : { text }) }, FRAME_ACT_MS, signal).catch((error: unknown) => ({ ok: false, error: `${error instanceof Error ? error.message : "The view did not answer."} It may have been done: look before trying again.` }));
        // What it did can change the page around it as well.
        await settle();
        return done;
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
    async annotate(marks: readonly Mark[]) {
      if (following !== undefined) view.cancelAnimationFrame(following);
      following = undefined;
      marked = [];
      for (const old of layer().querySelectorAll("[data-mark]")) old.remove();
      const theirs = new Map<FrameLink, Mark[]>([...links.values()].filter(({ ready }) => ready).map((link) => [link, []]));
      let count = 0;
      let first: Element | undefined;
      let inView = false;
      for (const mark of marks) {
        const ref = "ref" in mark ? mark.ref : undefined;
        const there = ref ? inFrame(ref) : undefined;
        if (there) {
          theirs.get(there.link)?.push({ ...mark, ref: there.ref } as Mark);
          continue;
        }
        const words = mark.kind === "text" ? mark.text : mark.label;
        if (mark.kind === "area") {
          const [left, top, right, bottom] = mark.area;
          const box = { left: left * view.innerWidth, top: top * view.innerHeight, right: right * view.innerWidth, bottom: bottom * view.innerHeight };
          let on = root.elementFromPoint((box.left + box.right) / 2, (box.top + box.bottom) / 2);
          const link = linkAt(on);
          if (link) {
            const { left: x, top: y, right: toX, bottom: toY } = inside(link.element, box);
            const [wide, high] = [link.element.clientWidth || 1, link.element.clientHeight || 1];
            theirs.get(link)?.push({ ...mark, area: [x / wide, y / high, toX / wide, toY / high] });
            continue;
          }
          const size = Math.max(1, (box.right - box.left) * (box.bottom - box.top));
          const holds = (element: Element): boolean => {
            const part = overlap(element.getBoundingClientRect(), box);
            return !empty(part) && ((part.right - part.left) * (part.bottom - part.top)) / size >= HOLDS;
          };
          while (on?.parentElement && !holds(on)) on = on.parentElement;
          if (!on || ignored(on)) continue;
          const own = on.getBoundingClientRect();
          draw(on, [(box.left - own.left) / (own.width || 1), (box.top - own.top) / (own.height || 1), (box.right - own.left) / (own.width || 1), (box.bottom - own.top) / (own.height || 1)], true, words);
          count += 1;
        } else if (mark.kind === "point") {
          node(`left:${mark.x - 14}px;top:${mark.y - 14}px;width:28px;height:28px;border-radius:50%;border:3px solid ${COLOUR}`);
          if (words) node(`left:${mark.x + 18}px;top:${mark.y - 12}px;${TAG}`, words);
          count += 1;
        } else if (ref) {
          const on = refs.get(ref);
          if (!on?.isConnected) continue;
          draw(on, [0, 0, 1, 1], mark.kind === "outline", words);
          count += 1;
          first ??= on;
          inView ||= seenOf(on) !== undefined;
        } else {
          node(`left:24px;top:24px;${TAG}`, words);
          count += 1;
        }
      }
      // A mark nobody sees shows nothing.
      if (first && !inView) first.scrollIntoView({ block: "center", behavior: "instant" });
      follow();
      // oxlint-disable-next-line landmines/no-silent-catch, zygstinct/no-swallowed-catch -- a view that went away has no marks: they are not counted, and the caller reads the count
      const inFrames = await Promise.all([...theirs].map(([link, own]) => link.ask({ kind: "marks", marks: own }, FRAME_LOOK_MS).catch(() => 0)));
      return inFrames.reduce((sum, own) => sum + own, count);
    },
    async at(x, y): Promise<Spot | undefined> {
      const hit = root.elementFromPoint(x, y);
      if (!hit || ignored(hit)) return undefined;
      if (hit.tagName === "IFRAME" && options.frames) {
        await framesIn(modal() ?? root);
        const link = linkAt(hit);
        const place = inside(hit as HTMLIFrameElement, { left: x, top: y, right: x, bottom: y });
        const spot = link && (await link.ask({ kind: "at", x: place.left, y: place.top }, FRAME_LOOK_MS));
        if (spot) return { ...spot, ref: `${link.name}.${spot.ref}` };
      }
      const control = hit.closest(INTERACTIVE);
      const on = control ?? hit.closest(THINGS) ?? hit;
      const { ref, role, label } = describe(on);
      return { ref, role: control ? role : on.matches(PICTURES) ? "picture" : "passage", label, text: clean((on as HTMLElement).innerText ?? on.textContent, 600) };
    },
    onStop(listener) {
      let last = -Infinity;
      const pressed = (event: KeyboardEvent) => {
        if (!event.isTrusted || event.key !== "Escape" || event.repeat) return;
        if (event.timeStamp - last <= STOP_WITHIN_MS) listener();
        last = event.timeStamp;
      };
      stopListeners.add(listener);
      view.addEventListener("keydown", pressed, { capture: true });
      return () => {
        stopListeners.delete(listener);
        view.removeEventListener("keydown", pressed, { capture: true });
      };
    },
    onPersonInput(listener) {
      const heard = (event: Event) => {
        if (event.isTrusted) listener();
      };
      const kinds = ["pointerdown", "keydown", "wheel", "touchstart"] as const;
      personListeners.add(listener);
      for (const kind of kinds) view.addEventListener(kind, heard, { capture: true, passive: true });
      return () => {
        personListeners.delete(listener);
        for (const kind of kinds) view.removeEventListener(kind, heard, { capture: true });
      };
    },
  };
}
