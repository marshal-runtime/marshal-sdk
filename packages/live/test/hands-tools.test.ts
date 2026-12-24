import assert from "node:assert/strict";
import { test } from "node:test";
import type { Driver, Mark, Step } from "../src/driver.js";
import { createHandsTools } from "../src/hands-tools.js";

const signal = new AbortController().signal;

/** A screen with one button, and hands on it that decide to press it. */
function screen() {
  const marks: Mark[] = [];
  const pressed: Step[] = [];
  const driver: Driver = {
    look: async () => ({ url: "", title: "Orders", text: pressed.length ? "Exported" : "", controls: [{ ref: "s4", role: "button", label: "Export" }], picture: "jpeg" }),
    act: async (step) => {
      pressed.push(step);
      return { ok: true };
    },
    annotate: async (drawn) => marks.push(...drawn),
  };
  const made = createHandsTools({ driver, decide: async () => (pressed.length ? { next: "done", confidence: 1, changes: 0, ms: 1 } : { next: "act", step: { kind: "click", ref: "s4" }, confidence: 1, changes: 1, ms: 1 }) });
  return { ...made, marks, pressed };
}

test("the screen tools answer without a call: what is there, and an outline on it", async () => {
  const { tools, marks } = screen();
  const seen = await tools.read_screen.run({}, { signal });
  assert.equal(seen.title, "Orders");
  assert.equal("picture" in seen, false);
  assert.deepEqual(await tools.point_at.run({ marks: [{ ref: "s4", label: "Here" }] }, { signal }), { ok: true });
  assert.deepEqual(marks, [{ kind: "outline", ref: "s4", label: "Here" }]);
});

test("a step that changes something waits for their yes, there too", async () => {
  const { tools, pressed } = screen();
  assert.equal((await tools.do.run({ goal: "export the orders" }, { signal })).state, "needs_ok");
  assert.deepEqual(pressed, []);
  await tools.do.run({ goal: "export the orders", their_yes: true }, { signal });
  assert.deepEqual(pressed, [{ kind: "click", ref: "s4" }]);
});
