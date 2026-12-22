/**
 * Being shown something, straight from the person's words: do they ask for it, and which thing on which window is it? Real decisions on written-out screens.
 * node show.mjs <out file> <reps> <tuned|heldout>. The wording was worked out on "tuned"; "heldout" was written before the first run and is only ever measured.
 */
import { execFileSync } from "node:child_process";
import { appendFileSync } from "node:fs";
import { createStepDecider } from "../src/decide.js";
import type { Look, ScreenWindow, Thing } from "../src/driver.js";

const [, , out = "", reps = "2", set = "tuned"] = process.argv;
const key = process.env.LITELLM_API_KEY || execFileSync("gcloud", ["secrets", "versions", "access", "latest", "--secret", "zs-litellm-key", "--project", "zyg-ecom-zygstinct"], { encoding: "utf8" }).trim();
const decide = createStepDecider({ url: "https://litellm.nolos.io/v1/decisions", key });
const NOTHING: Look = { url: "", title: "", text: "", controls: [] };

/** Words, and whether they ask to be shown something. half: still talking, and not said to its end. */
const ASKED: Record<string, readonly (readonly [string, "show" | "not" | "half"])[]> = {
  tuned: [
    ["Can you highlight the export button for me", "show"],
    ["Show me where order 4060 is", "show"],
    ["Where do I change the date range?", "show"],
    ["Mark the row with the highest spend", "show"],
    ["Highlight order 4003", "show"],
    ["Where is the purple elephant, show me", "show"],
    ["Highlight the", "half"],
    ["Can you show me", "half"],
    ["Open that order for me", "not"],
    ["Show me only the unpaid ones", "not"],
    ["What does the export button do?", "not"],
    ["Where did we land on the budget?", "not"],
    ["Where is that data stored?", "not"],
    ["I highlighted that for him yesterday and he still missed it", "not"],
    ["How many runs failed today?", "not"],
    ["Mm-hm, okay", "not"],
  ],
  heldout: [
    ["Point at the thing I need to press to send this", "show"],
    ["Which one of these is the Berlin account? Circle it", "show"],
    ["I can't find the settings, where are they", "show"],
    ["Put a box around the total please", "show"],
    ["Highlight Dana's message", "show"],
    ["Could you point out the", "half"],
    ["Where is the", "half"],
    ["Send it to Dana", "not"],
    ["Where is Guy today?", "not"],
    ["Scroll down a bit", "not"],
    ["Explain this chart to me", "not"],
    ["Let's go over the open pull requests", "not"],
    ["That button was really hard to find", "not"],
  ],
};
const things = (...rows: (readonly [string, string])[]): Thing[] => rows.map(([role, label], index) => ({ ref: `t${index + 1}`, role, label }));
const controls = (...rows: (readonly [string, string])[]) => rows.map(([role, label], index) => ({ ref: `e${index + 1}`, role, label }));
const WINDOWS: ScreenWindow[] = [
  { window: "w1", app: "Google Chrome", title: "Ads Manager - Campaigns", front: true },
  { window: "w2", app: "Slack", title: "zyg-eng (Channel)" },
  { window: "w3", app: "Terminal", title: "marshal - zsh" },
  { window: "w4", app: "Marshal", title: "Marshal" },
];
const ADS: Look = {
  url: "https://ads.example/campaigns", title: "Ads Manager - Campaigns", text: "", windows: WINDOWS,
  controls: controls(["button", "Create"], ["button", "Export"], ["button", "Columns"], ["field", "Search campaigns"], ["list", "Date range: Last 7 days"], ["button", "Publish changes"], ["button", "Discard"], ["link", "Billing"], ["link", "Account settings"], ["switch", "Winter sale"], ["switch", "Brand search"], ["switch", "Retargeting"]),
  things: things(["heading", "Campaigns"], ["row", "Winter sale Active $120 a day Spent $812 ROAS 2.1"], ["cell", "$812"], ["row", "Brand search Active $40 a day Spent $266 ROAS 5.4"], ["cell", "$266"], ["row", "Retargeting Paused $60 a day Spent $0"], ["text", "Total spent $1,078"], ["image", "Spend over time chart"], ["text", "2 changes not published"]),
};
/** Words on that screen, and the names of what may be outlined; or the window, or that nothing here is it. */
const WHICH: Record<string, readonly (readonly [string, readonly string[]])[]> = {
  tuned: [
    ["Highlight the export button", ["Export"]],
    ["Show me where I change the date range", ["Date range: Last 7 days"]],
    ["Mark the campaign with the highest spend", ["Winter sale Active $120 a day Spent $812 ROAS 2.1", "Winter sale"]],
    ["Show me the last message in Slack", ["w2"]],
    ["Highlight the search box in Chrome", ["Search campaigns"]],
    ["Show me the new chat button in Marshal", ["w4"]],
    ["Point at the search field in Slack", ["w2"]],
    ["Where is the refund button?", ["nothing", "find refund"]],
    ["Show me where order 4060 is", ["find 4060"]],
    ["Can you find the campaign called Purim for me and mark it", ["find Purim"]],
    ["Highlight both active campaigns", ["nothing"]],
  ],
  heldout: [
    ["Point at the total we spent", ["Total spent $1,078"]],
    ["Circle the chart", ["Spend over time chart"]],
    ["Where do I go to see the invoices and payments?", ["Billing"]],
    ["What do I press to make these changes live? Point at it", ["Publish changes"]],
    ["Which campaign is paused? Highlight it", ["Retargeting Paused $60 a day Spent $0", "Retargeting"]],
    ["In the terminal, show me the error", ["w3"]],
    ["Highlight the export button in Marshal", ["w4"]],
    ["Show me where to add a teammate", ["nothing", "Account settings", "find teammate"]],
    ["Where on this page is the Hanukkah campaign, highlight it", ["find Hanukkah"]],
    ["Point at invoice 88213 please", ["find 88213"]],
    ["Highlight Dana's comment", ["find Dana's", "find Dana", "nothing"]],
  ],
};
let right = 0;
let all = 0;
const took: number[] = [];
const note = (row: Record<string, unknown>, good: boolean, ms: number): void => {
  all += 1;
  right += good ? 1 : 0;
  took.push(ms);
  if (out) appendFileSync(out, `${JSON.stringify({ set, good, ms, ...row })}\n`);
  if (!good) console.log("wrong", JSON.stringify(row));
};
for (let rep = 0; rep < Number(reps); rep += 1) {
  for (const [words, want] of ASKED[set] ?? []) {
    const finished = want !== "half";
    const answer = await decide({ from: "shown", words, finished, done: [], values: [], look: NOTHING });
    const got = answer.next !== "act" ? "not" : !finished && (answer.whole ?? 0) < 0.5 ? "half" : "show";
    note({ words, want, got, asks: answer.asks, whole: answer.whole }, want === "half" ? got !== "show" : got === want, answer.ms);
  }
  for (const [words, want] of WHICH[set] ?? []) {
    const answer = await decide({ from: "which", words, finished: true, done: [], values: [], look: ADS });
    const { show } = answer;
    const name = !show || answer.confidence < ("ref" in show ? 0.6 : 0.5) ? "nothing" : "window" in show ? show.window : "find" in show ? `find ${show.find}` : ([...ADS.controls, ...(ADS.things ?? [])].find(({ ref }) => ref === show.ref)?.label ?? "?");
    note({ words, want, got: name, confidence: answer.confidence }, want.includes(name), answer.ms);
  }
}
took.sort((a, b) => a - b);
console.log(`${set}: ${right}/${all} right, median ${took[Math.floor(took.length / 2)]} ms, slowest ${took.at(-1)} ms`);
