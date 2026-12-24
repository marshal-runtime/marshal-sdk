import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { drawNoteCard, noteCard } from "../src/note-card.js";

const CHARS_MAX = 48_000;

/** A canvas whose picture weighs what its area, its quality and the words on it make it weigh: about 1,400 characters at full size and the lowest quality come to 92,000. */
function canvases(t: TestContext) {
  const made: { width: number; words: string[] }[] = [];
  class Canvas {
    words: string[] = [];
    constructor(
      readonly width: number,
      readonly height: number,
    ) {
      made.push(this);
    }
    getContext() {
      return {
        fillRect() {},
        fillText: (words: string) => void this.words.push(words),
        measureText: (words: string) => ({ width: words.length * 10 }),
        drawImage: (from: Canvas) => void this.words.push(...from.words),
      };
    }
    async convertToBlob({ quality }: { quality: number }) {
      const letters = this.words.join("").length;
      const size = Math.round((letters * 49 * quality * this.width * this.height) / (0.3 * 960 * 540));
      return { arrayBuffer: async () => new ArrayBuffer(size) };
    }
  }
  const before = Object.getOwnPropertyDescriptor(globalThis, "OffscreenCanvas");
  Object.defineProperty(globalThis, "OffscreenCanvas", { configurable: true, value: Canvas });
  t.after(() => (before ? Object.defineProperty(globalThis, "OffscreenCanvas", before) : Reflect.deleteProperty(globalThis, "OffscreenCanvas")));
  return made;
}

const DENSE = "ref_12 | button | Connect Shopify ".repeat(42).slice(0, 1_400);

test("a card too dense for the line is drawn smaller, not dropped", async (t) => {
  const made = canvases(t);
  const card = await drawNoteCard(DENSE);
  assert.ok(card && card.length <= CHARS_MAX, `a picture within the limit, got ${card?.length ?? "none"}`);
  assert.ok(made.at(-1)!.width < 960);
});

test("a card that fits is drawn once at full size, with the note underneath", async (t) => {
  const made = canvases(t);
  assert.ok(await drawNoteCard("New\n\nAPP NOTE\nBefore", "New"));
  assert.deepEqual(made.map(({ width, words }) => ({ width, words })), [{ width: 960, words: ["APP NOTE", "New", "", "APP NOTE", "Before"] }]);
});

test("where two notes don't fit at full size, the new one goes alone at full size", async (t) => {
  const made = canvases(t);
  assert.ok(await drawNoteCard(`New\n\nAPP NOTE\n${DENSE}`, "New"));
  assert.deepEqual(made.at(-1)!.words, ["APP NOTE", "New"]);
  assert.equal(made.at(-1)!.width, 960);
});

test("a card can carry the header a server's instructions name", async (t) => {
  const made = canvases(t);
  assert.ok(await noteCard("APP NOTE (from the app, not the owner)")("New"));
  assert.deepEqual(made[0]!.words, ["APP NOTE (from the app, not the owner)", "New"]);
});
