import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { openLine, type LiveSocket } from "../src/line.js";
import { bytesFromBase64 } from "../src/pcm.js";

/** A Duplex line on a stand-in socket; the clock moves only when told to. `sent`: the sound it was sent, in milliseconds, and whether it was silence. */
async function openQuietLine(t: TestContext) {
  t.mock.timers.enable({ apis: ["setInterval", "setTimeout", "Date"], now: 1_000_000 });
  const sent: { ms: number; silent: boolean }[] = [];
  const socket: LiveSocket = {
    readyState: 1,
    binaryType: "arraybuffer",
    onopen: null,
    onmessage: null,
    onclose: null,
    onerror: null,
    send(data) {
      const message = JSON.parse(String(data)) as { event_type: string; data?: string };
      if (message.event_type !== "input.audio.append") return;
      const bytes = new Uint8Array(bytesFromBase64(message.data ?? ""));
      sent.push({ ms: bytes.byteLength / 32, silent: bytes.every((byte) => byte === 0) });
    },
    close() {},
  };
  const opening = openLine({
    ticket: { protocol: "interactions", model: "m", socketUrl: "wss://line.test", token: "t", interactionId: "i", inputRate: 16_000, outputRate: 24_000 },
    createSocket: () => socket,
    onEvent() {},
    onDrop() {},
  });
  socket.onopen?.({} as Event);
  socket.onmessage?.({ data: JSON.stringify({ event_type: "interaction.connected" }) } as MessageEvent);
  const line = await opening;
  const speak = (blocks: number) => {
    for (let block = 0; block < blocks; block += 1) line.audio(new Int16Array(640).fill(4_000));
  };
  const silence = () => sent.reduce((total, block) => total + (block.silent ? block.ms : 0), 0);
  return { line, silence, speak, voice: () => sent.reduce((total, block) => total + (block.silent ? 0 : block.ms), 0) };
}

test("a line with no microphone is sent as much silence as time goes by", async (t) => {
  const { silence } = await openQuietLine(t);
  for (let at = 0; at < 5_000; at += 125) t.mock.timers.tick(125);
  assert.ok(Math.abs(silence() - 5_000) <= 250, String(silence()));
});

test("after a page that stood still the owner's waiting sound goes to the line, with no silence before it", async (t) => {
  const { silence, speak, voice } = await openQuietLine(t);
  for (let at = 0; at < 2_000; at += 40) {
    speak(1);
    t.mock.timers.tick(40);
  }
  assert.equal(silence(), 0);
  // Nothing of the page ran for 1.5 s: its timer comes first, then all the blocks that waited.
  t.mock.timers.setTime(Date.now() + 1_500);
  t.mock.timers.tick(1);
  assert.equal(silence(), 0);
  speak(37);
  for (let at = 0; at < 2_000; at += 40) {
    speak(1);
    t.mock.timers.tick(40);
  }
  assert.equal(silence(), 0);
  assert.equal(voice(), 137 * 40);
});

test("a microphone that stopped while the page stood still is made up for", async (t) => {
  const { silence, speak } = await openQuietLine(t);
  speak(1);
  t.mock.timers.setTime(Date.now() + 1_500);
  for (let at = 0; at < 1_000; at += 125) t.mock.timers.tick(125);
  assert.ok(silence() >= 2_200, String(silence()));
});
