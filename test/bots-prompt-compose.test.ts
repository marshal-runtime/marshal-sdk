import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import {
  composerAutonomySection,
  pipelineDeterministicSection,
  routineUnattendedSection,
  workerAutonomySection,
} from "../src/bots/core/autonomy-sections.js";
import {
  BOT_PROMPT_BASE,
  botPromptOverride,
  composePromptSections,
  leanBotPrompt,
  PROMPT_SLOTS,
  slotOfExtra,
  type BotPromptRole,
} from "../src/bots/core/prompt-compose.js";
import { assembleHostPrompt, type PromptLayer } from "../src/prompt.js";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const fixture = JSON.parse(fs.readFileSync(path.join(repoRoot, "test", "fixtures", "desktop-v2-prompt.json"), "utf8")) as {
  slots: Record<string, string>;
  cases: {
    name: string;
    input: {
      v2: { delegation: boolean; runtime: false | "trusted" | "brokered"; hostTools: boolean };
      roleText: string;
      knowledge: boolean;
      extensions: boolean;
      notableExtensions: string;
      browserGuidance: string;
      sessionContext: string;
    };
  }[];
};

const botLayer = (): PromptLayer => ({
  role: "worker",
  soul: "Soul overlay.",
  sections: [{ id: "bot", text: "## You are a bot\nCharter." }],
  sessionContext: { text: "Session note.", memories: { entries: [{ id: "m1", text: "a memory" }] as never, omittedCount: 0 } },
});

test("no overrides: the output equals the input byte for byte, for every desktop case and a bot layer", () => {
  const layers: PromptLayer[] = fixture.cases.map(({ input }) => ({
    surface: { id: "desktop", coreSlots: fixture.slots, sections: [] },
    core: input.v2,
    roleText: input.roleText,
    knowledge: input.knowledge,
    extensions: input.extensions ? { notable: input.notableExtensions } : false,
    sections: input.browserGuidance ? [{ id: "browser", text: input.browserGuidance }] : [],
    sessionContext: { text: input.sessionContext },
  }));
  layers.push(botLayer());
  assert.equal(layers.length, fixture.cases.length + 1);
  for (const layer of layers) {
    const assembled = assembleHostPrompt(layer);
    assert.deepEqual(composePromptSections(assembled), assembled);
    assert.deepEqual(composePromptSections(assembled.sections), assembled);
  }
});

test("replace, omit and order change only what they name", () => {
  const assembled = assembleHostPrompt(botLayer());
  const ids = assembled.sections.map((section) => section.id);
  const out = composePromptSections(assembled, {
    replace: { "extra.soul": "New soul.", "role.worker": "" },
    omit: ["core.v2.identity"],
    order: ["extra.host.bot", "nope"],
  });
  const outIds = out.sections.map((section) => section.id);
  assert.equal(outIds[0], "extra.host.bot");
  assert.ok(!outIds.includes("core.v2.identity"));
  assert.ok(!outIds.includes("role.worker"));
  assert.equal(out.sections.find((section) => section.id === "extra.soul")?.text, "New soul.");
  assert.deepEqual(
    outIds.filter((id) => id !== "extra.host.bot"),
    ids.filter((id) => id !== "extra.host.bot" && id !== "core.v2.identity" && id !== "role.worker"),
  );
  assert.equal(out.content, out.sections.map((section) => section.text).join("\n\n"));
});

test("extra with an anchor goes next to it; a missing anchor, a bad id and a duplicate throw", () => {
  const assembled = assembleHostPrompt(botLayer());
  const after = composePromptSections(assembled, { extra: [{ id: "x.after", text: "A", after: "extra.soul" }] });
  const ids = after.sections.map((section) => section.id);
  assert.equal(ids[ids.indexOf("extra.soul") + 1], "x.after");
  const before = composePromptSections(assembled, { extra: [{ id: "x.before", text: "B", before: "extra.soul" }] });
  const beforeIds = before.sections.map((section) => section.id);
  assert.equal(beforeIds[beforeIds.indexOf("extra.soul") - 1], "x.before");
  assert.throws(() => composePromptSections(assembled, { extra: [{ id: "x", text: "A", after: "nope" }] }), /not in the prompt/);
  assert.throws(() => composePromptSections(assembled, { extra: [{ id: "Bad Id", text: "A" }] }), /Invalid prompt section id/);
  assert.throws(() => composePromptSections(assembled, { extra: [{ id: "d", text: "1" }, { id: "d", text: "2" }] }), /Duplicate/);
  assert.throws(() => composePromptSections([{ id: "a", text: "1" }, { id: "a", text: "2" }]), /Duplicate/);
});

test("an extra with an id already present replaces that section in place", () => {
  const assembled = assembleHostPrompt(botLayer());
  const out = composePromptSections(assembled, { extra: [{ id: "extra.soul", text: "Replaced." }] });
  assert.deepEqual(out.sections.map((section) => section.id), assembled.sections.map((section) => section.id));
  assert.equal(out.sections.find((section) => section.id === "extra.soul")?.text, "Replaced.");
});

// The slot -> anchor table: each canonical slot places a new section after the last base section at or before its own slot.
const SLOT_CASES: [string, string, string][] = [
  ["identity.name", "surface.cloud-headless", "after"],
  ["role.extra", "role.worker", "after"],
  ["soul.second", "extra.soul", "after"],
  ["preferences.person", "extra.soul", "after"],
  ["autonomy.test", "extra.soul", "after"],
  ["output_contract.x", "extra.soul", "after"],
  ["capabilities.x", "extra.host.bot", "after"],
  ["skills.x", "extra.host.bot", "after"],
  ["context.x", "extra.context.session", "after"],
  ["memories.x", "extra.context.memory", "after"],
  ["live_state.x", "extra.context.memory", "after"],
  ["unknown-slot.x", "extra.context.session", "after"],
];

test("slot placement: each canonical slot lands where the table says", () => {
  const assembled = assembleHostPrompt(botLayer());
  const ids = assembled.sections.map((section) => section.id);
  assert.ok(ids.includes("extra.context.session") && ids.includes("extra.context.memory"));
  for (const [id, anchor, where] of SLOT_CASES) {
    const out = composePromptSections(assembled, { extra: [{ id, text: "T" }] });
    const outIds = out.sections.map((section) => section.id);
    const at = outIds.indexOf(id);
    assert.ok(at >= 0, id);
    assert.equal(where, "after");
    assert.equal(outIds[at - 1], anchor, `${id} sits after ${anchor}`);
    assert.deepEqual(outIds.filter((other) => other !== id), ids, `${id} leaves the base order alone`);
  }
});

test("slot placement keeps the order the slots name", () => {
  const assembled = assembleHostPrompt(botLayer());
  const out = composePromptSections(assembled, {
    extra: [
      { id: "live_state.clock", text: "now" },
      { id: "autonomy.a", text: "A" },
      { id: "preferences.p", text: "P" },
      { id: "context.c", text: "C" },
    ],
  });
  const ids = out.sections.map((section) => section.id);
  const pos = (id: string) => ids.indexOf(id);
  assert.ok(pos("extra.soul") < pos("preferences.p") && pos("preferences.p") < pos("autonomy.a") && pos("autonomy.a") < pos("extra.host.bot"));
  assert.ok(pos("context.c") < pos("extra.context.memory"));
  assert.equal(ids[ids.length - 1], "live_state.clock");
  assert.equal(slotOfExtra("nothing.here"), "context");
  assert.deepEqual([...PROMPT_SLOTS].slice(0, 3), ["identity", "role", "soul"]);
});

test("autonomy sections: ids parse, every boundary appears, and only their own words", () => {
  const boundaries = ["Never write to production.", "Never post outside your channel."];
  const params = { principal: "the bot's owner", output: "a short result block", boundaries };
  const built = [
    composerAutonomySection({ principal: params.principal, boundaries }),
    workerAutonomySection(params),
    routineUnattendedSection(params),
    pipelineDeterministicSection(params),
  ];
  assert.deepEqual(built.map((section) => section.id), ["autonomy.composer", "autonomy.worker", "autonomy.routine-unattended", "autonomy.pipeline"]);
  for (const section of built) {
    assert.ok(/^[a-z0-9][a-z0-9._-]*$/.test(section.id));
    assert.ok(section.text.length > 0);
  }
  for (const section of built.slice(0, 3)) for (const line of boundaries) assert.ok(section.text.includes(line), section.id);
  for (const section of built) for (const word of ["Marley", "Shopify", "brand", "storefront"]) assert.ok(!section.text.includes(word), `${section.id} has ${word}`);
  assert.ok(built[0]!.text.includes("Plain assistant text is never delivered"));
  assert.ok(built[1]!.text.includes("never speak"));
  assert.ok(built[1]!.text.includes("<result>") && built[0]!.text.includes("`<result>` block"));
  assert.ok(built[2]!.text.includes("Silence is success"));
  assert.ok(workerAutonomySection({ ...params, blockerTool: "recordDecision" }).text.includes("`recordDecision`"));
});

test("a composed bot prompt places the autonomy section after the soul", () => {
  const assembled = assembleHostPrompt(botLayer());
  const out = composePromptSections(assembled, { extra: [workerAutonomySection({ principal: "x", output: "y", boundaries: [] })] });
  const ids = out.sections.map((section) => section.id);
  assert.ok(ids.indexOf("autonomy.worker") > ids.indexOf("extra.soul") && ids.indexOf("autonomy.worker") < ids.indexOf("extra.host.bot"));
});

test("lean base keeps the role, soul, bot section and memory; drops the core; is shorter", () => {
  const assembled = assembleHostPrompt(botLayer());
  const lean = leanBotPrompt(assembled);
  const ids = lean.sections.map((section) => section.id);
  for (const keep of ["role.worker", "extra.soul", "extra.host.bot", "extra.context.memory"]) assert.ok(ids.includes(keep), keep);
  assert.ok(!ids.some((id) => id.startsWith("core.")));
  assert.ok(lean.content.length < assembled.content.length / 2);
});

test("botPromptOverride: lean roles drop the core, full roles keep it, both take overrides", () => {
  const roles = Object.keys(BOT_PROMPT_BASE) as BotPromptRole[];
  assert.deepEqual(roles.filter((role) => BOT_PROMPT_BASE[role] === "full"), ["worker", "routine-tier1"]);
  const layer = botLayer();
  const full = assembleHostPrompt(layer);
  for (const role of roles) {
    const prompt = assembleHostPrompt({ ...layer, override: botPromptOverride(role) });
    if (BOT_PROMPT_BASE[role] === "full") assert.equal(prompt.content, full.content, role);
    else {
      assert.ok(prompt.content.length < full.content.length, role);
      const memory = full.sections.find((section) => section.id === "extra.context.memory")!.text;
      for (const text of ["Soul overlay.", "## You are a bot", memory]) assert.ok(prompt.content.includes(text), `${role} keeps ${text}`);
    }
  }
  const worker = assembleHostPrompt({ ...layer, override: botPromptOverride("worker", { extra: [pipelineDeterministicSection({ output: "z" })] }) });
  assert.ok(worker.content.includes("Operating contract") && worker.content.includes(full.sections[0]!.text));
  const composer = assembleHostPrompt({ ...layer, override: botPromptOverride("composer", { omit: ["extra.soul"] }) });
  assert.ok(!composer.content.includes("Soul overlay.") && composer.content.includes("## You are a bot"));
});

test("without a soul, autonomy goes after the role section; an extra\'s text is trimmed like the assembler\'s", () => {
  const assembled = assembleHostPrompt({ role: "worker", sections: [{ id: "bot", text: "Charter." }] });
  const out = composePromptSections(assembled, { extra: [{ id: "autonomy.x", text: "\nA\n\n" }] });
  const ids = out.sections.map((section) => section.id);
  assert.equal(ids[ids.indexOf("autonomy.x") - 1], "role.worker");
  assert.equal(out.sections.find((section) => section.id === "autonomy.x")?.text, "A");
  assert.ok(!out.content.includes("\n\n\n"));
});
