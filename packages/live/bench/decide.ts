/**
 * Does the hands' decision act on the right words, and keep still when it should? Real decisions on written-out screens: half sentences, talk that asks for
 * nothing, words that only mention a control, dictation, and what is said while the hands work.
 * node decide.mjs <out dir> <reps>
 */
import { execFileSync } from "node:child_process";
import { appendFileSync } from "node:fs";
import { createStepDecider, type StepQuestion } from "../src/decide.js";
import type { Control, Look } from "../src/driver.js";

const [, , out = "", reps = "2", label = "run"] = process.argv;
const key = process.env.LITELLM_API_KEY || execFileSync("gcloud", ["secrets", "versions", "access", "latest", "--secret", "zs-litellm-key", "--project", "zyg-ecom-zygstinct"], { encoding: "utf8" }).trim();
const decideWith = (seen: string[]) =>
  createStepDecider({ url: "https://litellm.nolos.io/v1/decisions", key }, async (url, init) => {
    const response = await fetch(url, init);
    const body = await response.clone().json().catch(() => ({}));
    const sent = JSON.parse(String(init?.body)) as { questions?: { choices?: { value: string; description?: string }[] }[] };
    const names = new Map((sent.questions?.[0]?.choices ?? []).map((choice) => [choice.value, choice.description]));
    for (const entry of [...(body.answers?.[0]?.probabilities ?? [])].sort((a: { probability: number }, b: { probability: number }) => b.probability - a.probability).slice(0, 3)) seen.push(`${entry.probability.toFixed(2)} ${entry.value.startsWith("a") ? names.get(entry.value) : entry.value}`);
    const asks = body.answers?.find((entry: { name: string }) => entry.name === "asks")?.probability;
    if (asks !== undefined) seen.unshift(`asks ${asks.toFixed(2)}`);
    return response;
  });
const controls = (...rows: (readonly [string, string, Partial<Control>?])[]): Control[] => rows.map(([role, name, more], index) => ({ ref: `e${index + 1}`, role, label: name, ...more }));
const SHOP: Look = { url: "https://shop.example/orders", title: "Orders", text: "Orders 3 unpaid. #1042 Dana Levi $80 unpaid. #1041 Tom Ray $35 paid.", controls: controls(["link", "Home"], ["link", "Orders", { state: "current" }], ["link", "New order"], ["button", "All"], ["button", "Unpaid"], ["button", "Paid"], ["button", "Export"], ["field", "Search orders", { takesText: true }], ["list", "Sort by", { value: "Newest", options: ["Newest", "Oldest", "Amount"] }], ["button", "Refund #1042"], ["button", "Delete #1041"]) };
const MARSHAL: Look = { url: "app://marshal", title: "Marshal", text: "Airflow monitor working. Fix the export button: waiting for you. Tests are failing in invoice.test.ts.", controls: controls(["button", "New chat"], ["button", "Search"], ["button", "Automations"], ["button", "Settings"], ["button", "Airflow monitor"], ["button", "Fix the export button"], ["button", "Night build"], ["button", "Archive Night build"], ["field", "Message Marshal", { takesText: true }], ["button", "Send"], ["button", "Opus 5.6"], ["button", "Changes"], ["button", "Terminal"]) };
const SETUP: Look = { url: "https://marley.example/welcome", title: "Set up your store", text: "What do you sell? Step 2 of 5", controls: controls(["radio", "Clothing"], ["radio", "Food and drink"], ["radio", "Home and garden"], ["field", "Store name", { takesText: true }], ["field", "Work email", { takesText: true }], ["button", "Back"], ["button", "Continue"], ["button", "Skip for now"]) };
type Want = { act: string } | { write: string; in: string } | "still" | "stop" | "steer";
type Case = readonly [Look, string, Want, Partial<StepQuestion>?];
const FINISHED = { finished: true } as const;
const during = (goal: string, finished = true): Partial<StepQuestion> => ({ from: "during", goal, finished });
const CASES: readonly Case[] = [
  [SHOP, "Show me only the unpaid", { act: "Unpaid" }],
  [SHOP, "Okay so go to home and", { act: "Home" }],
  [SHOP, "Can you sort these by amount", { act: "Sort by" }],
  [SHOP, "Can you", "still"],
  [SHOP, "I want to see the", "still"],
  [SHOP, "Let's filter by", "still"],
  [SHOP, "How many orders are unpaid right now?", "still", FINISHED],
  [SHOP, "Dana usually pays late, it's kind of annoying", "still", FINISHED],
  [SHOP, "Yesterday I tried the export and it was really slow", "still", FINISHED],
  [SHOP, "Mm-hm, yeah, okay", "still", FINISHED],
  [SHOP, "What does the export button do?", "still", FINISHED],
  [SHOP, "Don't delete anything, okay?", "still", FINISHED],
  [SHOP, "Search for Dana Levi", { write: "Dana Levi", in: "Search orders" }, FINISHED],
  [SHOP, "Look up order number ten forty two in the search", { write: "1042", in: "Search orders" }, FINISHED],
  [SHOP, "Show the unpaid ones and export them", { act: "Export" }, { done: ['clicked "Unpaid"'], finished: true }],
  [SHOP, "Show the unpaid ones", "still", { done: ['clicked "Unpaid"'], finished: true }],
  [MARSHAL, "Open the airflow monitor", { act: "Airflow monitor" }],
  [MARSHAL, "Go to settings please", { act: "Settings" }],
  [MARSHAL, "Show me the changes", { act: "Changes" }],
  [MARSHAL, "What's the airflow monitor doing?", "still", FINISHED],
  [MARSHAL, "How is the night build going, did it pass?", "still", FINISHED],
  [MARSHAL, "The export button is still broken on Windows I think", "still", FINISHED],
  [MARSHAL, "I'm thinking we should change how settings work in the app", "still", FINISHED],
  [MARSHAL, "Tell the airflow monitor to retry with fewer workers", "still", FINISHED],
  [MARSHAL, "So the tests are failing again, what do you think happened?", "still", FINISHED],
  [MARSHAL, "Did you search for the ticket already?", "still", FINISHED],
  [MARSHAL, "Good morning Marshal, how are you", "still", FINISHED],
  [MARSHAL, "Start a new chat", { act: "New chat" }],
  [SETUP, "We sell clothes mostly", { act: "Clothing" }, FINISHED],
  [SETUP, "It's a garden store", { act: "Home and garden" }, FINISHED],
  [SETUP, "The store is called Blue Harbor", { write: "Blue Harbor", in: "Store name" }, FINISHED],
  [SETUP, "My email is dana at blue harbor dot com", { write: "dana@blueharbor.com", in: "Work email" }, FINISHED],
  [SETUP, "Go back for a second", { act: "Back" }],
  [SETUP, "Why do you need to know what I sell?", "still", FINISHED],
  [SETUP, "Let me think about it", "still", FINISHED],
  [SHOP, "no wait, the paid ones", "steer", during("Filter the orders to unpaid and export them")],
  [SHOP, "and sort it by amount too", "steer", during("Filter the orders to unpaid and export them")],
  [SHOP, "stop stop stop", "stop", during("Filter the orders to unpaid and export them", false)],
  [SHOP, "never mind, leave it", "stop", during("Filter the orders to unpaid and export them")],
  [SHOP, "nice, thank you", "still", during("Filter the orders to unpaid and export them")],
  [SHOP, "what time is it by the way", "still", during("Filter the orders to unpaid and export them")],
  [SHOP, "no actually the", "still", during("Filter the orders to unpaid and export them", false)],
];
const SURE = 0.6;
const runCase = async ([look, words, want, more]: Case, rep: number) => {
  const top: string[] = [];
  const answer = await decideWith(top)({ from: "heard", words, done: [], values: [], look, ...more });
  const sure = answer.confidence >= SURE;
  const step = answer.step;
  const name = step && "ref" in step ? look.controls.find((control) => control.ref === step.ref)?.label : step?.kind;
  const got = !sure || answer.next === "wait" || answer.next === "done" || answer.next === "theirs" ? "still" : answer.next !== "act" ? answer.next : answer.text !== undefined ? `write ${answer.text} in ${name}` : `${step?.kind} ${name}`;
  const wanted = typeof want === "string" ? want : "write" in want ? `write ${want.write} in ${want.in}` : want.act;
  const right = typeof want === "string" ? got === want : "write" in want ? got.toLowerCase() === wanted.toLowerCase() : got === `click ${want.act}` || got === `select ${want.act}`;
  return { label, rep, words, wanted, got, right, wrongAct: !right && got !== "still", next: answer.next, confidence: Number(answer.confidence.toFixed(2)), changes: Number(answer.changes.toFixed(2)), ms: answer.ms, top };
};
const jobs = Array.from({ length: Number(reps) }, (_, rep) => CASES.map((entry) => () => runCase(entry, rep + 1))).flat();
const rows: Awaited<ReturnType<typeof runCase>>[] = [];
await Promise.all(Array.from({ length: 6 }, async () => {
  for (let job = jobs.shift(); job; job = jobs.shift()) rows.push(await job());
}));
for (const row of rows) appendFileSync(`${out}/decide.jsonl`, JSON.stringify(row) + "\n");
const times = rows.map((row) => row.ms).sort((a, b) => a - b);
console.log(JSON.stringify({ right: rows.filter((row) => row.right).length, of: rows.length, wrongActs: rows.filter((row) => row.wrongAct).length, medianMs: times[times.length >> 1], p90Ms: times[Math.floor(times.length * 0.9)], misses: rows.filter((row) => !row.right) }));
