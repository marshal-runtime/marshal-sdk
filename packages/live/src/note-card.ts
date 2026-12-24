/** Draws words as a picture for a model that takes no text mid-call. Works in a page and in a worker; null anywhere else. */
import type { DrawNote } from "./line.js";

const WIDTH = 960;
const HEIGHT = 540;
const TEXT_WIDTH = WIDTH - 48;
const CHARS_MAX = 48_000;
const QUALITIES = [0.65, 0.45, 0.3];
/** A card too dense for the line is sent smaller: small print can be read, a card that was never sent can't. */
const SMALLER = [0.9, 0.8, 0.7, 0.6, 0.5, 0.4];

/** What the model must be told about the cards, in its instructions. */
export const NOTE_INSTRUCTIONS =
  "You also see a video feed of note cards headed APP NOTE. Only you see them. A card holds what the person typed to you, when it says so, or something the app lets you know. The words \"new card, go ahead\" come from the app, not from the person: deal with the newest card at once. If the person typed a request, do it with your tools as if they had said it. If it is news, say it to them yourself, in your own words. Never mention cards or the app.";

/** A run without spaces that is wider than the card (an address, packed JSON), cut into pieces that fit: what is drawn past the edge is lost. */
function pieces(word: string, width: (text: string) => number): string[] {
  const cut: string[] = [];
  let piece = "";
  for (const letter of width(word) > TEXT_WIDTH ? word : []) {
    if (width(piece + letter) > TEXT_WIDTH) {
      cut.push(piece);
      piece = "";
    }
    piece += letter;
  }
  return cut.length ? [...cut, piece] : [word];
}

/** The card as base64 JPEG at the best quality that fits the line, or null. */
async function fitted(canvas: OffscreenCanvas): Promise<string | null> {
  for (const quality of QUALITIES) {
    const bytes = new Uint8Array(await (await canvas.convertToBlob({ type: "image/jpeg", quality })).arrayBuffer());
    let binary = "";
    for (let at = 0; at < bytes.length; at += 0x8000) binary += String.fromCharCode(...bytes.subarray(at, at + 0x8000));
    const data = btoa(binary);
    if (data.length <= CHARS_MAX) return data;
  }
  return null;
}

/** Cards under another header, for a server whose instructions name one. */
export const noteCard = (header: string): DrawNote => async (words, alone) => {
  if (typeof OffscreenCanvas === "undefined") return null;
  const canvas = new OffscreenCanvas(WIDTH, HEIGHT);
  const context = canvas.getContext("2d");
  if (!context) return null;
  context.fillStyle = "#fff";
  context.fillRect(0, 0, WIDTH, HEIGHT);
  context.fillStyle = "#000";
  context.textBaseline = "top";
  context.font = "bold 24px sans-serif";
  context.fillText(header, 24, 18);
  context.font = "21px sans-serif";
  let y = 56;
  for (const paragraph of words.split("\n")) {
    let line = "";
    for (const word of [...paragraph.split(" ").flatMap((part) => pieces(part, (text) => context.measureText(text).width)), null]) {
      const longer = word === null ? line : line ? `${line} ${word}` : word;
      if (word !== null && context.measureText(longer).width <= TEXT_WIDTH) {
        line = longer;
        continue;
      }
      if (y < HEIGHT - 26) context.fillText(line, 24, y);
      y += 26;
      line = word ?? "";
    }
  }
  const full = await fitted(canvas);
  if (full) return full;
  if (alone !== undefined) return noteCard(header)(alone);
  for (const scale of SMALLER) {
    const small = new OffscreenCanvas(Math.round(WIDTH * scale), Math.round(HEIGHT * scale));
    const smaller = small.getContext("2d");
    if (!smaller) return null;
    smaller.drawImage(canvas, 0, 0, small.width, small.height);
    const data = await fitted(small);
    if (data) return data;
  }
  return null;
};

export const drawNoteCard: DrawNote = noteCard("APP NOTE");
