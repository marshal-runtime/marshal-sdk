/**
 * From words to a changed page: a whole LiveCall in a real Chrome (headless, its own profile) on bench/shop.html, with and without acting on the words as they
 * are said. The page reports its own changes; times are from the last spoken word, so a negative one happened while the person was still talking.
 * node talk.mjs <out> <reps> <package dir>
 */
import { execFileSync } from "node:child_process";
import { appendFileSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { HANDS_TOOLS } from "../src/call.js";
import { createStepDecider, type StepQuestion } from "../src/decide.js";
import { mintLiveCall } from "../src/mint.js";
import { NOTE_INSTRUCTIONS } from "../src/note-card.js";

const [, , out = "", reps = "2", pkg = ""] = process.argv;
const { chromium } = createRequire("/Users/omer/marshal/marshal/package.json")("playwright-core");
const key = process.env.LITELLM_API_KEY || execFileSync("gcloud", ["secrets", "versions", "access", "latest", "--secret", "zs-litellm-key", "--project", "zyg-ecom-zygstinct"], { encoding: "utf8" }).trim();
const gateway = { base: "https://litellm.nolos.io", key };
const decide = createStepDecider({ url: "https://litellm.nolos.io/v1/decisions", key });
interface Scene {
  readonly say: string;
  readonly view: string;
  /** What the page must report, in order. Anything else it reports is an action nobody asked for. */
  readonly want: readonly string[];
  /** Fine on the way: what was asked first and then taken back. */
  readonly fine?: readonly string[];
  readonly typed?: boolean;
}
const SCENES: Record<string, Scene> = {
  short: { say: "Open the orders page.", view: "Home", want: ["view:Orders"] },
  form: { say: "Set the size to large and place the order.", view: "New order", want: ["size:Large", "placed:Large"] },
  long: { say: "Open the orders page, then show me only the unpaid ones, and after that export them to a spreadsheet for my accountant.", view: "Home", want: ["view:Orders", "filter:Unpaid", "export"] },
  search: { say: "Search for Dana Levi.", view: "Orders", want: ["search:Dana Levi"] },
  correct: { say: "Show me the paid orders. [[slnc 900]] No wait, the unpaid ones.", view: "Orders", want: ["filter:Unpaid"], fine: ["filter:Paid"] },
  chat: { say: "I spoke with Dana yesterday, and she said the export was really slow last week, but honestly the orders page looks much better now.", view: "Home", want: [] },
  typed: { say: "Open the orders page and show the unpaid ones", view: "Home", want: ["view:Orders", "filter:Unpaid"], typed: true },
};
const instructions = "You control the person's screen for them while you talk. Use do for what they ask, one call per request. Your hands also act on their words as they speak, so don't announce or repeat what is done. Speak only when they ask something or a step fails, in a few words.";
mkdirSync(`${out}/speech`, { recursive: true });
const speechOf = (name: string) => {
  const base = `${out}/speech/${name}`;
  if (!existsSync(base + ".wav")) {
    execFileSync("say", ["-v", "Samantha", "-o", base + ".aiff", SCENES[name]?.say ?? ""]);
    execFileSync("afconvert", ["-f", "WAVE", "-d", "LEI16@16000", "-c", "1", base + ".aiff", base + ".wav"]);
  }
  const file = readFileSync(base + ".wav");
  const at = file.indexOf("data") + 8;
  return file.subarray(at, file.length - ((file.length - at) % 2)).toString("base64");
};
const browser = await chromium.launch({ executablePath: "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome", headless: true });
for (let rep = 1; rep <= Number(reps); rep += 1)
  for (const [name, scene] of Object.entries(SCENES))
    for (const model of ["gemini-live-duplex-1", "gemini-4-live"])
      for (const reflex of [false, true]) {
        const row: Record<string, unknown> = { name, model, reflex, rep };
        const page = await browser.newPage({ viewport: { width: 1100, height: 700 } });
        try {
          await page.exposeFunction("benchDecide", (question: StepQuestion) => decide(question));
          await page.exposeFunction("benchTicket", () => mintLiveCall(gateway, { model, instructions: `${instructions}\n${NOTE_INSTRUCTIONS}`, tools: HANDS_TOOLS }));
          await page.goto(`file://${pkg}/bench/shop.html`);
          await page.evaluate((view: string) => (window as unknown as { __go(view: string): void }).__go(view), scene.view);
          await page.addScriptTag({ path: `${out}/page.js` });
          const result = (await page.evaluate(([s, o]: [string, unknown]) => (window as unknown as { benchCall(...args: unknown[]): Promise<unknown> }).benchCall(s, o), [speechOf(name), { reflex, tailMs: 10_000, ...(scene.typed ? { typed: scene.say } : {}) }])) as { page: { what: string; ms: number }[] };
          Object.assign(row, result);
          row.steps = scene.want.map((what) => result.page.find((entry) => entry.what === what)?.ms ?? null);
          row.extra = result.page.filter((entry) => !scene.want.includes(entry.what) && !scene.fine?.includes(entry.what)).map((entry) => entry.what);
          row.repeats = result.page.length - new Set(result.page.map((entry) => entry.what)).size;
          row.ended = result.page.at(-1)?.what ?? null;
        } catch (error) {
          row.error = String(error).slice(0, 400);
        }
        await page.close();
        appendFileSync(`${out}/talk.jsonl`, JSON.stringify(row) + "\n");
      }
await browser.close();
console.log("finished");
