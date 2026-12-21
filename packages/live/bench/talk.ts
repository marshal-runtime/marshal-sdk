/**
 * From words to a changed page: a real call in a real Chrome (headless, its own profile) on bench/shop.html, with and without the reflex. The page reports its
 * own changes; times are from the last spoken word, so a negative one happened while the person was still talking.
 * node talk.mjs <out> <reps> <package dir>
 */
import { execFileSync } from "node:child_process";
import { appendFileSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { createStepDecider, type StepQuestion } from "../src/decide.js";
import { mintLiveCall } from "../src/mint.js";

const [, , out = "", reps = "2", pkg = ""] = process.argv;
const { chromium } = createRequire("/Users/omer/marshal/marshal/package.json")("playwright-core");
const key = process.env.LITELLM_API_KEY || execFileSync("gcloud", ["secrets", "versions", "access", "latest", "--secret", "zs-litellm-key", "--project", "zyg-ecom-zygstinct"], { encoding: "utf8" }).trim();
const gateway = { base: "https://litellm.nolos.io", key };
const decide = createStepDecider({ url: "https://litellm.nolos.io/v1/decisions", key });
const SCENES: Record<string, { view: string; want: string[] }> = {
  short: { view: "Home", want: ["view:Orders"] },
  form: { view: "New order", want: ["size:Large", "placed:Large"] },
  long: { view: "Home", want: ["view:Orders", "filter:Unpaid", "export"] },
};
const instructions = "You control the person's screen for them while you talk. Use do for what they ask, one call per request. Speak only when they ask something or a step fails, in a few words.";
const tools = [{ name: "do", description: "Carries out what the person asked on their screen, start to finish, and returns what the screen shows after.", parameters: { type: "object", properties: { goal: { type: "string", description: "What they asked for, in plain words" } }, required: ["goal"] } }];
const speechOf = (name: string) => {
  const file = readFileSync(`${out}/speech/${name}.wav`);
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
          await page.goto(`file://${pkg}/bench/shop.html`);
          await page.evaluate((view: string) => (window as unknown as { __go(view: string): void }).__go(view), scene.view);
          await page.addScriptTag({ path: `${out}/page.js` });
          const ticket = await mintLiveCall(gateway, { model, instructions, tools });
          const result = (await page.evaluate(([t, s, o]: [unknown, string, unknown]) => (window as unknown as { benchCall(...args: unknown[]): Promise<unknown> }).benchCall(t, s, o), [ticket, speechOf(name), { reflex, tailMs: name === "long" ? 12_000 : 9_000 }])) as { page: { what: string; ms: number }[] };
          Object.assign(row, result);
          row.steps = scene.want.map((what) => result.page.find((entry) => entry.what === what)?.ms ?? null);
          row.extra = result.page.filter((entry) => !scene.want.includes(entry.what)).map((entry) => entry.what);
          row.repeats = result.page.length - new Set(result.page.map((entry) => entry.what)).size;
        } catch (error) {
          row.error = String(error).slice(0, 400);
        }
        await page.close();
        appendFileSync(`${out}/talk.jsonl`, JSON.stringify(row) + "\n");
      }
await browser.close();
console.log("finished");
