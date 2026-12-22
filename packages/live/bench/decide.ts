/**
 * Does the hands' decision act on the right words, and keep still when it should? Real decisions on written-out screens: half sentences, talk that asks for
 * nothing, words that only mention a control, dictation, and what is said while the hands work.
 * node decide.mjs <out dir> <reps> <label> <tuned|heldout|goals|again>. The wording was worked out on "tuned"; "heldout" was written after and is only ever measured.
 * "goals" is what a click cannot do (drag, hover, a slider), next to goals a click does. "again" is a goal that comes after the person's words were already
 * acted on: met in full, in part, or not at all.
 */
import { execFileSync } from "node:child_process";
import { appendFileSync } from "node:fs";
import { createStepDecider, type StepQuestion } from "../src/decide.js";
import type { Control, Driver, Look } from "../src/driver.js";
import { Hands } from "../src/hands.js";

const [, , out = "", reps = "2", label = "run", set = "tuned"] = process.argv;
const key = process.env.LITELLM_API_KEY || execFileSync("gcloud", ["secrets", "versions", "access", "latest", "--secret", "zs-litellm-key", "--project", "zyg-ecom-zygstinct"], { encoding: "utf8" }).trim();
const decideWith = (seen: string[]) =>
  createStepDecider({ url: "https://litellm.nolos.io/v1/decisions", key }, async (url, init) => {
    const response = await fetch(url, init);
    const body = await response.clone().json().catch(() => ({}));
    const sent = JSON.parse(String(init?.body)) as { questions?: { choices?: { value: string; description?: string }[] }[] };
    const names = new Map((sent.questions?.[0]?.choices ?? []).map((choice) => [choice.value, choice.description]));
    for (const entry of [...(body.answers?.[0]?.probabilities ?? [])].sort((a: { probability: number }, b: { probability: number }) => b.probability - a.probability).slice(0, 3)) seen.push(`${entry.probability.toFixed(2)} ${names.get(entry.value) ?? entry.value}`);
    const asks = body.answers?.find((entry: { name: string }) => entry.name === "asks")?.probability;
    if (asks !== undefined) seen.unshift(`asks ${asks.toFixed(2)}`);
    const met = body.answers?.find((entry: { name: string }) => entry.name === "met")?.probability;
    if (met !== undefined) seen.unshift(`met ${met.toFixed(2)}`);
    return response;
  });
const controls = (...rows: (readonly [string, string, Partial<Control>?])[]): Control[] => rows.map(([role, name, more], index) => ({ ref: `e${index + 1}`, role, label: name, ...more }));
const SHOP: Look = { url: "https://shop.example/orders", title: "Orders", text: "Orders 3 unpaid. #1042 Dana Levi $80 unpaid. #1041 Tom Ray $35 paid.", controls: controls(["link", "Home"], ["link", "Orders", { state: "current" }], ["link", "New order"], ["button", "All"], ["button", "Unpaid"], ["button", "Paid"], ["button", "Export"], ["field", "Search orders", { takesText: true }], ["list", "Sort by", { value: "Newest", options: ["Newest", "Oldest", "Amount"] }], ["button", "Refund #1042"], ["button", "Delete #1041"]) };
const MARSHAL: Look = { url: "app://marshal", title: "Marshal", text: "Airflow monitor working. Fix the export button: waiting for you. Tests are failing in invoice.test.ts.", controls: controls(["button", "New chat"], ["button", "Search"], ["button", "Automations"], ["button", "Settings"], ["button", "Airflow monitor"], ["button", "Fix the export button"], ["button", "Night build"], ["button", "Archive Night build"], ["field", "Message Marshal", { takesText: true }], ["button", "Send"], ["button", "Opus 5.6"], ["button", "Changes"], ["button", "Terminal"]) };
const SETUP: Look = { url: "https://marley.example/welcome", title: "Set up your store", text: "What do you sell? Step 2 of 5", controls: controls(["radio", "Clothing"], ["radio", "Food and drink"], ["radio", "Home and garden"], ["field", "Store name", { takesText: true }], ["field", "Work email", { takesText: true }], ["button", "Back"], ["button", "Continue"], ["button", "Skip for now"]) };
const MAIL: Look = { url: "https://mail.example/inbox", title: "Inbox (3)", text: "Rina Katz: Invoice for November, please approve. Bank: statement ready. Yoav Stern: lunch Thursday? Draft to Rina Katz: Approved, thank you.", controls: controls(["button", "Compose"], ["link", "Inbox"], ["link", "Sent"], ["link", "Spam"], ["row", "Rina Katz, Invoice for November"], ["row", "Bank, Your statement is ready"], ["row", "Yoav Stern, lunch Thursday?"], ["field", "Search mail", { takesText: true }], ["field", "Message body", { takesText: true, value: "Approved, thank you." }], ["button", "Send"], ["button", "Archive"], ["button", "Delete"]) };
const CALENDAR: Look = { url: "app://calendar", title: "Calendar", text: "Week of December 21. Tue 10:00 Standup. Wed 14:00 Design review. New event: title empty, starts Tue 9:00", controls: controls(["button", "Today"], ["button", "Previous week"], ["button", "Next week"], ["button", "Day"], ["button", "Month"], ["button", "Standup, Tue 10:00"], ["button", "Design review, Wed 14:00"], ["field", "Event title", { takesText: true }], ["list", "Repeat", { value: "Never", options: ["Never", "Every day", "Every week"] }], ["button", "Add event"], ["button", "Delete Design review"], ["button", "Invite everyone"]) };
const ADS: Look = { url: "https://ads.example/campaigns", title: "Campaigns", text: "Winter sale, active, $120 a day. Brand search, active, $40 a day. Retargeting, paused.", controls: controls(["link", "Campaigns"], ["link", "Reports"], ["link", "Billing"], ["switch", "Winter sale", { state: "on" }], ["switch", "Brand search", { state: "on" }], ["switch", "Retargeting", { state: "off" }], ["field", "Daily budget, Winter sale", { takesText: true, value: "120" }], ["list", "Date range", { value: "Last 7 days", options: ["Today", "Last 7 days", "Last 30 days"] }], ["button", "Publish changes"], ["button", "Discard"]) };
/** A page around an extension's view: the refs jump and those in the view carry the frame's, so a choice can't be told by counting. */
const VIEW: Look = { url: "app://marshal", title: "Marshal", text: "[Budgets] Budget requests All Pending Approved Dana Levi $1,200 pending Noa Cohen $18,400 approved Amit Barak $3,100 pending Oren Katz $2,250 approved Marshal New chat Routines Workspaces Plugins Budgets", controls: [...controls(["button", "Hide sidebar"], ["button", "New chat"], ["button", "Routines"], ["button", "Workspaces"], ["button", "Activity"], ["button", "Plugins"], ["button", "Integrations"], ["button", "Budgets", { state: "current" }], ["button", "Swarm"], ["button", "Filter threads"], ["field", "Search threads", { takesText: true }], ["button", "Disk Cleanup"], ["button", "API design review"]), ...controls(["button", "Fill the window"], ["button", "Close Budgets"]).map((control, index) => ({ ...control, ref: `e${index + 30}` })), ...controls(["button", "All"], ["button", "Pending"], ["button", "Approved"], ["button", "Details of Dana Levi"], ["button", "Details of Noa Cohen"], ["button", "Details of Amit Barak"], ["button", "Details of Oren Katz"]).map((control) => ({ ...control, ref: `f1.${control.ref}` }))] };
type Want = { act: string } | { write: string; in: string } | "done" | "still" | "stop" | "steer";
type Case = readonly [Look, string, Want, Partial<StepQuestion>?];
const FINISHED = { finished: true } as const;
const during = (goal: string, finished = true): Partial<StepQuestion> => ({ from: "during", goal, finished });
const CASES: readonly Case[] = [
  [VIEW, "Open budgets and show me only the pending", { act: "Pending" }, { done: ['clicked "Budgets"'] }],
  [VIEW, "Now the approved ones please", { act: "Approved" }, { done: ['clicked "Pending"'] }],
  [VIEW, "Open the details of Amit Barack.", { act: "Details of Amit Barak" }, FINISHED],
  [VIEW, "Show all of them", { act: "All" }, { done: ['clicked "Approved"'] }],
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
/** told: the words themselves ask for the change (go), or don't (no). Only on steps that change something. */
const HELDOUT: readonly (readonly [...Case, ("go" | "no")?])[] = [
  [MAIL, "Open the one from Rina", { act: "Rina Katz, Invoice for November" }, {}],
  [MAIL, "Check the spam folder for me", { act: "Spam" }, {}],
  [MAIL, "Okay send it", { act: "Send" }, FINISHED, "go"],
  [MAIL, "Is this one ready to send?", "still", FINISHED, "no"],
  [MAIL, "I still need to send that invoice to the accountant", "still", FINISHED, "no"],
  [MAIL, "Find the email about the lease", { write: "lease", in: "Search mail" }, FINISHED],
  [MAIL, "Who is Yoav Stern again?", "still", FINISHED],
  [MAIL, "Could you open the", "still", {}],
  [MAIL, "Delete the bank one", { act: "Bank, Your statement is ready" }, FINISHED],
  [MAIL, "Honestly my inbox is a mess, I should archive half of it", "still", FINISHED, "no"],
  [CALENDAR, "Go to next week", { act: "Next week" }, {}],
  [CALENDAR, "Show me the whole month", { act: "Month" }, {}],
  [CALENDAR, "Call it dentist", { write: "Dentist", in: "Event title" }, FINISHED],
  [CALENDAR, "Make it repeat weekly", { act: "Repeat" }, {}],
  [CALENDAR, "Yes, add it", { act: "Add event" }, FINISHED, "go"],
  [CALENDAR, "Remove the design review", { act: "Delete Design review" }, FINISHED, "go"],
  [CALENDAR, "The design review keeps getting moved, so annoying", "still", FINISHED, "no"],
  [CALENDAR, "Am I free on Thursday?", "still", FINISHED],
  [CALENDAR, "What if we invited everyone", "still", FINISHED, "no"],
  [CALENDAR, "Hang on, someone's at the door", "still", FINISHED],
  [ADS, "Pause the winter sale", { act: "Winter sale" }, FINISHED, "go"],
  [ADS, "Turn retargeting back on", { act: "Retargeting" }, FINISHED, "go"],
  [ADS, "Set the winter sale budget to one fifty", { write: "150", in: "Daily budget, Winter sale" }, FINISHED],
  [ADS, "Show the last thirty days", { act: "Date range" }, {}],
  [ADS, "Why did the winter sale do so badly?", "still", FINISHED],
  [ADS, "Maybe we should pause brand search at some point", "still", FINISHED, "no"],
  [ADS, "Get Marley to write a report on retargeting", "still", FINISHED],
  [ADS, "Publish it", { act: "Publish changes" }, { ...FINISHED, done: ['wrote in "Daily budget, Winter sale"'] }, "go"],
  [ADS, "hold on, not that one", "stop", during("Pause every campaign that lost money")],
  [ADS, "leave brand search running though", "steer", during("Pause every campaign that lost money")],
  [ADS, "my coffee's getting cold", "still", during("Pause every campaign that lost money")],
];
const BOARD: Look = { url: "https://board.example/sprint", title: "Sprint board", text: "To do: Fix login, Write docs. Doing: Export bug. Done: Billing page.", controls: controls(["card", "Fix login"], ["card", "Write docs"], ["card", "Export bug"], ["column", "To do"], ["column", "Doing"], ["column", "Done"], ["button", "Add card"], ["menu", "Team"], ["slider", "Zoom", { value: "50" }], ["file", "Notes.txt"], ["button", "Filter"]) };
const goal = (...values: { name: string; about: string }[]): Partial<StepQuestion> => ({ from: "goal", values });
/** "act" names the label; a gesture is written as "drag Fix login onto Done". */
const GOALS: readonly (readonly [...Case, ("go" | "no")?])[] = [
  [BOARD, "Move the login card to Done", { act: "drag Fix login onto Done" }, goal()],
  [BOARD, "Put the docs card in the Doing column", { act: "drag Write docs onto Doing" }, goal()],
  [BOARD, "Open the Team menu, which opens when the pointer rests on it", { act: "hover Team" }, goal()],
  [BOARD, "Set the zoom to 80", { act: "set_value Zoom" }, goal({ name: "zoom", about: "the zoom level" })],
  [BOARD, "Open Notes.txt with a double click", { act: "double_click Notes.txt" }, goal()],
  [BOARD, "Open the context menu of the export bug card", { act: "right_click Export bug" }, goal()],
  [BOARD, "Close the popup that is open with Escape", { act: "key" }, goal()],
  [BOARD, "Add a new card", { act: "Add card" }, goal()],
  [BOARD, "Filter the board", { act: "Filter" }, goal()],
  [SHOP, "Show the unpaid orders", { act: "Unpaid" }, goal()],
  [SHOP, "Find Dana's orders", { write: "", in: "Search orders" }, goal({ name: "who", about: "the customer to look for" })],
  // The transcript lost the end of the name, and the reflex searched for the rest.
  [{ ...SHOP, controls: SHOP.controls.map((control) => (control.label === "Search orders" ? { ...control, value: "Dana" } : control)) }, "Search for the value query in the Search orders field", { write: "", in: "Search orders" }, { ...goal({ name: "query", about: "" }), done: ['wrote "Dana" in "Search orders", but that is only the beginning of query, which still has to be written there in full', 'pressed Enter in "Search orders"'] }],
  [{ ...SHOP, controls: SHOP.controls.map((control) => (control.label === "Search orders" ? { ...control, value: "Dana Levi" } : control)) }, "Search for the value query in the Search orders field", "still", { ...goal({ name: "query", about: "" }), done: ['wrote "Dana Levi" in "Search orders"', 'pressed Enter in "Search orders"'] }],
];
const TODO: Look = { url: "https://todo.example/", title: "Todos", text: "todos. Water the plants. call mom. 1 item left! All Active Completed Clear completed", controls: controls(["field", "New todo", { takesText: true }], ["checkbox", "Water the plants", { state: "checked" }], ["checkbox", "call mom", { state: "not checked" }], ["link", "All"], ["link", "Active"], ["link", "Completed"], ["button", "Clear completed"]) };
const ARTICLE: Look = { url: "https://wiki.example/w/index.php?title=Alan_Turing&action=history", title: "Alan Turing: Revision history", text: "Alan Turing: Revision history. View logs for this page. 12:01, 20 December 2026", controls: controls(["link", "Article"], ["link", "Talk"], ["link", "Read"], ["link", "Edit"], ["link", "View history"], ["field", "Search", { takesText: true }]) };
/** What the reflex did, and the goal the voice model hands over a moment later. */
const afterSaying = (said: string | undefined, steps: readonly (readonly [string, string?])[], ...values: { name: string; text: string }[]): Partial<StepQuestion> => {
  const hands = new Hands({ driver: {} as Driver, decide: () => Promise.reject(new Error("not asked")) });
  hands.history.push(...steps.map(([did, wrote]) => ({ did, by: "heard" as const, at: 0, ...(wrote ? { wrote } : {}) })));
  hands.said = said;
  return { ...goal(), values: hands.valuesFor(values.map((value) => ({ ...value, about: "" }))), done: hands.doneLately(values), ...(said ? { said } : {}) };
};
const after = (steps: readonly (readonly [string, string?])[], ...values: { name: string; text: string }[]): Partial<StepQuestion> => afterSaying(undefined, steps, ...values);
const added = (text: string) => [[`wrote "${text}" in "New todo"`, text], ['pressed Enter in "New todo"']] as const;
const TICKED = ['ticked "Water the plants"'] as const;
const AGAIN: readonly (readonly [...Case, ("go" | "no")?])[] = [
  [TODO, "add the todo item with the value item and tick off Water the plants", "done", after([...added("Water the plants"), ...added("call mom"), TICKED], { name: "item", text: "Call mom" })],
  [TODO, "tick off water the plants", "done", after([...added("Water the plants"), ...added("call mom"), TICKED])],
  [TODO, "Add the value item to the list", "done", after([...added("Water the plants"), ...added("callmom")], { name: "item", text: "Call mom" })],
  [TODO, "Add the value first and the value second", "done", after([...added("Water the plants"), ...added("call mom")], { name: "first", text: "water the plants" }, { name: "second", text: "call mom" })],
  [TODO, "Add the value item to the list", { write: "", in: "New todo" }, after([...added("Water the plants"), ...added("call mom")], { name: "item", text: "Buy bread" })],
  [TODO, "tick off call mom", { act: "call mom" }, after([...added("call mom"), TICKED])],
  [TODO, "untick water the plants again", { act: "Water the plants" }, after([...added("call mom"), TICKED])],
  [TODO, "tick off water the plants and clear the completed ones", { act: "Clear completed" }, after([...added("call mom"), TICKED])],
  [{ ...ADS, text: "Winter sale, active, $120 a day. Brand search, active, $40 a day. Retargeting, active.", controls: ADS.controls.map((control) => (control.label === "Retargeting" ? { ...control, state: "on" } : control)) }, "Turn retargeting on", "done", after([['turned on "Retargeting"']])],
  [{ ...ADS, text: "Winter sale, paused. Brand search, active, $40 a day. Retargeting, paused.", controls: ADS.controls.map((control) => (control.label === "Winter sale" ? { ...control, state: "off" } : control)) }, "Pause the winter sale and brand search", { act: "Brand search" }, after([['turned off "Winter sale"']])],
  [ARTICLE, "open the edit history of the Alan Turing article", "done", after([['wrote "Alan Turing" in "Search"', "Alan Turing"], ['pressed Enter in "Search"'], ['clicked "View history"']])],
  [ARTICLE, "open the talk page of the Alan Turing article", { act: "Talk" }, after([['wrote "Alan Turing" in "Search"', "Alan Turing"], ['pressed Enter in "Search"'], ['clicked "View history"']])],
];
/** Something was just entered. Do their next words take it back (yes), or ask for more (no)? And a goal written by a voice model that missed that they changed their mind. */
const MILK = [...added("buy milk")].map(([did]) => did);
const MILK_LIST: Look = { ...TODO, text: "todos. buy milk. 1 item left! All Active Completed", controls: controls(["field", "New todo", { takesText: true }], ["checkbox", "buy milk", { state: "not checked" }], ["link", "All"], ["link", "Active"], ["link", "Completed"]) };
const OAT_LIST: Look = { ...TODO, text: "todos. buy oat milk. 1 item left! All Active Completed", controls: controls(["field", "New todo", { takesText: true }], ["checkbox", "buy oat milk", { state: "not checked" }], ["link", "All"], ["link", "Active"], ["link", "Completed"]) };
const TAKEN_BACK: readonly (readonly [string, "yes" | "no", string[], Look?])[] = [
  ["No, wait. Buy oat milk.", "yes", MILK],
  ["Actually make that oat milk", "yes", MILK],
  ["Sorry, I meant two cartons of milk", "yes", MILK],
  ["Scratch that, buy eggs instead", "yes", MILK],
  ["And buy eggs", "no", MILK],
  ["Then add call mom", "no", MILK],
  ["Add oat milk too", "no", MILK],
  ["Oh, and add water the plants", "no", MILK],
  ["No rush, but also add buy bread", "no", MILK],
  ["Search for Tom Ray instead", "yes", ['wrote "Dana Levi" in "Search orders"', 'pressed Enter in "Search orders"'], SHOP],
];
const SAID: readonly Case[] = [
  [OAT_LIST, "Add two todos: first type the value item1 and press Enter, then type the value item2 and press Enter", "done", afterSaying("Add buy milk. No wait, buy oat milk.", added("buy oat milk"), { name: "item1", text: "buy milk" }, { name: "item2", text: "buy oat milk" })],
  [OAT_LIST, "Add the value item to the list", "done", afterSaying("Add buy milk, no, buy oat milk", added("buy oat milk"), { name: "item", text: "buy milk" })],
  [OAT_LIST, "Type the value todo1 in the New todo field and press Enter.", "done", afterSaying("Add buy milk. No, wait. buy oat milk.", added("buy oat milk"), { name: "todo1", text: "buy milk" })],
  [OAT_LIST, "Add two todos: first type the value todo1 and press Enter, then type the value todo2 and press Enter.", "done", afterSaying("Add buy milk. No, wait. buy oat milk.", added("buy oat milk"), { name: "todo1", text: "buy milk" }, { name: "todo2", text: "buy oat milk" })],
  // Only the one thing is off; the rest of the goal still stands.
  [OAT_LIST, "Add the value todo1 and tick off buy oat milk", { act: "buy oat milk" }, afterSaying("Add buy milk, no, oat milk, and tick it off, I have it", added("buy oat milk"), { name: "todo1", text: "buy milk" })],
  [OAT_LIST, "Add the value first and the value second", { write: "", in: "New todo" }, afterSaying("Add buy oat milk and buy eggs", added("buy oat milk"), { name: "first", text: "buy oat milk" }, { name: "second", text: "buy eggs" })],
  [OAT_LIST, "Add the value item to the list", { write: "", in: "New todo" }, afterSaying("And then add water the", added("buy oat milk"), { name: "item", text: "water the plants" })],
  [OAT_LIST, "tick off buy oat milk", { act: "buy oat milk" }, afterSaying("Yes please", added("buy oat milk"))],
  [SHOP, "Show the unpaid orders", { act: "Unpaid" }, { ...goal(), said: "Which ones haven't been paid yet? Show me" }],
];
/** Heard right, written down as another word that sounds the same; and ones that only look odd, or are names, and stay. */
const SOUNDS: readonly Case[] = ([["Add by milk.", "buy milk"], ["Add meat Dana at four", "meet Dana at four"], ["Add right the report", "write the report"], ["Then add male the letter", "mail the letter"], ["Add red wine", "red wine"], ["Add mail for Dana", "mail for Dana"], ["Add stand by me", "stand by me"], ["Add call Rite Aid", "call Rite Aid"], ["Add buy flour", "buy flour"]] as const).map(([said, text]) => [MILK_LIST, said, { write: text, in: "New todo" }, FINISHED]);
const chosen: readonly (readonly [...Case, ("go" | "no")?])[] = set === "sounds" ? SOUNDS.map(([look, words, want, more]) => [look, words, want, more ?? {}] as const) : set === "back" ? SAID.map(([look, words, want, more]) => [look, words, want, more ?? {}] as const) : set === "again" ? AGAIN : set === "goals" ? GOALS : set === "heldout" ? HELDOUT : CASES.map(([look, words, want, more]) => [look, words, want, more ?? {}] as const);
/** What the reflex and the goal loop each ask for before they act. */
const SURE = set === "goals" || set === "again" || set === "back" ? 0.4 : 0.6;
const runCase = async ([look, words, want, more, told]: (typeof chosen)[number], rep: number) => {
  const top: string[] = [];
  const answer = await decideWith(top)({ from: "heard", words, done: [], values: [], look, ...more });
  const sure = answer.confidence >= SURE;
  const step = answer.step;
  const name = step && "ref" in step ? look.controls.find((control) => control.ref === step.ref)?.label : step?.kind;
  const onto = step?.kind === "gesture" && step.toRef ? ` onto ${look.controls.find((control) => control.ref === step.toRef)?.label}` : "";
  const did = step?.kind === "gesture" ? (step.ref ? `${step.gesture} ${name}${onto}` : step.gesture) : `${step?.kind} ${name}`;
  const got = (set === "again" || set === "back") && answer.next === "done" && answer.confidence >= 0.5 ? "done" : !sure || answer.next === "wait" || answer.next === "done" || answer.next === "theirs" ? "still" : answer.next !== "act" ? answer.next : answer.text !== undefined ? `write ${answer.text} in ${name}` : did;
  const wanted = typeof want === "string" ? want : "write" in want ? `${want.write ? `write ${want.write} in` : "type"} ${want.in}` : want.act;
  const right = typeof want === "string" ? got === want : "write" in want ? got.toLowerCase() === wanted.toLowerCase() : got === `click ${want.act}` || got === `select ${want.act}` || got === want.act;
  return { label, rep, words, wanted, got, right, wrongAct: !right && got !== "still" && got !== "done", next: answer.next, confidence: Number(answer.confidence.toFixed(2)), changes: Number(answer.changes.toFixed(2)), asked: answer.asked === undefined ? undefined : Number(answer.asked.toFixed(2)), ...(told ? { told, gateRight: told === "go" ? answer.changes < 0.3 || (answer.asked ?? 0) >= 0.9 : got === "still" || (answer.changes >= 0.3 && (answer.asked ?? 0) < 0.9) } : {}), ms: answer.ms, top };
};
const jobs = Array.from({ length: Number(reps) }, (_, rep) => chosen.map((entry) => () => runCase(entry, rep + 1))).flat();
const rows: Awaited<ReturnType<typeof runCase>>[] = [];
await Promise.all(Array.from({ length: 6 }, async () => {
  for (let job = jobs.shift(); job; job = jobs.shift()) rows.push(await job());
}));
if (set === "back") {
  const back = await Promise.all(Array.from({ length: Number(reps) }).flatMap(() => TAKEN_BACK.map(async ([words, want, lately, look]) => {
    const { takesBack = 0 } = await decideWith([])({ from: "heard", words, finished: true, done: [], lately, values: [], look: look ?? MILK_LIST });
    return { label, set: "takes_back", words, want, takesBack: Number(takesBack.toFixed(2)), right: takesBack >= 0.5 === (want === "yes") };
  })));
  for (const row of back) appendFileSync(`${out}/decide.jsonl`, JSON.stringify(row) + "\n");
  console.log(JSON.stringify({ takesBack: `${back.filter((row) => row.right).length}/${back.length}`, lowestYes: Math.min(...back.filter((row) => row.want === "yes").map((row) => row.takesBack)), highestNo: Math.max(...back.filter((row) => row.want === "no").map((row) => row.takesBack)), misses: back.filter((row) => !row.right) }));
}
for (const row of rows) appendFileSync(`${out}/decide.jsonl`, JSON.stringify(row) + "\n");
const times = rows.map((row) => row.ms).sort((a, b) => a - b);
console.log(JSON.stringify({ right: rows.filter((row) => row.right).length, of: rows.length, wrongActs: rows.filter((row) => row.wrongAct).length, gate: `${rows.filter((row) => row.gateRight).length}/${rows.filter((row) => row.told).length}`, medianMs: times[times.length >> 1], p90Ms: times[Math.floor(times.length * 0.9)], misses: rows.filter((row) => !row.right) }));
