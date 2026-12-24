import assert from "node:assert/strict";
import { mock, test } from "node:test";
import { MicTail } from "../src/mic-tail.js";
import { bytesFromBase64 } from "../src/pcm.js";
import { flush, sound, start, type Message } from "./stand-in.js";

const BLOCK_MS = 40;
const block = (level: number) => Int16Array.from({ length: 640 }, (_, at) => (at % 2 ? level : -level));
/** What a line was sent of the microphone, by loudness; zeros are the line's own silence. */
const heard = (sent: readonly Message[]) => sent.filter(({ event_type }) => event_type === "input.audio.append").map(({ data }) => Math.abs(new Int16Array(bytesFromBase64(data))[0] ?? 0));
type Started = Awaited<ReturnType<typeof start>>;
/** The person talks: one block every 40 ms, while Google's own sound goes on where there is a line. */
async function talk({ device }: Started, levels: readonly number[], line?: { receive(message: Message): void }) {
  for (const level of levels) {
    device.mic(block(level));
    line?.receive(sound(3));
    mock.timers.tick(BLOCK_MS);
    await flush();
  }
}
const times = (level: number, count: number) => Array<number>(count).fill(level);
const words = (from: number, count: number) => Array.from({ length: count }, (_, index) => from + index);

test("what they say while the line is down is heard on the next one, once and in order, and they are in step again after a pause", async (t) => {
  const call = await start(t, { retryDelay: undefined as never });
  await talk(call, times(20, 80), call.line(0));
  await call.line(0).drop(1006);
  await talk(call, words(4_000, 50));
  await call.line(1).open();
  const { sent } = call.line(1);
  await talk(call, [...words(5_000, 25), ...times(20, 80), ...words(6_000, 25), ...times(20, 5)], call.line(1));
  assert.deepEqual(heard(sent).filter((level) => level > 1_000), [...words(4_000, 50), ...words(5_000, 25), ...words(6_000, 25)]);
  // The last words come as they are said, not two seconds later.
  assert.ok(heard(sent).at(-1)! < 1_000);
});

test("nothing is sent late when they were quiet, and nothing they said before the drop comes twice", async (t) => {
  const call = await start(t);
  await talk(call, [...times(20, 80), ...words(4_000, 10), ...times(20, 5)], call.line(0));
  await call.line(0).drop(1006);
  await talk(call, times(20, 25));
  await call.line(1).open();
  assert.deepEqual(heard(call.line(1).sent), []);
});

test("a fan is not taken for words: late words still catch up in their pauses", () => {
  mock.timers.enable({ apis: ["Date"], now: 1_000_000 });
  const tail = new MicTail();
  const silent = [...times(700, 80), ...times(5_000, 20), ...times(700, 20)].map((level) => {
    mock.timers.tick(BLOCK_MS);
    return tail.add(block(level)).silent;
  });
  assert.deepEqual(silent, [...times(1, 80), ...times(0, 20), ...times(1, 20)].map(Boolean));
  mock.timers.reset();
});

test("muted while late words go in, no more of them do", async (t) => {
  const call = await start(t);
  await talk(call, times(20, 80), call.line(0));
  await call.line(0).drop(1006);
  await talk(call, words(4_000, 60));
  await call.line(1).open();
  await talk(call, times(20, 5), call.line(1));
  call.call.setMuted(true);
  const before = heard(call.line(1).sent).filter((level) => level > 1_000).length;
  assert.ok(before > 0 && before < 30, String(before));
  for (let at = 0; at < 3_000; at += 100) mock.timers.tick(100);
  assert.equal(heard(call.line(1).sent).filter((level) => level > 1_000).length, before);
});

test("dropped again before all late words went in, the rest goes to the line after it", async (t) => {
  const call = await start(t);
  await talk(call, times(20, 80), call.line(0));
  await call.line(0).drop(1006);
  await talk(call, words(4_000, 50));
  await call.line(1).open();
  await talk(call, times(20, 20), call.line(1));
  await call.line(1).drop(1006);
  await call.line(2).open();
  await talk(call, times(20, 80), call.line(2));
  const both = [...heard(call.line(1).sent), ...heard(call.line(2).sent)].filter((level) => level > 1_000);
  assert.deepEqual([...new Set(both)], words(4_000, 50));
});

test("a line that brings nothing for ten seconds is dead, though its socket still says it is open", async (t) => {
  const { call, line, lines } = await start(t);
  const quiet = async (ms: number) => {
    for (let at = 0; at < ms; at += 250) {
      mock.timers.tick(250);
      await flush();
    }
  };
  line(0).receive(sound(3));
  await quiet(8_000);
  line(0).receive(sound(3));
  await quiet(8_000);
  assert.equal(call.getState().phase, "live", "the longest real pause is about five seconds");
  await quiet(4_000);
  assert.equal(call.getState().phase, "reconnecting");
  assert.equal(lines(), 2);
  await line(1).open();
  assert.equal(call.getState().phase, "live");
});

test("a page that stood still does not take its line for dead", async (t) => {
  const { call, line, lines } = await start(t);
  line(0).receive(sound(3));
  mock.timers.setTime(Date.now() + 60_000);
  mock.timers.tick(1);
  await flush();
  line(0).receive(sound(3));
  mock.timers.tick(2_000);
  await flush();
  assert.equal(call.getState().phase, "live");
  assert.equal(lines(), 1);
});
