/**
 * How soon the voice is quiet once the person takes the talk, over either line, in real calls: the agent tells a long story and the recording talks over it. Chrome's capture
 * device plays the person; what goes to the speakers is measured in the page. With <news>, also when held news was told.
 * node stops.mjs <out> <wav> <ws|rtc> <reps> [news] [seconds]. The recording starts with the microphone and holds its own silences. CHROME and PLAYWRIGHT name the browser and
 * a package.json next to playwright-core. The gateway key comes in LITELLM_API_KEY.
 */
import { appendFileSync } from "node:fs";
import { createRequire } from "node:module";
import { mintLiveCall } from "../src/mint.js";
import { NOTE_INSTRUCTIONS } from "../src/note-card.js";

const [, , out = "", wav = "", line = "ws", reps = "1", news = "", seconds = "38"] = process.argv;
const { chromium } = createRequire(process.env.PLAYWRIGHT ?? "/Users/omer/marshal/marshal/package.json")("playwright-core");
const key = process.env.LITELLM_API_KEY ?? "";
const instructions = "When the call begins, speak first: tell the person a story about a lighthouse keeper, in full detail, for at least two minutes, without pausing for an answer. If they take the talk, stop, listen and answer them in a few words. Any word of theirs, a short yeah too, takes the talk: stop at once and wait until they have finished. " + NOTE_INSTRUCTIONS;
for (let rep = 1; rep <= Number(reps); rep += 1) {
  const row: Record<string, unknown> = { line, rep };
  const browser = await chromium.launch({
    executablePath: process.env.CHROME ?? "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
    headless: true,
    args: ["--mute-audio", "--no-sandbox", "--use-fake-device-for-media-stream", "--use-fake-ui-for-media-stream", `--use-file-for-fake-audio-capture=${wav}%noloop`, "--autoplay-policy=no-user-gesture-required"],
  });
  try {
    const page = await browser.newPage();
    await page.exposeFunction("benchTicket", () => mintLiveCall({ base: "https://litellm.nolos.io", key }, { model: "gemini-live-duplex-1", instructions, tools: [] }));
    // A sound worklet needs a real origin.
    await page.route("https://bench.test/**", (route: { fulfill(options: unknown): Promise<void> }) => route.fulfill({ body: "<!doctype html><title>bench</title>", contentType: "text/html" }));
    await page.goto("https://bench.test/");
    await page.addScriptTag({ path: `${out}/stops-page.js` });
    Object.assign(row, await page.evaluate((options: unknown) => (window as unknown as { benchStops(options: unknown): Promise<unknown> }).benchStops(options), { rtc: line === "rtc", news, lastMs: Number(seconds) * 1_000 }));
  } catch (error) {
    row.error = String(error).slice(0, 500);
  }
  await browser.close();
  appendFileSync(`${out}/stops.jsonl`, JSON.stringify(row) + "\n");
}
console.log("finished");
