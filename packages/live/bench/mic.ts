/**
 * The parts bench/talk.ts replaces: the page's own microphone (Chrome's capture device plays a recording), createWebAudio, and WebRTC next to the WebSocket.
 * node mic.mjs <out> <package dir> <ws|rtc> <short|correct|typed> <wav>. The recording needs a few seconds of silence before the words: it starts with the microphone.
 */
import { execFileSync } from "node:child_process";
import { appendFileSync } from "node:fs";
import { createRequire } from "node:module";
import { HANDS_TOOLS } from "../src/call.js";
import { createStepDecider, type StepQuestion } from "../src/decide.js";
import { mintLiveCall } from "../src/mint.js";
import { NOTE_INSTRUCTIONS } from "../src/note-card.js";

const [, , out = "", pkg = "", line = "ws", name = "short", wav = ""] = process.argv;
const { chromium } = createRequire("/Users/omer/marshal/marshal/package.json")("playwright-core");
const key = process.env.LITELLM_API_KEY || execFileSync("gcloud", ["secrets", "versions", "access", "latest", "--secret", "zs-litellm-key", "--project", "zyg-ecom-zygstinct"], { encoding: "utf8" }).trim();
const decide = createStepDecider({ url: "https://litellm.nolos.io/v1/decisions", key });
const instructions = "You control the person's screen for them while you talk. Use do for what they ask, one call per request. Your hands also act on their words as they speak, so don't announce or repeat what is done. Speak only when they ask something or a step fails, in a few words.";
const row: Record<string, unknown> = { line, name };
const browser = await chromium.launch({
  executablePath: "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
  headless: true,
  args: ["--mute-audio", "--use-fake-device-for-media-stream", "--use-fake-ui-for-media-stream", `--use-file-for-fake-audio-capture=${wav}%noloop`, "--autoplay-policy=no-user-gesture-required"],
});
try {
  const page = await browser.newPage({ viewport: { width: 1100, height: 700 } });
  await page.exposeFunction("benchDecide", (question: StepQuestion) => decide(question));
  await page.exposeFunction("benchTicket", () => mintLiveCall({ base: "https://litellm.nolos.io", key }, { model: "gemini-live-duplex-1", instructions: `${instructions}\n${NOTE_INSTRUCTIONS}`, tools: HANDS_TOOLS }));
  // A sound worklet needs a real origin.
  await page.route("https://bench.test/**", (route: { fulfill(options: unknown): Promise<void> }) => route.fulfill({ path: `${pkg}/bench/shop.html`, contentType: "text/html" }));
  await page.goto("https://bench.test/shop");
  await page.evaluate((view: string) => (window as unknown as { __go(view: string): void }).__go(view), name === "correct" ? "Orders" : "Home");
  await page.addScriptTag({ path: `${out}/mic-page.js` });
  Object.assign(row, await page.evaluate((options: unknown) => (window as unknown as { benchMic(options: unknown): Promise<unknown> }).benchMic(options), { rtc: line === "rtc", lastMs: 19_000, ...(name === "typed" ? { typed: "Open the orders page and show the unpaid ones" } : {}) }));
} catch (error) {
  row.error = String(error).slice(0, 500);
}
await browser.close();
appendFileSync(`${out}/mic.jsonl`, JSON.stringify(row) + "\n");
console.log(JSON.stringify(row));
