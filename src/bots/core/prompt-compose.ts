import type { assembleHostPrompt } from "../../prompt.js";

/** What `assembleHostPrompt` returns. */
export type AssembledAgentPrompt = ReturnType<typeof assembleHostPrompt>;

/** One section of an assembled prompt, as `assembleHostPrompt` returns it. */
export interface ComposedSection {
  id: string;
  text: string;
}

/** A section a bot adds. With `after` or `before` it sits next to that id; without, it goes by its canonical slot. */
export interface ExtraPromptSection extends ComposedSection {
  after?: string;
  before?: string;
}

export interface PromptCompositionOverrides {
  /** Ids to move to the front, in this order. Every other section keeps its place. Unknown ids are ignored. */
  order?: readonly string[];
  /** New text for a section; an empty string omits it. */
  replace?: Readonly<Record<string, string>>;
  omit?: readonly string[];
  /** Sections to add; one whose id is already present replaces that section in place. */
  extra?: readonly ExtraPromptSection[];
}

/** The canonical slots, in the order a bot prompt reads. A new section's slot is the first dot-separated part of its id. */
export const PROMPT_SLOTS = [
  "identity",
  "role",
  "soul",
  "preferences",
  "autonomy",
  "output_contract",
  "capabilities",
  "skills",
  "context",
  "memories",
  "live_state",
] as const;

export type PromptSlot = (typeof PROMPT_SLOTS)[number];

const SECTION_ID = /^[a-z0-9][a-z0-9._-]*$/;

/** The slot a new section's id names; an id outside the list sits in `context`. */
export function slotOfExtra(id: string): PromptSlot {
  const head = id.split(".", 1)[0] as PromptSlot;
  return (PROMPT_SLOTS as readonly string[]).includes(head) ? head : "context";
}

/**
 * The slot an id of `assembleHostPrompt`'s output counts as when a new section is placed against it. The assembler prefixes
 * the layer's own sections with `extra.` (soul, knowledge, extensions, `host.*`, `context.*`).
 */
export function slotOfAssembled(id: string): PromptSlot {
  if (id.startsWith("core.") || id.startsWith("surface.")) return "identity";
  if (id.startsWith("role.")) return "role";
  const bare = id.startsWith("extra.") ? id.slice("extra.".length) : id;
  if (bare === "soul") return "soul";
  if (bare === "context.memory") return "memories";
  if (bare === "context.skills") return "skills";
  if (bare.startsWith("context.")) return "context";
  if (bare === "knowledge" || bare === "extensions" || bare.startsWith("host.")) return "capabilities";
  return slotOfExtra(bare);
}

const rank = (slot: PromptSlot) => PROMPT_SLOTS.indexOf(slot);

function assertId(id: string): void {
  if (!SECTION_ID.test(id)) throw new Error(`Invalid prompt section id: ${id}`);
}

/**
 * Compose a bot's prompt over the sections `assembleHostPrompt` already returns: apply the host's overrides and return the
 * same shape. With no overrides the input comes back unchanged, byte for byte. It never builds a second assembler.
 *
 * A new section without an anchor goes after the last existing section whose slot is at or before its own (at the front when
 * there is none), so the base never moves.
 */
export function composePromptSections(
  base: AssembledAgentPrompt | readonly ComposedSection[],
  overrides: PromptCompositionOverrides = {},
): AssembledAgentPrompt {
  const input = "sections" in base ? base.sections : base;
  let sections: ComposedSection[] = input.map(({ id, text }) => ({ id, text }));
  const seen = new Set<string>();
  for (const section of sections) {
    assertId(section.id);
    if (seen.has(section.id)) throw new Error(`Duplicate prompt section id: ${section.id}`);
    seen.add(section.id);
  }
  const extras = overrides.extra ?? [];
  for (const extra of extras) assertId(extra.id);
  const extraIds = new Set<string>();
  for (const extra of extras) {
    if (extraIds.has(extra.id)) throw new Error(`Duplicate prompt section id: ${extra.id}`);
    extraIds.add(extra.id);
  }

  for (const extra of extras) {
    const at = sections.findIndex((section) => section.id === extra.id);
    if (at >= 0) {
      sections[at] = { id: extra.id, text: extra.text.trim() };
      continue;
    }
    const entry = { id: extra.id, text: extra.text.trim() };
    const anchor = extra.after ?? extra.before;
    let index: number;
    if (anchor !== undefined) {
      const anchorAt = sections.findIndex((section) => section.id === anchor);
      if (anchorAt < 0) throw new Error(`Prompt section "${extra.id}" is placed at "${anchor}", which is not in the prompt`);
      index = extra.after !== undefined ? anchorAt + 1 : anchorAt;
    } else {
      const wanted = rank(slotOfExtra(extra.id));
      index = 0;
      sections.forEach((section, at) => {
        if (rank(slotOfAssembled(section.id)) <= wanted) index = at + 1;
      });
    }
    sections.splice(index, 0, entry);
  }

  const omit = new Set(overrides.omit ?? []);
  sections = sections
    .filter((section) => !omit.has(section.id))
    .map((section) =>
      overrides.replace && Object.hasOwn(overrides.replace, section.id)
        ? { id: section.id, text: overrides.replace[section.id]! }
        : section,
    )
    .filter((section) => section.text.length > 0);

  if (overrides.order?.length) {
    const first: ComposedSection[] = [];
    for (const id of overrides.order) {
      const found = sections.find((section) => section.id === id);
      if (found && !first.includes(found)) first.push(found);
    }
    sections = [...first, ...sections.filter((section) => !first.includes(section))];
  }

  return { content: sections.map((section) => section.text).join("\n\n"), sections };
}

export type BotPromptRole = "composer" | "worker" | "routine-tier1" | "routine-tier2" | "routine-tier3";

/** `full` keeps the Marshal v2 base (v3's append mode). `lean` drops the v2 core sections and keeps everything else. */
export const BOT_PROMPT_BASE: Readonly<Record<BotPromptRole, "full" | "lean">> = {
  composer: "lean",
  worker: "full",
  "routine-tier1": "full",
  "routine-tier2": "lean",
  "routine-tier3": "lean",
};

/**
 * The lean base of a bot role: the assembled prompt without its `core.*` sections. The role text, the soul, every `host.*`
 * section (the bot's charter among them) and the memory block stay; so does the surface text, which describes where the
 * session runs.
 */
export function leanBotPrompt(assembled: AssembledAgentPrompt): AssembledAgentPrompt {
  const sections = assembled.sections.filter((section) => !section.id.startsWith("core."));
  return { content: sections.map((section) => section.text).join("\n\n"), sections };
}

/**
 * A `PromptLayer.override` for a bot role: the role's base (full or lean, {@link BOT_PROMPT_BASE}) with the host's overrides
 * applied. A full base with no overrides returns undefined, which keeps the assembled prompt as it is.
 */
export function botPromptOverride(
  role: BotPromptRole,
  overrides: PromptCompositionOverrides = {},
): (assembled: AssembledAgentPrompt) => string | undefined {
  return (assembled) => {
    const base = BOT_PROMPT_BASE[role] === "lean" ? leanBotPrompt(assembled) : assembled;
    const touched = overrides.order?.length || overrides.replace || overrides.omit?.length || overrides.extra?.length;
    if (base === assembled && !touched) return undefined;
    return composePromptSections(base, overrides).content;
  };
}
