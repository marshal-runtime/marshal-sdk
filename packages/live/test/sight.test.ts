import assert from "node:assert/strict";
import { mock, test } from "node:test";
import { base64FromBytes } from "../src/pcm.js";
import { fitPicture, jpegSize, type FrameSource } from "../src/sight.js";
import { flush, NOW, start, type Message } from "./stand-in.js";

/** As much of a JPEG as says its size: an EXIF block, the start of the frame, and filler. */
const jpeg = (width: number, height: number, bytes = 40, tag = 0) =>
  base64FromBytes(Uint8Array.from([0xff, 0xd8, 0xff, 0xe1, 0, 4, 1, 2, 0xff, 0xc0, 0, 17, 8, height >> 8, height & 255, width >> 8, width & 255, tag, ...Array<number>(bytes).fill(7)]));
const page = (tag: number) => jpeg(1_280, 720, 40, tag);
const pictures = (sent: readonly Message[]) => sent.filter(({ event_type, stream_id }) => event_type === "input.video.append" && stream_id === "screen").map(({ data }) => data as string);
const seconds = async (count: number) => {
  for (let step = 0; step < count * 20; step += 1) {
    mock.timers.tick(50);
    await flush();
  }
};
/** A source that shows `now`, or throws it when it is an Error. */
const source = (kind: FrameSource["kind"], first: string | Error | null) => {
  const made = { kind, now: first, asked: 0, started: 0, stopped: 0, start: async () => void (made.started += 1), stop: () => void (made.stopped += 1), frame: async () => ((made.asked += 1), made.now instanceof Error ? Promise.reject(made.now) : made.now) };
  return made;
};

test("the call sees one picture a second of what they are on, also when nothing changed, and the source ends with the call", async (t) => {
  const tab = source("captured", page(1));
  const { call, line } = await start(t, { sight: tab });
  await seconds(4);
  tab.now = page(2);
  await seconds(2);
  const seen = pictures(line(0).sent);
  assert.ok(seen.length >= 5 && seen.length <= 6, String(seen.length));
  assert.deepEqual([...new Set(seen)], [page(1), page(2)]);
  assert.equal(call.getState().sight, "captured");
  call.end();
  await seconds(3);
  assert.deepEqual([tab.started, tab.stopped, pictures(line(0).sent).length], [1, 1, seen.length]);
  assert.equal(call.getState().sight, undefined);
});

test("a picture that comes quicker than the one before is not sent within its second, where Google would drop it", async (t) => {
  let slow = true;
  const at: number[] = [];
  const tab: FrameSource = { kind: "captured", frame: () => new Promise((resolve) => setTimeout(() => resolve(page(1)), (slow = !slow) ? 600 : 0)) };
  const { line } = await start(t, { sight: tab });
  let known = 0;
  for (let step = 0; step < 200; step += 1) {
    await seconds(0.05);
    const { length } = pictures(line(0).sent);
    if (length > known) at.push(Date.now() - NOW);
    known = length;
  }
  assert.ok(at.length >= 7, String(at.length));
  for (const [index, time] of at.entries()) if (index) assert.ok(time - at[index - 1]! >= 1_000 && time - at[index - 1]! < 1_800, at.join(" "));
});

test("the page's own drawing stands in while nobody captures, and gives way when the capture is back", async (t) => {
  const [tab, drawn] = [source("captured", new Error("no")), source("drawn", page(2))];
  const { call, line } = await start(t, { sight: [tab, drawn] });
  await seconds(3);
  assert.equal(call.getState().sight, "drawn");
  tab.now = page(1);
  await seconds(2);
  assert.equal(call.getState().sight, "captured");
  assert.deepEqual([...new Set(pictures(line(0).sent))], [page(2), page(1)]);
  const { asked } = drawn;
  await seconds(3);
  assert.equal(drawn.asked, asked);
});

test("a source that never answers does not stop the one after it", async (t) => {
  const stuck: FrameSource = { kind: "captured", frame: () => new Promise(() => {}) };
  const { call, line } = await start(t, { sight: [stuck, source("drawn", page(2))] });
  await seconds(8);
  assert.equal(call.getState().sight, "drawn");
  assert.ok(pictures(line(0).sent).length >= 4);
});

test("on a busy machine a picture that takes four seconds is still used, and the model is not told back and forth", async (t) => {
  const told: string[] = [];
  const tab: FrameSource = { kind: "captured", frame: () => new Promise((resolve) => setTimeout(() => resolve(page(1)), 4_000)) };
  const { call, line } = await start(t, { sight: tab, drawNote: async (words) => (told.push(words), "bm90ZQ==") });
  await seconds(30);
  assert.ok(pictures(line(0).sent).length >= 6);
  assert.deepEqual([told, call.getState().sight], [[], "captured"]);
});

test("a page that is slow to draw is asked less often", async (t) => {
  let asked = 0;
  const drawn: FrameSource = { kind: "drawn", frame: () => new Promise((resolve) => ((asked += 1), setTimeout(() => resolve(page(1)), 500))) };
  await start(t, { sight: drawn });
  await seconds(10);
  assert.ok(asked >= 4 && asked <= 5, String(asked));
});

test("a call that cannot see is told so once, with the reason, and once when it sees again", async (t) => {
  const told: string[] = [];
  const tab = source("captured", page(1));
  const { call } = await start(t, { sight: tab, drawNote: async (words) => (told.push(words), "bm90ZQ==") });
  await seconds(2);
  assert.deepEqual(told, []);
  tab.now = new Error("Chrome does not let this page be captured.");
  await seconds(1);
  assert.deepEqual(told, []);
  await seconds(9);
  assert.equal(told.length, 1);
  assert.match(told[0]!, /cannot see their screen now: Chrome does not let this page be captured\./);
  assert.match(told[0]!, /^Context only/);
  const { sight, sightProblem } = call.getState();
  assert.deepEqual([sight, sightProblem], [undefined, "Chrome does not let this page be captured."]);
  tab.now = page(2);
  await seconds(5);
  assert.equal(told.length, 2);
  assert.match(told[1]!, /see their screen again/);
});

test("a new conversation after a drop is told again that it sees nothing", async (t) => {
  const told: string[] = [];
  const { call, line, lines } = await start(t, { sight: source("captured", new Error("Nothing to see.")), drawNote: async (words) => (told.push(words), "bm90ZQ==") }, "interactions", new Date(NOW + 5_000).toISOString());
  await seconds(8);
  assert.equal(told.length, 1);
  await line(0).drop(1006);
  await flush();
  await line(lines() - 1).open();
  assert.equal(call.getState().phase, "live");
  await seconds(5);
  assert.equal(told.length, 2);
});

test("a dropped line that may have lost the word about sight does not bring back an old one", async (t) => {
  const told: string[] = [];
  const tab = source("captured", new Error("Nothing to see."));
  const { line } = await start(t, { sight: tab, drawNote: async (words) => (told.push(words), "bm90ZQ==") });
  await seconds(8);
  assert.equal(told.length, 1);
  await line(0).drop(1006);
  tab.now = page(1);
  await line(1).open();
  await seconds(3);
  assert.equal(told.length, 2);
  assert.match(told[1]!, /see their screen again/);
});

test("a call that is not about a screen sends no picture and says nothing of it", async (t) => {
  const told: string[] = [];
  const { line } = await start(t, { drawNote: async (words) => (told.push(words), "bm90ZQ==") });
  await seconds(8);
  assert.deepEqual([told, pictures(line(0).sent)], [[], []]);
});

test("an eye may not take the screen's stream on a call with sight", async (t) => {
  await assert.rejects(start(t, { sight: source("captured", page(1)), eyes: { screen: source("captured", page(2)) } }), /no eye may be called/);
});

test("a picture that is too large for Google or for the line is made smaller, and one that fits is left alone", async (t) => {
  assert.deepEqual(jpegSize(jpeg(1_920, 1_080)), { width: 1_920, height: 1_080 });
  const fits = jpeg(1_280, 800);
  assert.equal(await fitPicture(fits, 61_500), fits);
  await assert.rejects(fitPicture(jpeg(2_560, 1_440)), /too large for this call/);

  const drawn: number[][] = [];
  class Canvas {
    constructor(readonly width: number, readonly height: number) {}
    getContext = () => ({ drawImage: () => {} });
    convertToBlob = async ({ quality }: { quality: number }) => (drawn.push([this.width, this.height, quality]), new Blob([new Uint8Array(Math.round(this.width * this.height * quality * 0.1))]));
  }
  Object.assign(globalThis, { OffscreenCanvas: Canvas, createImageBitmap: async () => ({ width: 2_560, height: 1_440, close() {} }) });
  t.after(() => {
    delete (globalThis as Message).OffscreenCanvas;
    delete (globalThis as Message).createImageBitmap;
  });
  await fitPicture(jpeg(2_560, 1_440));
  assert.deepEqual(drawn, [[1_280, 720, 0.8]]);
  drawn.length = 0;
  assert.ok((await fitPicture(jpeg(2_560, 1_440), 40_000)).length <= 40_000);
  assert.deepEqual([...new Set(drawn.map(([width]) => width))], [1_280, 960]);
  // The next picture of the same screen does not go through all of it again.
  const fit = { step: 0 };
  await fitPicture(jpeg(2_560, 1_440), 40_000, fit);
  drawn.length = 0;
  await fitPicture(jpeg(2_560, 1_440), 40_000, fit);
  assert.equal(drawn.length, 2);
});
