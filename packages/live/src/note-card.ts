/** Draws words as a picture for a model that takes no text mid-call. Works in a page and in a worker; null anywhere else. */
import type { DrawNote } from "./line.js";

const WIDTH = 960;
const HEIGHT = 540;
const CHARS_MAX = 48_000;

/** What the model must be told about the cards, in its instructions. */
export const NOTE_INSTRUCTIONS =
  "You also see a video feed of note cards headed APP NOTE. Only you see them. A card holds what the person typed to you, when it says so, or something the app lets you know. The words \"new card, go ahead\" come from the app, not from the person: deal with the newest card at once. If the person typed a request, do it with your tools as if they had said it. If it is news, say it to them yourself, in your own words. Never mention cards or the app.";

export const drawNoteCard: DrawNote = async (words) => {
  if (typeof OffscreenCanvas === "undefined") return null;
  const canvas = new OffscreenCanvas(WIDTH, HEIGHT);
  const context = canvas.getContext("2d");
  if (!context) return null;
  context.fillStyle = "#fff";
  context.fillRect(0, 0, WIDTH, HEIGHT);
  context.fillStyle = "#000";
  context.textBaseline = "top";
  context.font = "bold 24px sans-serif";
  context.fillText("APP NOTE", 24, 18);
  context.font = "21px sans-serif";
  let y = 56;
  for (const paragraph of words.split("\n")) {
    let line = "";
    for (const word of [...paragraph.split(" "), null]) {
      const longer = word === null ? line : line ? `${line} ${word}` : word;
      if (word !== null && context.measureText(longer).width <= WIDTH - 48) {
        line = longer;
        continue;
      }
      if (y < HEIGHT - 26) context.fillText(line, 24, y);
      y += 26;
      line = word ?? "";
    }
  }
  for (const quality of [0.65, 0.45, 0.3]) {
    const bytes = new Uint8Array(await (await canvas.convertToBlob({ type: "image/jpeg", quality })).arrayBuffer());
    let binary = "";
    for (let at = 0; at < bytes.length; at += 0x8000) binary += String.fromCharCode(...bytes.subarray(at, at + 0x8000));
    const data = btoa(binary);
    if (data.length <= CHARS_MAX) return data;
  }
  return null;
};
