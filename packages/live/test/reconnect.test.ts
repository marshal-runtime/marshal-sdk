import assert from "node:assert/strict";
import { mock, test, type TestContext } from "node:test";
import { flush, sound, start, type Message } from "./stand-in.js";

const called = (id: string, name = "look_up"): Message => ({ event_type: "function_call", call_id: id, name, arguments: {} });
const answers = (sent: readonly Message[]) => sent.filter((message) => message.event_type === "function_result").map(({ call_id, result }) => [call_id, result]);
/** The call's own waits between two tries, not the test's. */
const ownWaits = { retryDelay: undefined as never };
/** What a page says of its network. */
function network(t: TestContext) {
  let online: (() => void) | undefined;
  const page = { addEventListener: (_: string, listener: () => void) => void (online = listener), removeEventListener: () => {} };
  for (const [name, value] of Object.entries(page)) Object.defineProperty(globalThis, name, { value, configurable: true });
  t.after(() => {
    for (const name of Object.keys(page)) Reflect.deleteProperty(globalThis, name);
  });
  return { back: () => (online?.(), flush()) };
}
/** Time goes by in which no line can be opened. */
async function unreachable(ms: number, newest: () => { readyState: number; drop(code: number): Promise<void> }) {
  for (let at = 0; at < ms; at += 250) {
    if (newest().readyState !== 3) await newest().drop(1006);
    mock.timers.tick(250);
    await flush();
  }
}

test("twenty seconds without a network do not end the call: it goes back to the same conversation", async (t) => {
  const { asked, call, line, lines } = await start(t, ownWaits);
  await unreachable(20_000, () => line(lines() - 1));
  assert.equal(call.getState().phase, "reconnecting");
  mock.timers.tick(4_000);
  await flush();
  await line(lines() - 1).open();
  assert.equal(call.getState().phase, "live");
  assert.equal(asked.length, 1, "no second ticket");
  assert.equal(line(lines() - 1).sent[0]?.id, "i1");
});

test("a network that is back is used at once", async (t) => {
  const { back } = network(t);
  const { line, lines } = await start(t, ownWaits);
  await unreachable(10_000, () => line(lines() - 1));
  if (line(lines() - 1).readyState !== 3) await line(lines() - 1).drop(1006);
  const before = lines();
  await back();
  assert.equal(lines(), before + 1);
});

test("a conversation Google has let go of is not tried for ever", async (t) => {
  const { asked, line, lines } = await start(t, ownWaits);
  await unreachable(56_000, () => line(lines() - 1));
  assert.ok(asked.length >= 2, String(asked.length));
});

test("without a network the tries for a new conversation are not used up", async (t) => {
  const { back } = network(t);
  let reachable = true;
  const ticket = { protocol: "bidi", model: "m", socketUrl: "wss://line.test/live", token: "t", inputRate: 16_000, outputRate: 24_000 } as const;
  const { call, line, lines } = await start(
    t,
    {
      ...ownWaits,
      ticket: async () => {
        if (!reachable) throw new Error("offline");
        return ticket;
      },
    },
    "bidi",
  );
  const was = Object.getOwnPropertyDescriptor(navigator, "onLine");
  Object.defineProperty(navigator, "onLine", { value: false, configurable: true });
  t.after(() => (was ? Object.defineProperty(navigator, "onLine", was) : Reflect.deleteProperty(navigator, "onLine")));
  reachable = false;
  await line(0).drop(1006);
  for (let at = 0; at < 20_000; at += 500) {
    mock.timers.tick(500);
    await flush();
  }
  assert.equal(call.getState().phase, "reconnecting");
  reachable = true;
  await back();
  await line(lines() - 1).open({ setupComplete: {} });
  assert.equal(call.getState().phase, "live");
});

test("a new conversation is told what the tools of the old one brought, and those that run go on", async (t) => {
  const notes: string[] = [];
  const finish = new Map<string, (result: Record<string, unknown>) => void>();
  const signals: AbortSignal[] = [];
  const tool = (name: string) => ({
    parallel: true,
    run: (_args: Record<string, unknown>, { signal }: { signal: AbortSignal }) => {
      signals.push(signal);
      return new Promise<Record<string, unknown>>((resolve) => void finish.set(name, resolve));
    },
  });
  const { asked, line } = await start(t, { drawNote: (words) => (notes.push(words), null), tools: { order: tool("order"), search: tool("search") } });
  line(0).receive(called("c1", "order"));
  line(0).receive(called("c2", "search"));
  await flush();
  await line(0).drop(1006);
  finish.get("order")?.({ ok: true, ordered: 7 });
  await flush();
  for (const index of [1, 2, 3]) {
    line(index).onopen?.({} as Event);
    await line(index).drop(1008);
  }
  assert.equal(asked.length, 2);
  await line(4).open();
  assert.deepEqual(signals.map(({ aborted }) => aborted), [false, false]);
  assert.ok(notes.includes('order is done: {"ok":true,"ordered":7}'), notes.join(" | "));
  assert.ok(notes.some((words) => words.includes("Still at work from before, do not start it again: search")), notes.join(" | "));
  finish.get("search")?.({ ok: true, found: 3 });
  await flush();
  assert.ok(notes.includes('search is done: {"ok":true,"found":3}'), notes.join(" | "));
  assert.deepEqual(answers(line(4).sent), [], "the new conversation never made these calls");
});

test("an answer sent into a line that was already dead is given again, once", async (t) => {
  const { line } = await start(t, { tools: { look_up: { run: async () => ({ ok: true, found: 7 }) } } });
  line(0).receive(called("c1"));
  await flush();
  assert.equal(answers(line(0).sent).length, 1);
  // Nothing comes any more; the line says so only much later.
  mock.timers.tick(20_000);
  await line(0).drop(1006);
  await line(1).open();
  assert.deepEqual(answers(line(1).sent), [["c1", { ok: true, found: 7 }]]);
});

test("an answer that arrived is not given again", async (t) => {
  const { line } = await start(t, { tools: { look_up: { run: async () => ({ ok: true }) } } });
  line(0).receive(called("c1"));
  await flush();
  mock.timers.tick(3_000);
  line(0).receive(sound(4_000));
  await line(0).drop(1006);
  await line(1).open();
  assert.deepEqual(answers(line(1).sent), []);
});

test("news and typed words that went into a dying line are told on the next, and quiet context is kept too", async (t) => {
  const drawn: string[] = [];
  const { call, line } = await start(t, { drawNote: (words) => (drawn.push(words), "card") });
  const wait = async (ms: number) => {
    for (let at = 0; at < ms; at += 100) {
      mock.timers.tick(100);
      await flush();
    }
  };
  const times = (words: string) => drawn.filter((each) => each.includes(words)).length;
  call.type("Make it blue");
  await flush();
  call.tellWhenQuiet("The build is green");
  while (!times("The build is green")) await wait(100);
  await line(0).drop(1006);
  call.tell("They opened the settings", { turn: false });
  await line(1).open();
  await wait(60_000);
  assert.deepEqual(["Make it blue", "The build is green", "They opened the settings"].map(times), [2, 2, 1]);
  assert.ok(line(1).types().includes("input.video.append"));
});

test("when Google ends the conversation its last words are heard first", async (t) => {
  const { call, device, line, lines, played } = await start(t);
  for (let count = 0; count < 50; count += 1) line(0).receive(sound(4_000));
  line(0).receive({ event_type: "interaction.completed" });
  await line(0).drop();
  assert.equal(call.getState().phase, "live");
  for (let at = 0; at < 1_900; at += 20) mock.timers.tick(20);
  assert.equal(call.getState().phase, "live");
  assert.equal(played.length, 50);
  for (let at = 0; at < 400; at += 20) mock.timers.tick(20);
  assert.equal(call.getState().phase, "ended");
  assert.equal(device.stopped, 1);
  assert.equal(lines(), 1);
});
