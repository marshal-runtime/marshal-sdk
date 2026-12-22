/**
 * Hands in sealed frames and marks that follow, in a headless Chromium: a page with a list, a view in a sandboxed frame, and a view in
 * that view, which is how Marshal shows an extension. No model, no key.
 * node frames.mjs <out> (frames-page.js, bundled, has to be in <out>)
 */
import { readFileSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import type { Driver, Look } from "../src/driver.js";

const [, , out = ""] = process.argv;
const { chromium } = createRequire("/Users/omer/marshal/marshal/package.json")("playwright-core");
const bundle = readFileSync(`${out}/frames-page.js`, "utf8").replaceAll("</script", "<\\/script");
const attribute = (html: string) => html.replaceAll("&", "&amp;").replaceAll('"', "&quot;");
const sealed = (title: string, html: string, style: string) => `<iframe title="${title}" sandbox="allow-scripts" style="${style}" srcdoc="${attribute(html)}"></iframe>`;
const view = (body: string) => `<!doctype html><title>View</title><script>${bundle}</script><script>window.heard=[];addEventListener("message",(e)=>heard.push([typeof e.data==="string"?e.data:"object",e.ports.length]));function note(t){document.getElementById("log").textContent+=t+";"}</script><body style="margin:0;font:14px system-ui"><div id="log"></div>${body}`;
const inner = view(`<button onclick="note('approved')">Approve budget</button><p id="p">Budget for March is 4,200 dollars</p>`);
const outer = view(`<button onclick="note('refreshed')">Refresh board</button><input aria-label="Filter board" oninput="note('typed '+this.value)"><div id="pane" style="height:160px;overflow:auto;border:1px solid"><div style="height:120px">top</div><button id="deep" onclick="note('deep')">Open incident 7</button><div style="height:600px"></div><h3>Incident 1</h3></div>${sealed("Budget", inner, "width:300px;height:110px;border:2px solid")}`);
const page = `<!doctype html><title>Marshal</title><body style="margin:0;font:14px system-ui"><button data-call onclick="0">Hang up</button><button id="new" onclick="document.title='clicked'">New chat</button><div id="list" style="height:200px;overflow:auto;border:1px solid">${Array.from({ length: 40 }, (_, i) => `<div style="height:30px"><button class="row">Chat ${i}</button></div>`).join("")}</div>${sealed("Board", outer, "width:600px;height:380px;border:3px solid;margin:10px")}<canvas id="chart" width="200" height="100" style="background:#ddd"></canvas><script>${bundle}</script>`;

const results: Record<string, unknown> = {};
const browser = await chromium.launch({ headless: true });
try {
  const tab = await browser.newPage({ viewport: { width: 1000, height: 800 } });
  const problems: string[] = [];
  tab.on("pageerror", (error: Error) => problems.push(error.message));
  await tab.setContent(page);
  await tab.waitForTimeout(400);
  const look = (things = false): Promise<Look> => tab.evaluate((all: boolean) => (window as unknown as { hands: Driver }).hands.look(undefined, { things: all }), things);
  const act = (step: unknown, text?: string) => tab.evaluate(([one, words]: [never, string | undefined]) => (window as unknown as { hands: Driver }).hands.act(one, words), [step, text]);
  const mark = (marks: unknown) => tab.evaluate((all: never) => (window as unknown as { hands: Driver }).hands.annotate?.(all), marks);
  const settled = () => tab.waitForTimeout(120);
  const [board, budget] = [tab.frames()[1], tab.frames()[2]];
  const log = (frame: typeof board) => frame.evaluate(() => document.getElementById("log")?.textContent);
  const rings = (where: { evaluate(work: unknown): Promise<unknown> }) => where.evaluate(() => [...document.querySelectorAll<HTMLElement>("[data-mark]")].map((node) => ({ words: node.textContent, shown: node.style.visibility !== "hidden", top: Math.round(node.getBoundingClientRect().top), left: Math.round(node.getBoundingClientRect().left) })));

  const first = await look();
  const refOf = (seen: Look, label: string) => seen.controls.find((control) => control.label === label)?.ref ?? "";
  results.controls = first.controls.filter(({ ref }) => ref.includes(".")).map(({ ref, label }) => [ref, label]);
  results.callButtonHidden = !refOf(first, "Hang up");
  results.pressInView = [await act({ kind: "click", ref: refOf(first, "Refresh board") }), await log(board)];
  results.typeInView = [await act({ kind: "type", ref: refOf(first, "Filter board"), value: "their words" }, "late"), await log(board)];
  results.pressInViewInView = [await act({ kind: "click", ref: refOf(first, "Approve budget") }), await log(budget)];
  results.viewHeard = [await board.evaluate(() => (window as unknown as { heard: unknown }).heard), await budget.evaluate(() => (window as unknown as { heard: unknown }).heard)];

  const row = refOf(first, "Chat 2");
  const deep = refOf(first, "Open incident 7");
  results.marked = await mark([{ kind: "outline", ref: row, label: "This chat" }, { kind: "outline", ref: deep, label: "This one" }, { kind: "outline", ref: "e999", label: "gone" }]);
  await settled();
  const before = [await rings(tab), await rings(board)];
  await tab.evaluate(() => document.getElementById("list")?.scrollBy(0, 30));
  await board.evaluate(() => document.getElementById("pane")?.scrollBy(0, 40));
  await settled();
  results.marksFollow = { before, after: [await rings(tab), await rings(board)] };
  await tab.evaluate(() => document.getElementById("list")?.scrollBy(0, 400));
  await settled();
  results.scrolledAway = await rings(tab);
  await tab.evaluate(() => document.getElementById("list")?.scrollTo(0, 0));
  await settled();
  results.cameBack = await rings(tab);
  await mark([{ kind: "outline", ref: refOf(first, "New chat"), label: "Press here" }]);
  await settled();
  await tab.mouse.click(...((await tab.evaluate(() => { const box = document.getElementById("new")!.getBoundingClientRect(); return [box.left + 5, box.top + 5]; })) as [number, number]));
  results.pressableUnderMark = (await tab.title()) === "clicked";
  const chart = (await tab.evaluate(() => { const box = document.getElementById("chart")!.getBoundingClientRect(); return [(box.left + 50) / innerWidth, (box.top + 20) / innerHeight, (box.left + 90) / innerWidth, (box.top + 60) / innerHeight, box.left, box.top]; })) as number[];
  results.areaOnChart = [await mark([{ kind: "area", area: chart.slice(0, 4), label: "The dip" }]), (await settled(), await rings(tab)), chart.slice(4).map(Math.round)];

  const spots = (await tab.evaluate(() => { const box = document.querySelector("iframe")!.getBoundingClientRect(); return [box.left + 3, box.top + 3]; })) as [number, number];
  const inBudget = (await board.evaluate(() => { const box = document.querySelector("iframe")!.getBoundingClientRect(); return [box.left + 2, box.top + 2]; })) as [number, number];
  const para = (await budget.evaluate(() => { const box = document.getElementById("p")!.getBoundingClientRect(); return [box.left + 10, box.top + 5]; })) as [number, number];
  results.at = await tab.evaluate(([x, y]: [number, number]) => (window as unknown as { hands: Driver }).hands.at?.(x, y), [spots[0] + inBudget[0] + para[0], spots[1] + inBudget[1] + para[1]]);
  results.things = (await look(true)).things?.map(({ ref, role, label }) => [ref, role, label.slice(0, 40)]).slice(0, 6);

  const all = (await look(true)).things ?? [];
  const far = (label: string) => all.find((thing) => thing.label === label && thing.away)?.ref ?? "";
  results.away = [far("Chat 30"), far("Incident 1"), all.filter(({ away }) => away).length];
  results.scrolledTo = [];
  for (const [label, where] of [["Chat 30", tab], ["Incident 1", board]] as const) {
    await mark([{ kind: "outline", ref: far(label), label }]);
    await settled();
    (results.scrolledTo as unknown[]).push(await rings(where));
  }
  await tab.evaluate(() => document.getElementById("list")?.scrollTo(0, 0));

  await tab.evaluate(() => { (window as unknown as { person: number }).person = 0; (window as unknown as { hands: Driver }).hands.onPersonInput?.(() => { (window as unknown as { person: number }).person += 1; }); });
  await tab.mouse.click(spots[0] + 300, spots[1] + 60);
  await settled();
  results.personInView = (await tab.evaluate(() => (window as unknown as { person: number }).person)) > 0;

  results.unanswered = await tab.evaluate(async () => {
    const { postMessage } = MessagePort.prototype;
    MessagePort.prototype.postMessage = () => undefined;
    try {
      const seen = await (window as unknown as { hands: Driver }).hands.look();
      return [seen.text.slice(0, 80), seen.controls.some(({ ref }) => ref.includes(".")), seen.controls.some(({ label }) => label === "New chat")];
    } finally {
      MessagePort.prototype.postMessage = postMessage;
    }
  });

  const times: number[] = [];
  for (let count = 0; count < 20; count += 1) times.push(await tab.evaluate(async () => { const from = performance.now(); await (window as unknown as { hands: Driver }).hands.look(); return performance.now() - from; }));
  results.lookMs = [Math.min(...times), times.sort((a, b) => a - b)[10], Math.max(...times)].map((ms) => Math.round((ms ?? 0) * 10) / 10);

  await tab.evaluate(() => { const frame = document.querySelector("iframe")!; frame.srcdoc = frame.srcdoc.replace("Refresh board", "Reload board"); });
  await tab.waitForTimeout(400);
  results.oldRefAfterReload = await act({ kind: "click", ref: refOf(first, "Refresh board") });
  await look();
  const again = await look();
  results.newRefAfterReload = await act({ kind: "click", ref: refOf(again, "Reload board") });
  results.problems = problems;
} finally {
  await browser.close();
}
writeFileSync(`${out}/frames.json`, JSON.stringify(results, null, 1));
console.log(JSON.stringify(results));
