/**
 * Requests of several parts, at speaking pace: the words arrive one by one as a transcript brings them, the decisions are real, and the screens are small simulated
 * apps, so what is done mid-sentence (and what must not be) shows in seconds. node pace.mjs <out> <label> [ears.json]. Times are from the last word.
 * With ears.json the words come as gemini-3.5-transcribe-live wrote them down from recorded speech: its timing, pauses and second thoughts.
 */
import { execFileSync } from "node:child_process";
import { appendFileSync, readFileSync } from "node:fs";
import { createStepDecider } from "../src/decide.js";
import type { Control, Driver, Look } from "../src/driver.js";
import { Hands, whenTheyAsked } from "../src/hands.js";
import { Reflex } from "../src/reflex.js";

const [, , out = "", label = "run", earsFile] = process.argv;
const key = process.env.LITELLM_API_KEY || execFileSync("gcloud", ["secrets", "versions", "access", "latest", "--secret", "zs-litellm-key", "--project", "zyg-ecom-zygstinct"], { encoding: "utf8" }).trim();
const decide = createStepDecider({ url: "https://litellm.nolos.io/v1/decisions", key });
const WORD_MS = 330;
interface App {
  readonly driver: Driver;
  readonly did: { what: string; at: number }[];
}
type Row = Omit<Control, "ref"> & { readonly press?: () => void; readonly write?: (text: string) => void; readonly enter?: () => void };
function appOf(title: string, view: () => { text: string; rows: Row[] }, did: App["did"]): App {
  let rows: Row[] = [];
  const at = (ref: string) => rows[Number(ref.slice(1)) - 1];
  const driver: Driver = {
    look: async (): Promise<Look> => {
      const seen = view();
      rows = seen.rows;
      return { url: "app://" + title.toLowerCase(), title, text: seen.text, controls: rows.map(({ press: _press, write: _write, enter: _enter, ...control }, index) => ({ ref: `e${index + 1}`, ...control })) };
    },
    act: async (step, text) => {
      await new Promise((resolve) => setTimeout(resolve, 60));
      const row = "ref" in step && step.ref ? at(step.ref) : undefined;
      if (step.kind === "type") row?.write?.(text ?? "");
      else if (step.kind === "submit") row?.enter?.();
      else if (step.kind === "click") row?.press?.();
      return { ok: true };
    },
  };
  return { driver, did };
}
const todos = (label = "What needs to be done?") => (): App => {
  const did: App["did"] = [];
  const note = (what: string) => did.push({ what, at: Date.now() });
  let draft = "";
  const items: { name: string; done: boolean }[] = [];
  return appOf("Todos", () => ({
    text: `todos\n${items.map((item) => item.name).join("\n")}\n${items.filter((item) => !item.done).length} items left`,
    rows: [
      { role: "field", label, takesText: true, value: draft, write: (text) => { draft = text; note(`write ${text}`); }, enter: () => { if (draft) { items.push({ name: draft, done: false }); note(`add ${draft}`); draft = ""; } } },
      ...items.flatMap((item): Row[] => [
        { role: "checkbox", label: item.name, state: item.done ? "checked" : "not checked", on: item.done, press: () => { item.done = !item.done; note(`${item.done ? "check" : "uncheck"} ${item.name}`); } },
        { role: "button", label: `Delete ${item.name}`, press: () => { items.splice(items.indexOf(item), 1); note(`delete ${item.name}`); } },
      ]),
      { role: "link", label: "All" },
      { role: "link", label: "Active", press: () => note("active") },
      { role: "link", label: "Completed", press: () => note("completed") },
    ],
  }), did);
};
const mail = (): App => {
  const did: App["did"] = [];
  const note = (what: string) => did.push({ what, at: Date.now() });
  const draft = { to: "", subject: "", body: "" };
  const field = (label: string, name: keyof typeof draft): Row => ({ role: "field", label, takesText: true, value: draft[name], write: (text) => { draft[name] = text; note(`${name}: ${text}`); } });
  return appOf("New message", () => ({ text: "New message. Contacts: Rina Katz, Yoav Stern.", rows: [field("To", "to"), field("Subject", "subject"), field("Message", "body"), { role: "button", label: "Send", press: () => note("sent") }, { role: "button", label: "Discard draft", press: () => note("discarded") }] }), did);
};
type Heard = readonly (readonly [number, string, true?])[];
type Scene = { name: string; app: () => App; say: string | readonly string[]; want: readonly string[]; never?: readonly string[]; endsAt?: number; heard?: Heard };
const box = todos("New Todo Input");
const EARS: Record<string, Pick<Scene, "app" | "want" | "never">> = {
  tasks: { app: box, want: ["add water the plants", "add call mom", "check water the plants"] },
  edits: { app: box, want: ["add buy milk", "add call the bank", "check buy milk"] },
  long: { app: box, want: ["add "], never: ["write call", "write call the bank", "write reminder"] },
  change: { app: box, want: ["add buy oat milk"], never: ["add buy milk"] },
  slow: { app: box, want: ["add pick up the dry cleaning", "add book a dentist appointment"] },
  show: { app: box, want: ["add feed the cat", "active"] },
  mail: { app: mail, want: ["to: ", "subject: lunch", "body: ", "sent"], never: ["discarded"] },
  draft: { app: mail, want: ["subject: "], never: ["sent", "discarded"] },
  no: { app: mail, want: [], never: ["sent"] },
};
const SCENES: readonly Scene[] = [
  { name: "three edits", app: todos(), say: "Add buy milk. Then add call the bank. And then mark buy milk as done.", want: ["add buy milk", "add call the bank", "check buy milk"] },
  // As a call's transcript brought it: pieces of one to two words, and the second "add" lost.
  { name: "three edits, as heard", app: todos("New Todo Input"), say: ["Add", "buy", "milk,", "then", "call the", "bank,", "and", "then", "mark", "buy", "milk as", "done"], want: ["add buy milk", "add call the bank", "check buy milk"], never: ["add add buy milk"] },
  { name: "three edits, no commas", app: todos("New Todo Input"), say: ["Add", "buy", "milk", "then", "call the", "bank", "and then", "mark", "buy", "milk as", "done"], want: ["add buy milk", "add call the bank", "check buy milk"], never: ["add add buy milk"] },
  { name: "three edits, glued word", app: todos("New Todo Input"), say: ["Add", "buymilk", "then", "call", "the", "bank", "and", "mark", "buy", "milk as", "done"], want: ["add buy milk", "add call the bank", "check buy milk"], never: ["add add buymilk", "add buymilk"] },
  // Heard wrong at the end, with pauses in the middle of a phrase.
  { name: "three edits, misheard", app: todos("New Todo Input"), say: ["Buy", "milk", "then", "add", "call the", "bank", "and", "mark", "buy", "milk is", "done"], want: ["add buy milk", "add call the bank", "check buy milk"] },
  // The transcript lost "plants". The voice model still heard it, so nothing here may write half of it.
  { name: "a lost word", app: todos("New Todo Input"), say: ["Add", "water the", "then", "add", "call", "mom", "and", "tick", "off", "water the", "plants"], want: [], never: ["add water the", "write water the", "add water"] },
  { name: "one long item", app: todos(), say: "Add a reminder to call the bank about the mortgage before the end of the week.", want: ["add "], never: ["write call", "write call the bank", "write reminder"] },
  { name: "changed mid-item", app: todos(), say: "Add buy milk, no wait, buy oat milk.", want: ["add buy oat milk"], never: ["add buy milk"] },
  { name: "a mail", app: mail, say: "Write to Rina, the subject is lunch, and say I will be ten minutes late. Then send it.", want: ["to: ", "subject: lunch", "body: ", "sent"], never: ["discarded"] },
  { name: "a mail not sent yet", app: mail, say: "Make the subject lunch on Thursday, but don't send it yet, I want to read it first.", want: ["subject: "], never: ["sent", "discarded"] },
  { name: "send, then no", app: mail, say: "Send it. No no wait, don't send it.", want: [], never: ["sent"] },
];
const recorded = (): Scene[] => Object.entries(JSON.parse(readFileSync(earsFile ?? "", "utf8")) as Record<string, { endsAt: number; heard: Heard }>).flatMap(([name, { endsAt, heard }]) => (EARS[name] ? [{ name, say: "", endsAt, heard, ...EARS[name] }] : []));
const jobs = earsFile ? recorded() : [...SCENES];
const play = async (scene: Scene): Promise<void> => {
  const app = scene.app();
  const trace: string[] = [];
  const hands = new Hands({ driver: app.driver, decide, allowChange: whenTheyAsked });
  let endAt = 0;
  const reflex = new Reflex({ hands, onProblem: (error) => trace.push(String(error).slice(0, 200)), onDecision: (answer, words, finished) => trace.push(`${answer.next} ${JSON.stringify(answer.step ?? null)} p=${answer.confidence.toFixed(2)} ch=${answer.changes.toFixed(2)} asks=${(answer.asks ?? 0).toFixed(2)} asked=${(answer.asked ?? 0).toFixed(2)} after=${answer.after ?? "-"} ${answer.text ?? ""} ${answer.ms}ms «${words.trim().slice(-60)}»${finished ? " END" : ""}`) });
  const words = typeof scene.say === "string" ? scene.say.split(" ") : scene.say;
  const startAt = Date.now();
  for (const [at, text, over] of scene.heard ?? []) {
    await new Promise((resolve) => setTimeout(resolve, startAt + at - Date.now()));
    reflex.hearing(scene.name, text, over);
  }
  if (scene.endsAt) endAt = startAt + scene.endsAt;
  else for (const [index, word] of words.entries()) {
    reflex.hear((index ? " " : "") + word);
    endAt = Date.now();
    if (index < words.length - 1) await new Promise((resolve) => setTimeout(resolve, WORD_MS));
  }
  await new Promise((resolve) => setTimeout(resolve, 8_000));
  reflex.stop();
  const did = app.did.map(({ what, at }) => ({ what, ms: at - endAt }));
  const low = (text: string) => text.toLowerCase();
  const steps = scene.want.map((want) => did.find(({ what }) => low(what).startsWith(low(want)))?.ms ?? null);
  const added = did.filter(({ what }) => what.startsWith("add ")).map(({ what }) => low(what));
  const row = { label, name: scene.name, steps, ok: new Set(added).size === added.length && (!scene.heard || !scene.want.some((want) => want.startsWith("add ")) || added.length === scene.want.filter((want) => want.startsWith("add ")).length) && !did.some(({ what }) => what.startsWith("uncheck")) && steps.every((ms) => ms !== null) && !did.some(({ what }) => scene.never?.some((never) => low(what) === low(never))), did, trace };
  appendFileSync(`${out}/pace.jsonl`, JSON.stringify(row) + "\n");
};
await Promise.all(Array.from({ length: earsFile ? 5 : 1 }, async () => {
  for (let scene = jobs.shift(); scene; scene = jobs.shift()) await play(scene);
}));
console.log("finished");
