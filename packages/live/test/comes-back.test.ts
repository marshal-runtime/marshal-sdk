import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { LiveCall } from "../src/call.js";
import type { LiveSocket } from "../src/line.js";
import type { LiveEvent, LiveTicket } from "../src/wire.js";
import { afterWords } from "../src/words.js";

const flush = async () => {
  for (let turn = 0; turn < 20; turn += 1) await Promise.resolve();
};

/** A Duplex call with ears on stand-in sockets. `host.his`: what the host answers when it is asked whether added words may be the agent's voice coming back. */
async function call(t: TestContext, withAnswer = true) {
  t.mock.timers.enable({ apis: ["setInterval", "setTimeout", "Date"], now: 1_000_000 });
  const socketOf = (): LiveSocket => ({ readyState: 1, binaryType: "arraybuffer", onopen: null, onmessage: null, onclose: null, onerror: null, send() {}, close() {} });
  const [voice, ears] = [socketOf(), socketOf()];
  const real = globalThis.WebSocket;
  globalThis.WebSocket = function () {
    return ears;
  } as unknown as typeof WebSocket;
  const host = { his: false };
  const echoes = new Set<string>();
  const heard: LiveEvent[] = [];
  const base = { model: "m", socketUrl: "wss://line.test", token: "t", inputRate: 16_000, outputRate: 24_000 } as const;
  const ticket: LiveTicket = { ...base, protocol: "interactions", interactionId: "i", ears: { ...base, protocol: "ears" } };
  const live = new LiveCall({
    ticket: async () => ticket,
    audio: () => ({ start: async () => {}, play() {}, flush() {}, stop() {} }),
    socket: () => voice,
    reopen: false,
    tools: {},
    onEvent: (event, from) => {
      if (from !== "ears") return;
      heard.push(event);
      if (event.type === "transcript") echoes[host.his ? "add" : "delete"](event.id);
    },
    ...(withAnswer ? { comesBack: () => host.his, isEcho: (id: string) => echoes.has(id) } : {}),
  });
  t.after(() => {
    live.end();
    globalThis.WebSocket = real;
  });
  const tell = (socket: LiveSocket, message: object) => socket.onmessage?.({ data: JSON.stringify(message) } as MessageEvent);
  const started = live.start();
  await flush();
  voice.onopen?.({} as Event);
  tell(voice, { event_type: "interaction.connected" });
  await started;
  await flush();
  ears.onopen?.({} as Event);
  tell(ears, { setupComplete: {} });
  await flush();
  return {
    host,
    heard,
    agent(id: string, text: string) {
      tell(voice, { event_type: "output.transcript.start", transcript_id: id, source: "model" });
      tell(voice, { event_type: "output.transcript.delta", transcript_id: id, text });
    },
    /** More of the words of the transcript under way. */
    goesOn: (id: string, text: string) => tell(voice, { event_type: "output.transcript.delta", transcript_id: id, text }),
    person: (text: string) => tell(ears, { serverContent: { interimInputTranscription: { text } } }),
    over: () => tell(ears, { serverContent: { inputTranscription: { text: "x" } } }),
    lines: () => live.getState().lines.map(({ who, text }) => [who, text]),
  };
}

const HERS = "What does this page do?";
const HIS = "Shall I press Place order?";

test("the agent's voice that comes back in a stretch still open stands in a line of its own after the agent's, however the stretch is read anew", async (t) => {
  const { host, heard, agent, person, over, lines } = await call(t);
  person(HERS);
  agent("m1", HIS);
  host.his = true;
  person(`${HERS} Shall I`);
  person("What does the page do? Shall I press Place order?");
  over();
  assert.deepEqual(lines(), [["person", HERS], ["agent", HIS], ["person", HIS]]);
  // The person's own part is over where the agent's begins, so whoever acts on finished words has theirs alone.
  const finished = heard.flatMap((event) => (event.type === "transcript" && !event.interim ? [event.text] : []));
  assert.deepEqual(finished, [HERS, HIS]);
  assert.equal(new Set(heard.map((event) => ("id" in event ? event.id : ""))).size, 2);
});

test("an agent that is heard back word by word keeps its reply in one line, with one line of echo after it, whether the echo runs on in the person's stretch or not", async (t) => {
  const said = ["There", " are", " none.", " Shall", " I", " press", " Add", " a", " lantern?"];
  for (const inTheirs of [true, false]) {
    const { host, agent, goesOn, person, over, lines } = await call(t);
    person(HERS);
    if (!inTheirs) over();
    agent("m1", said[0]!);
    host.his = true;
    for (let at = 1; at < said.length; at += 1) {
      person((inTheirs ? HERS + " " : "") + said.slice(0, at).join(""));
      goesOn("m1", said[at]!);
    }
    person((inTheirs ? HERS + " " : "") + said.join(""));
    over();
    assert.deepEqual(lines(), [["person", HERS], ["agent", said.join("")], ["person", said.join("")]]);
    // The next thing it says stands after that, and so does what comes back of it.
    agent("m2", "Or not?");
    person("Or not?");
    assert.deepEqual(lines().slice(3), [["agent", "Or not?"], ["person", "Or not?"]]);
    t.mock.timers.reset();
  }
});

test("the person's own words still break the agent's line off", async (t) => {
  const { host, agent, goesOn, person, lines } = await call(t);
  agent("m1", "It places");
  host.his = false;
  person("No, wait");
  goesOn("m1", " the order.");
  assert.deepEqual(lines(), [["agent", "It places"], ["person", "No, wait"], ["agent", "the order."]]);
});

test("before the agent's line is there it is a stretch of its own in the person's line", async (t) => {
  const { host, heard, person, over, lines } = await call(t);
  person(HERS);
  host.his = true;
  person(`${HERS} ${HIS}`);
  over();
  assert.deepEqual(lines(), [["person", `${HERS} ${HIS}`]]);
  assert.deepEqual(heard.flatMap((event) => (event.type === "transcript" && !event.interim ? [event.text] : [])), [HERS, HIS]);
});

test("a second line of the agent's that comes back is a line of its own too", async (t) => {
  const { host, agent, person, lines } = await call(t);
  person(HERS);
  agent("m1", "It places the order.");
  host.his = true;
  person(`${HERS} It places the order.`);
  host.his = false;
  person(`${HERS} It places the order. Okay.`);
  agent("m2", HIS);
  host.his = true;
  person(`${HERS} It places the order. Okay. ${HIS}`);
  assert.deepEqual(lines(), [["person", HERS], ["agent", "It places the order."], ["person", "It places the order. Okay."], ["agent", HIS], ["person", HIS]]);
});

test("a person who goes on while the agent begins keeps their sentence whole, and so does every stretch of a host that does not say", async (t) => {
  for (const withAnswer of [true, false]) {
    const { agent, person, over, lines, heard } = await call(t, withAnswer);
    person("Press Place");
    agent("m1", "Sure");
    person("Press Place order now");
    over();
    assert.deepEqual(lines(), [["person", "Press Place order now"], ["agent", "Sure"]]);
    assert.equal(new Set(heard.map((event) => ("id" in event ? event.id : ""))).size, 1);
    t.mock.timers.reset();
  }
});

test("words read anew are no new words", async (t) => {
  const { host, agent, person, lines } = await call(t);
  person("It is ten per cent");
  agent("m1", "Yes");
  host.his = true;
  person("It is ten percent");
  assert.deepEqual(lines(), [["person", "It is ten percent"], ["agent", "Yes"]]);
});

test("what a text says after an earlier reading of its beginning", () => {
  assert.equal(afterWords("What does this page do", "What does this page do? Shall I press it?"), "Shall I press it?");
  assert.equal(afterWords("in the old town has opened doors again", "in the old town has opened its doors again. Press it."), "Press it.");
  assert.equal(afterWords("この ページ", "このページは何ですか"), "は何ですか");
  assert.equal(afterWords("Press it", "Press it."), "");
});
