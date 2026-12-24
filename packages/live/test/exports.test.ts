import assert from "node:assert/strict";
import { test } from "node:test";
import * as surface from "../src/index.js";
import type { HostedCall } from "../src/index.js";
import { flush, start } from "./stand-in.js";

test("what a surface can import holds nothing that reaches the sound", () => {
  // A name added here is one every surface can use. A player, a line, a microphone or LiveCall belongs in internal.ts.
  assert.deepEqual(Object.keys(surface).sort(), ["CHANGES_FROM", "FRAME_HELLO", "FrameLink", "GESTURES", "HANDS_TOOLS", "Hands", "NOTE_INSTRUCTIONS", "SAYS", "SCREEN_TOOLS", "THEIR_WORDS", "changedNote", "createDomDriver", "createHandsTools", "createSessionDriver", "createStepDecider", "drawNoteCard", "hostCall", "notYet", "noteCard", "offersOf", "readStepQuestion", "serveFrame", "stepWords", "whenTheyAsked"]);
});

test("a call, and the call a tool is handed, is only what a surface may use", async (t) => {
  let handed: HostedCall | undefined;
  const { call, line } = await start(t, {
    tools: {
      look_up: {
        run: async (_args, context) => {
          handed = context.call;
          return { ok: true };
        },
      },
    },
  });
  line(0).receive({ event_type: "function_call", call_id: "c1", name: "look_up", arguments: {} });
  await flush();
  assert.equal(handed, call);
  assert.deepEqual(Object.keys(call).sort(), ["active", "end", "getState", "lookAt", "pointed", "setMuted", "show", "sound", "start", "stopWork", "subscribe", "tell", "tellWhenQuiet", "type"]);
  assert.equal(Object.getPrototypeOf(call), Object.prototype);
});
