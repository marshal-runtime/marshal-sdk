import assert from "node:assert/strict";
import { mock, test } from "node:test";

import { LiveCall, type CallAudio, type LiveCallOptions } from "../src/call.js";
import type { LiveSocket } from "../src/line.js";
import { newsMayGo } from "../src/moments.js";
import type { LiveTicket } from "../src/wire.js";

type Message = Record<string, any>;

/** A call on a socket the test answers for, with the clock in the test's hands. */
async function startCall(protocol: "bidi" | "interactions", options: Partial<LiveCallOptions> = {}, audio: Partial<CallAudio> = {}) {
  mock.timers.enable({ apis: ["setTimeout", "setInterval", "Date"], now: 1_000_000 });
  const sent: Message[] = [];
  const notes: string[] = [];
  const socket: LiveSocket = {
    readyState: 1,
    binaryType: "arraybuffer",
    onopen: null,
    onmessage: null,
    onclose: null,
    onerror: null,
    send: (data) => void sent.push(JSON.parse(data)),
    close: () => {},
  };
  const receive = (message: Message) => socket.onmessage?.({ data: JSON.stringify(message) } as MessageEvent);
  let mic: (pcm: Int16Array) => void = () => {};
  const ticket: LiveTicket = { protocol, model: "model", socketUrl: "wss://line.test", token: "t", interactionId: "i", inputRate: 16_000, outputRate: 24_000 };
  const call = new LiveCall({ ticket: async () => ticket, audio: () => ({ start: async (onBlock) => void (mic = onBlock), play: () => {}, flush: () => {}, stop: () => {}, ...audio }), socket: () => socket, reopen: false, drawNote: (words) => (notes.push(words), null), ...options });
  const started = call.start();
  await flush();
  socket.onopen?.({} as Event);
  receive(protocol === "bidi" ? { setupComplete: {} } : { event_type: "interaction.connected" });
  await started;
  assert.equal(call.getState().phase, "live");
  sent.length = 0;
  return {
    call,
    receive,
    /** What the agent was told: in words on Bidi, on a card on Duplex. */
    told: () => [...sent.flatMap((message) => message.clientContent?.turns?.[0]?.parts?.[0]?.text ?? []), ...notes] as string[],
    answers: () => sent.filter((message) => message.toolResponse || message.event_type === "function_result"),
    pictures: () => sent.filter((message) => message.event_type === "input.video.append"),
    pass: (ms: number) => mock.timers.tick(ms),
    /** The microphone for this long: they speak, in syllables, or a sound without a break in it. */
    mic: (ms: number, speaks = true) => {
      for (let at = 0; at < ms; at += 40) {
        const level = speaks && at % 240 < 160 ? 6_000 : 40;
        mic(Int16Array.from({ length: 640 }, (_, sample) => (sample % 8 < 4 ? level : -level)));
        mock.timers.tick(40);
      }
    },
    interrupted: () => receive({ serverContent: { interrupted: true } }),
    heard: (text: string) => receive({ serverContent: { inputTranscription: { text } } }),
    voice: () => receive({ serverContent: { modelTurn: { parts: [{ inlineData: { data: loud } }] } } }),
    turnOver: () => receive({ serverContent: { turnComplete: true } }),
    drop: async (meanwhile?: () => Promise<void>) => {
      socket.onclose?.({ code: 1006, reason: "" } as CloseEvent);
      await flush();
      await meanwhile?.();
      socket.onopen?.({} as Event);
      receive(protocol === "bidi" ? { setupComplete: {} } : { event_type: "interaction.connected" });
      await flush();
    },
    done: () => {
      call.end();
      mock.timers.reset();
    },
  };
}
const loud = Buffer.from(new Int16Array(960).fill(9_000).buffer).toString("base64");
const flush = async () => {
  for (let turn = 0; turn < 20; turn += 1) await Promise.resolve();
};

test("news waits longer after the agent's own turn than after the person's words", () => {
  const at = { now: 100_000, agentTurn: false, personTurn: false, unanswered: false, since: 99_000 };
  assert.equal(newsMayGo({ ...at, agentAt: 96_000, personAt: 90_000 }), false);
  assert.equal(newsMayGo({ ...at, agentAt: 92_000, personAt: 90_000 }), true);
  assert.equal(newsMayGo({ ...at, agentAt: 90_000, personAt: 97_000 }), true);
  assert.equal(newsMayGo({ ...at, agentAt: 92_000, personAt: 90_000, personTurn: true }), false);
});

test("news that comes while the agent talks is told as one, 8 s after its turn", async () => {
  const it = await startCall("bidi", { newsWords: (news) => `NEWS ${news.join(" + ")}` });
  it.voice();
  assert.equal(it.call.tellWhenQuiet("the report is ready"), true);
  it.call.tellWhenQuiet("a file came");
  it.pass(4_000);
  assert.deepEqual(it.told(), [], "its turn is still open");
  it.turnOver();
  it.pass(3_000);
  assert.deepEqual(it.told(), [], "the floor is the person's");
  it.pass(6_000);
  assert.deepEqual(it.told(), ["NEWS the report is ready + a file came"]);
  it.done();
});

test("news waits for the answer to what the person said, and never past 90 s", async () => {
  const it = await startCall("bidi");
  it.heard("What sold best?");
  it.call.tellWhenQuiet("one");
  it.pass(10_000);
  assert.deepEqual(it.told(), [], "their question waits on the agent");
  it.voice();
  it.turnOver();
  it.pass(8_800);
  assert.deepEqual(it.told(), ["one"]);
  // A turn that never closes.
  it.voice();
  it.call.tellWhenQuiet("two");
  it.pass(89_000);
  assert.deepEqual(it.told(), ["one"]);
  it.pass(2_000);
  assert.deepEqual(it.told(), ["one", "two"]);
  it.done();
});

test("news waits while the voice still plays and while the person is asked something", async () => {
  let playing = true;
  let asked = true;
  const it = await startCall("bidi", { personAsked: () => asked }, { playing: () => playing });
  it.call.tellWhenQuiet("news");
  it.pass(20_000);
  assert.deepEqual(it.told(), []);
  playing = false;
  it.pass(20_000);
  assert.deepEqual(it.told(), [], "the question on the screen is open");
  asked = false;
  it.pass(400);
  assert.deepEqual(it.told(), ["news"]);
  it.done();
});

test("a line that goes quiet is told once, until the person speaks again", async () => {
  const quiet: unknown[] = [];
  const it = await startCall("bidi", {
    onQuietLine: (line) => {
      quiet.push(line);
      return "QUIET";
    },
  });
  it.voice();
  it.pass(8_400);
  assert.deepEqual(quiet, [{ seconds: 8, last: "agent" }]);
  it.pass(30_000);
  assert.deepEqual(it.told(), ["QUIET"]);
  it.heard("Hello?");
  it.pass(8_400);
  assert.deepEqual(quiet.slice(1), [{ seconds: 8, last: "person" }]);
  it.done();
});

test("news that waits for an answer does not keep the agent from being told that they wait for one", async () => {
  const it = await startCall("bidi", { personAsked: () => true, onQuietLine: ({ last }) => `QUIET ${last}` });
  it.heard("What sold best?");
  it.call.tellWhenQuiet("news");
  it.pass(7_000);
  assert.deepEqual(it.told(), []);
  it.pass(1_600);
  assert.deepEqual(it.told(), ["QUIET person"]);
  it.pass(30_000);
  assert.deepEqual(it.told(), ["QUIET person"]);
  it.done();
});

test("on Bidi a tool's answer waits for the sentence, not for a turn that never closes", async () => {
  const it = await startCall("bidi", { otherTool: async () => ({ ok: true }) });
  it.voice();
  it.receive({ toolCall: { functionCalls: [{ id: "1", name: "look", args: {} }] } });
  await flush();
  assert.equal(it.answers().length, 0, "mid-sentence");
  it.pass(1_300);
  assert.equal(it.answers().length, 1);
  it.done();
});

test("on Duplex a tool's answer goes at once", async () => {
  const it = await startCall("interactions", { otherTool: async () => ({ ok: true }) });
  it.receive({ event_type: "output.audio.append", data: loud });
  it.receive({ event_type: "function_call", call_id: "1", name: "look", arguments: {} });
  await flush();
  assert.equal(it.answers().length, 1);
  it.done();
});

test("news waits for the answer to what the person tapped", async () => {
  const it = await startCall("bidi");
  it.call.tell("[tapped] Not now", { person: true });
  it.call.tellWhenQuiet("news");
  it.pass(10_000);
  assert.deepEqual(it.told(), ["[tapped] Not now"]);
  it.voice();
  it.turnOver();
  it.pass(8_800);
  assert.deepEqual(it.told(), ["[tapped] Not now", "news"]);
  it.done();
});

test("news that is there as the call opens waits for the agent's opening", async () => {
  const it = await startCall("bidi");
  it.call.tellWhenQuiet("news");
  it.pass(6_000);
  assert.deepEqual(it.told(), [], "it has not opened the call yet");
  it.voice();
  it.turnOver();
  it.pass(7_000);
  assert.deepEqual(it.told(), []);
  it.pass(1_800);
  assert.deepEqual(it.told(), ["news"]);
  it.done();
});

test("on Bidi the answers of tools that run in turn go together, once the last is done", async () => {
  const done: (() => void)[] = [];
  const it = await startCall("bidi", { otherTool: () => new Promise((resolve) => done.push(() => resolve({ ok: true }))) });
  it.receive({ toolCall: { functionCalls: [{ id: "1", name: "write", args: {} }] } });
  it.receive({ toolCall: { functionCalls: [{ id: "2", name: "press", args: {} }] } });
  await flush();
  done[0]?.();
  await flush();
  it.pass(9_000);
  assert.equal(it.answers().length, 0, "the press is still being made");
  done[1]?.();
  await flush();
  assert.deepEqual(it.answers().map((message) => message.toolResponse.functionResponses.map(({ id }: Message) => id)), [["1", "2"]]);
  it.done();
});

test("on Duplex a slow tool is answered as started, holds the next one and the news, and is told when it is done", async () => {
  const ran: string[] = [];
  const notes: string[] = [];
  let finish = () => {};
  const it = await startCall("interactions", {
    slowAfterMs: () => 3_000,
    lateWords: (tool, result) => `LATE ${tool} ${result.found}`,
    drawNote: (words) => (notes.push(words), null),
    otherTool: (name) => {
      ran.push(name);
      return name === "browse" ? new Promise((resolve) => (finish = () => resolve({ ok: true, found: 3 }))) : Promise.resolve({ ok: true });
    },
  });
  it.receive({ event_type: "function_call", call_id: "1", name: "browse", arguments: {} });
  it.receive({ event_type: "function_call", call_id: "2", name: "save", arguments: {} });
  await flush();
  it.pass(2_900);
  assert.equal(it.answers().length, 0);
  it.pass(200);
  assert.equal(it.answers().length, 2);
  assert.match(JSON.stringify(it.answers()[0]), /started/);
  it.call.tellWhenQuiet("news");
  it.pass(20_000);
  assert.deepEqual([ran, notes], [["browse"], []], "the tool still works");
  finish();
  await flush();
  assert.deepEqual(ran, ["browse", "save"]);
  assert.equal(notes[0], "LATE browse 3");
  it.done();
});

for (const protocol of ["bidi", "interactions"] as const)
  test(`what a tool did is told to the line that took over, and does not hold back that line's own tools (${protocol})`, async () => {
    const ran: string[] = [];
    let finish = () => {};
    const it = await startCall(protocol, {
      reopen: true,
      slowAfterMs: () => 3_000,
      lateWords: (tool, result) => `LATE ${tool} ${result.pressed}`,
      otherTool: (name) => {
        ran.push(name);
        return name === "press" ? new Promise((resolve) => (finish = () => resolve({ ok: true, pressed: "Pause" }))) : Promise.resolve({ ok: true });
      },
    });
    const asks = (id: string, name: string) => it.receive(protocol === "bidi" ? { toolCall: { functionCalls: [{ id, name, args: {} }] } } : { event_type: "function_call", call_id: id, name, arguments: {} });
    asks("1", "press");
    await flush();
    it.pass(4_000);
    await it.drop();
    asks("2", "look");
    await flush();
    assert.deepEqual(ran, ["press", "look"]);
    assert.deepEqual(it.told(), []);
    finish();
    await flush();
    assert.deepEqual(it.told(), ["LATE press Pause"]);
    it.done();
  });

test("what a tool did while no line was open is told once the next one is", async () => {
  let finish = () => {};
  const it = await startCall("interactions", { reopen: true, lateWords: (tool) => `LATE ${tool}`, otherTool: () => new Promise((resolve) => (finish = () => resolve({ ok: true }))) });
  it.receive({ event_type: "function_call", call_id: "1", name: "press", arguments: {} });
  await flush();
  await it.drop(async () => {
    finish();
    await flush();
    assert.deepEqual(it.told(), []);
  });
  assert.deepEqual(it.told(), ["LATE press"]);
  it.done();
});

test("a Duplex line is quiet after 20 s, not 8", async () => {
  const notes: string[] = [];
  const it = await startCall("interactions", { onQuietLine: () => "QUIET", drawNote: (words) => (notes.push(words), null) });
  it.pass(19_000);
  assert.deepEqual(notes, []);
  it.pass(1_600);
  assert.deepEqual(notes, ["QUIET"]);
  it.done();
});

test("news a dropped line cut off comes first on the next line, and news that was told does not come again", async () => {
  const it = await startCall("bidi", { reopen: true });
  it.voice();
  it.turnOver();
  it.call.tellWhenQuiet("news");
  it.pass(8_400);
  assert.deepEqual(it.told(), ["news"]);
  it.voice();
  await it.drop();
  assert.deepEqual(it.told(), ["news", "news"]);
  it.pass(400);
  // A turn closed in the middle of the sentence that tells it.
  it.voice();
  it.turnOver();
  await it.drop();
  assert.deepEqual(it.told(), ["news", "news", "news"]);
  it.pass(400);
  it.voice();
  it.turnOver();
  it.pass(1_600);
  await it.drop();
  it.voice();
  it.turnOver();
  it.pass(20_000);
  assert.deepEqual(it.told(), ["news", "news", "news"]);
  it.done();
});

test("news a dropped line cut off waits while the person's own words are unanswered", async () => {
  const it = await startCall("bidi", { reopen: true });
  it.voice();
  it.turnOver();
  it.call.tellWhenQuiet("news");
  it.pass(8_400);
  it.voice();
  it.heard("Wait, what about the order?");
  await it.drop();
  assert.deepEqual(it.told(), ["news"]);
  it.voice();
  it.turnOver();
  it.pass(8_800);
  assert.deepEqual(it.told(), ["news", "news"]);
  it.done();
});

test("news never starts while the person talks, however long it has waited", async () => {
  const it = await startCall("bidi");
  it.call.tellWhenQuiet("news");
  for (let second = 0; second < 120; second += 2) {
    it.heard("and then ");
    it.pass(2_000);
  }
  assert.deepEqual(it.told(), []);
  it.pass(10_000);
  assert.deepEqual(it.told(), [], "nor while they wait for the answer");
  it.voice();
  it.pass(1_000);
  it.turnOver();
  it.pass(3_000);
  assert.deepEqual(it.told(), ["news"]);
  it.done();
});

// A real call, 2026-12-23: news went out as they asked something, and was told in place of the answer.
for (const protocol of ["bidi", "interactions"] as const)
  test(`news waits from the first sound of a question until it is answered, though its words come after it (${protocol})`, async () => {
    const it = await startCall(protocol);
    const voice = () => (protocol === "bidi" ? it.voice() : it.receive({ event_type: "output.audio.append", data: loud }));
    const over = () => (protocol === "bidi" ? it.turnOver() : it.receive({ event_type: "interaction.status_update", status: "idle" }));
    const words = (text: string) => {
      if (protocol === "bidi") return it.heard(text);
      it.receive({ event_type: "output.transcript.start", transcript_id: "q", source: "user" });
      it.receive({ event_type: "output.transcript.delta", transcript_id: "q", text });
    };
    const silent = () => protocol === "interactions" && it.receive({ event_type: "output.audio.append", data: Buffer.alloc(1_920).toString("base64") });
    voice();
    over();
    it.mic(1_000, false);
    silent();
    it.mic(6_500, false);
    it.call.tellWhenQuiet("news");
    it.mic(5_000);
    assert.deepEqual(it.told(), [], "they are asking");
    it.mic(1_000, false);
    words("What sold best yesterday?");
    silent();
    over();
    it.mic(8_000, false);
    assert.deepEqual(it.told(), [], "a silent piece, or a turn that only closes, is no answer");
    it.done();
  });

test("news that waited past both limits still waits for the answer", async () => {
  const it = await startCall("bidi");
  it.voice();
  it.call.tellWhenQuiet("news");
  for (let second = 0; second < 94; second += 2) {
    it.mic(2_000);
    it.heard("and then ");
  }
  it.turnOver();
  it.heard("What sold best?");
  it.mic(6_000, false);
  assert.deepEqual(it.told(), []);
  it.voice();
  it.mic(1_000, false);
  it.turnOver();
  it.mic(3_000, false);
  assert.deepEqual(it.told(), ["news"]);
  it.done();
});

test("the end of a turn they cut off is no answer to what they said into it", async () => {
  const it = await startCall("bidi");
  it.voice();
  it.pass(400);
  it.heard("Wait, what about the order?");
  it.interrupted();
  it.turnOver();
  it.call.tellWhenQuiet("news");
  it.pass(12_000);
  assert.deepEqual(it.told(), []);
  it.voice();
  it.turnOver();
  it.pass(8_800);
  assert.deepEqual(it.told(), ["news"]);
  it.done();
});

test("news waits while a tool works on what they asked, however long", async () => {
  let ready: (result: Record<string, unknown>) => void = () => {};
  const it = await startCall("bidi", { otherTool: () => new Promise((resolve) => void (ready = resolve)) });
  it.heard("What sold best?");
  it.receive({ toolCall: { functionCalls: [{ id: "1", name: "look", args: {} }] } });
  it.call.tellWhenQuiet("news");
  await flush();
  it.pass(100_000);
  assert.deepEqual(it.told(), []);
  ready({ ok: true });
  await flush();
  it.voice();
  it.turnOver();
  it.pass(8_800);
  assert.deepEqual(it.told(), ["news"]);
  it.done();
});

test("a sound with no words does not keep news for ever", async () => {
  const it = await startCall("bidi");
  it.voice();
  it.turnOver();
  it.call.tellWhenQuiet("news");
  it.mic(18_000);
  assert.deepEqual(it.told(), []);
  it.mic(12_000);
  assert.deepEqual(it.told(), ["news"]);
  it.done();
});

test("a quiet line is the person's once the agent has finished; it is told only when it owes a turn", async () => {
  const it = await startCall("bidi", { onQuietLine: ({ last }) => `QUIET ${last}`, otherTool: async () => ({ ok: true }) });
  it.pass(400);
  it.voice();
  it.pass(400);
  it.turnOver();
  it.pass(40_000);
  assert.deepEqual(it.told(), [], "it finished what it said");
  // A tool called inside a sentence cuts it off, and the turn closes all the same.
  it.voice();
  it.receive({ toolCall: { functionCalls: [{ id: "1", name: "look", args: {} }] } });
  await flush();
  it.pass(1_300);
  it.turnOver();
  it.pass(8_400);
  assert.deepEqual(it.told(), ["QUIET agent"]);
  it.voice();
  it.pass(400);
  it.turnOver();
  it.heard("And the ads?");
  it.pass(8_400);
  assert.deepEqual(it.told(), ["QUIET agent", "QUIET person"]);
  it.done();
});

/** The agent on either line: a piece of the voice, a piece without a sound (a while after the last sound, the line takes it as quiet), and the end of the turn. */
const voiceOf = (it: Awaited<ReturnType<typeof startCall>>, protocol: "bidi" | "interactions") => {
  const piece = (data: string) => it.receive(protocol === "bidi" ? { serverContent: { modelTurn: { parts: [{ inlineData: { data } }] } } } : { event_type: "output.audio.append", data });
  return {
    voice: () => piece(loud),
    gap: () => piece(Buffer.alloc(1_920).toString("base64")),
    over: () => (protocol === "bidi" ? it.turnOver() : it.receive({ event_type: "interaction.status_update", status: "idle" })),
  };
};

// A quiet piece between two words is reported as the voice falling quiet.
for (const protocol of ["bidi", "interactions"] as const)
  test(`news waits until the answer has been said, whatever gaps are in it (${protocol})`, async () => {
    const it = await startCall(protocol);
    const { voice, gap, over } = voiceOf(it, protocol);
    voice();
    over();
    it.pass(6_000);
    it.call.tellWhenQuiet("news");
    it.call.tell("What do you see?", { person: true });
    const before = it.told().length;
    it.pass(800);
    for (let piece = 0; piece < 6; piece += 1) {
      voice();
      it.pass(800);
      gap();
      it.pass(200);
    }
    assert.equal(it.told().length, before, "in the middle of his answer");
    over();
    it.pass(6_000);
    assert.equal(it.told().length, before, "the floor is the person's");
    it.pass(2_000);
    assert.equal(it.told().at(-1), "news");
    it.done();
  });

// The panel on staging, 2026-12-23: news that had waited 90 s went into the middle of his answer and cut it off.
for (const protocol of ["bidi", "interactions"] as const)
  test(`news that waited past every limit still does not go into a sentence (${protocol})`, async () => {
    const it = await startCall(protocol);
    const { voice, gap, over } = voiceOf(it, protocol);
    voice();
    it.call.tellWhenQuiet("news");
    for (let second = 0; second < 100; second += 1) {
      voice();
      it.pass(800);
      gap();
      it.pass(200);
    }
    assert.deepEqual(it.told(), []);
    over();
    it.pass(1_600);
    assert.deepEqual(it.told(), ["news"]);
    it.done();
  });

/** A call whose lines are each a socket of their own, the microphone at work all along. */
async function movingCall(protocol: "bidi" | "interactions", options: Partial<LiveCallOptions> = {}) {
  mock.timers.enable({ apis: ["setTimeout", "setInterval", "Date"], now: 1_000_000 });
  const lines: { socket: LiveSocket; sent: Message[]; closed: boolean }[] = [];
  const asked: { carry: string[]; atPause: boolean }[] = [];
  const flushed: number[] = [];
  let mic: (pcm: Int16Array) => void = () => {};
  const ticket: LiveTicket = { protocol, model: "model", socketUrl: "wss://line.test", token: "t", interactionId: "i", inputRate: 16_000, outputRate: 24_000 };
  const call = new LiveCall({
    ticket: async (carry, how) => (asked.push({ carry: (carry ?? []).map(({ text }) => text), atPause: how?.atPause === true }), ticket),
    audio: () => ({ start: async (onBlock) => void (mic = onBlock), play: () => {}, flush: () => void flushed.push(Date.now()), stop: () => {} }),
    socket: () => {
      const line = { sent: [] as Message[], closed: false } as (typeof lines)[number];
      line.socket = { readyState: 1, binaryType: "arraybuffer", onopen: null, onmessage: null, onclose: null, onerror: null, send: (data) => void line.sent.push(JSON.parse(data)), close: () => void (line.closed = true) };
      lines.push(line);
      return line.socket;
    },
    drawNote: () => null,
    notOverThem: true,
    ...options,
  });
  const receive = (message: Message, line = lines.length - 1) => lines[line]?.socket.onmessage?.({ data: JSON.stringify(message) } as MessageEvent);
  const up = async () => {
    lines.at(-1)?.socket.onopen?.({} as Event);
    receive(protocol === "bidi" ? { setupComplete: {} } : { event_type: "interaction.connected" });
    await flush();
  };
  const started = call.start();
  await flush();
  await up();
  await started;
  const go = async (ms: number, { speaks = false, voice = -1, on = lines.length - 1 } = {}) => {
    for (let at = 0; at < ms; at += 40) {
      const level = speaks && at % 240 < 160 ? 6_000 : 40;
      mic(Int16Array.from({ length: 640 }, (_, sample) => (sample % 8 < 4 ? level : -level)));
      if (voice >= 0) receive(protocol === "bidi" ? { serverContent: { modelTurn: { parts: [{ inlineData: { data: loud } }] } } } : { event_type: "output.audio.append", data: loud }, voice);
      else if (protocol === "interactions") receive({ event_type: "output.audio.append", data: Buffer.alloc(1_920).toString("base64") }, on);
      await flush();
      mock.timers.tick(40);
    }
    await flush();
  };
  let said = 0;
  return {
    call,
    lines,
    asked,
    flushed,
    receive,
    up,
    go,
    says: (who: "user" | "model", text: string) => {
      if (protocol === "bidi") return receive({ serverContent: { [who === "user" ? "inputTranscription" : "outputTranscription"]: { text } } });
      const transcript_id = `t${(said += 1)}`;
      receive({ event_type: "output.transcript.start", transcript_id, source: who });
      receive({ event_type: "output.transcript.delta", transcript_id, text });
    },
    over: () => receive(protocol === "bidi" ? { serverContent: { turnComplete: true } } : { event_type: "interaction.status_update", status: "idle" }),
    notice: (timeLeft = "300s") => receive(protocol === "bidi" ? { goAway: { timeLeft } } : { event_type: "interaction.requires_reconnection" }),
    asks: (id: string, name: string) => receive(protocol === "bidi" ? { toolCall: { functionCalls: [{ id, name, args: {} }] } } : { event_type: "function_call", call_id: id, name, arguments: {} }),
    answers: (line: number) => lines[line]?.sent.filter((message) => message.toolResponse || message.event_type === "function_result") ?? [],
    sound: (line: number) => lines[line]?.sent.filter((message) => message.realtimeInput?.audio || message.event_type === "input.audio.append") ?? [],
    done: () => {
      call.end();
      mock.timers.reset();
    },
  };
}

for (const protocol of ["bidi", "interactions"] as const) {
  test(`a line that is about to be dropped is left at a pause, with the talk so far and the microphone still muted (${protocol})`, async () => {
    const it = await movingCall(protocol);
    it.says("user", "How do I plan a sale?");
    it.says("model", "First you pick the dates.");
    await it.go(1_000, { voice: 0 });
    it.notice();
    await it.go(2_000, { voice: 0 });
    assert.equal(it.asked.length, 1, "not into his sentence");
    assert.deepEqual(it.flushed, []);
    it.over();
    it.call.setMuted(true);
    await it.go(4_000);
    assert.equal(it.lines.length, 2);
    assert.deepEqual(it.asked[1], { carry: ["How do I plan a sale?", "First you pick the dates."], atPause: true });
    assert.equal(it.lines[0]?.closed, false, "the old line listens until the new one is up");
    await it.up();
    assert.deepEqual([it.lines[0]?.closed, it.call.getState().phase, it.call.getState().muted], [true, "live", true]);
    assert.deepEqual(it.flushed, []);
    it.call.setMuted(false);
    const before = it.sound(1).length;
    await it.go(400);
    assert.equal(it.sound(1).length - before, 10, "the new line hears them");
    await it.go(60_000);
    assert.equal(it.lines.length, 2, "moved once");
    it.done();
  });

  test(`the line is not left while a tool runs, and its answer goes to the line that asked (${protocol})`, async () => {
    let finish = () => {};
    let stopped = false;
    const it = await movingCall(protocol, { otherTool: (_name, _args, { signal }) => (signal.addEventListener("abort", () => (stopped = true)), new Promise((resolve) => (finish = () => resolve({ ok: true })))) });
    it.asks("1", "look");
    await it.go(400);
    it.notice();
    await it.go(6_000);
    assert.equal(it.lines.length, 1);
    finish();
    await it.go(400);
    assert.deepEqual([it.answers(0).length, stopped], [1, false]);
    await it.go(4_000);
    assert.equal(it.lines.length, 1, "nor before it has said what the tool brought");
    it.says("model", "Seven parcels.");
    await it.go(1_000, { voice: 0 });
    it.over();
    await it.go(4_000);
    assert.equal(it.lines.length, 2);
    it.done();
  });

  test(`somebody who speaks while the next line opens is heard by the old one, and the next pause is used (${protocol})`, async () => {
    const it = await movingCall(protocol);
    it.says("model", "What shall we do?");
    await it.go(1_000, { voice: 0 });
    it.over();
    it.notice();
    await it.go(4_000);
    assert.equal(it.lines.length, 2);
    await it.go(800, { speaks: true });
    await it.up();
    assert.deepEqual([it.lines[0]?.closed, it.lines[1]?.closed], [false, true]);
    it.receive(protocol === "bidi" ? { serverContent: { inputTranscription: { text: "Open my goals." } } } : { event_type: "output.transcript.start", transcript_id: "u", source: "user" }, 0);
    it.receive({ event_type: "output.transcript.delta", transcript_id: "u", text: "Open my goals." }, 0);
    it.receive(protocol === "bidi" ? { serverContent: { outputTranscription: { text: "Here they are." } } } : { event_type: "output.transcript.start", transcript_id: "m", source: "model" }, 0);
    it.receive({ event_type: "output.transcript.delta", transcript_id: "m", text: "Here they are." }, 0);
    await it.go(4_000, { on: 0 });
    await it.go(1_000, { voice: 0 });
    it.receive(protocol === "bidi" ? { serverContent: { turnComplete: true } } : { event_type: "interaction.status_update", status: "idle" }, 0);
    await it.go(8_000, { on: 0 });
    assert.equal(it.lines.length, 3);
    await it.up();
    assert.equal(it.lines[0]?.closed, true);
    assert.deepEqual(it.asked[2]?.carry, ["What shall we do?", "Open my goals.", "Here they are."]);
    it.done();
  });

  test(`with no pause the line is left in time, and a tool goes on working (${protocol})`, async () => {
    let finish = () => {};
    let stopped = false;
    const told: string[] = [];
    const it = await movingCall(protocol, {
      drawNote: (words) => (told.push(words), null),
      lateWords: (tool) => `LATE ${tool}`,
      otherTool: (_name, _args, { signal }) => (signal.addEventListener("abort", () => (stopped = true)), new Promise((resolve) => (finish = () => resolve({ ok: true })))),
    });
    it.asks("1", "browse");
    it.notice("60s");
    await it.go(49_000);
    assert.equal(it.lines.length, 1);
    await it.go(2_000);
    assert.equal(it.lines.length, 2);
    await it.up();
    assert.equal(it.call.getState().phase, "live");
    finish();
    await it.go(400);
    const words = [...told, ...(it.lines[1]?.sent.flatMap((message) => message.clientContent?.turns?.[0]?.parts?.[0]?.text ?? []) ?? [])];
    assert.equal(stopped, false);
    assert.match(words[0] ?? "", /do not start it again: browse/);
    assert.equal(words[1], "LATE browse");
    it.done();
  });
}

test("a muted microphone is made up for with as much silence as time goes by", async () => {
  const it = await movingCall("interactions");
  it.call.setMuted(true);
  const before = it.sound(0).length;
  await it.go(10_000);
  const bytes = it.sound(0).slice(before).reduce((sum, { data }) => sum + Buffer.from(data, "base64").length, 0);
  assert.ok(Math.abs(bytes / 32 - 10_000) <= 300, `${bytes / 32} ms of sound in 10 s`);
  it.done();
});

for (const live of [true, false]) {
  test(`a picture that stays the same goes out ${live ? "every time from a view that stays open" : "once"}`, async () => {
    const it = await startCall("interactions", { eyes: { screen: { live, frame: async () => "same" } } });
    await it.call.lookAt("screen");
    for (let second = 0; second < 5; second += 1) {
      it.pass(1_100);
      await flush();
    }
    assert.equal(it.pictures().length, live ? 6 : 1);
    it.done();
  });
}

test("what the voice model wrote of their words goes to the host as unused while the ears listen, and the call is the same with no host that reads it", async () => {
  const real = globalThis.WebSocket;
  let ears: Message = {};
  globalThis.WebSocket = class {
    readyState = 1;
    constructor() {
      ears = this;
    }
    send() {}
    close() {}
  } as unknown as typeof WebSocket;
  const talk = async (onEvent?: LiveCallOptions["onEvent"]) => {
    const line = { model: "m", socketUrl: "wss://line.test", token: "t", inputRate: 16_000, outputRate: 24_000 };
    const it = await startCall("interactions", { ticket: async () => ({ ...line, protocol: "interactions", interactionId: "i", ears: { ...line, protocol: "ears" } }), ...(onEvent ? { onEvent } : {}) });
    const states: unknown[] = [];
    it.call.subscribe(() => states.push(JSON.parse(JSON.stringify(it.call.getState()))));
    const writes = (id: string, text: string) => {
      it.receive({ event_type: "output.transcript.start", transcript_id: id, source: "user" });
      it.receive({ event_type: "output.transcript.delta", transcript_id: id, text });
      it.receive({ event_type: "output.transcript.stop", transcript_id: id });
    };
    writes("t1", "Before the ears.");
    ears.onopen?.({});
    ears.onmessage?.({ data: JSON.stringify({ setupComplete: {} }) });
    await flush();
    writes("t2", "I call it");
    ears.onmessage?.({ data: JSON.stringify({ serverContent: { interimInputTranscription: { text: "I call it Juniper." } } }) });
    ears.onmessage?.({ data: JSON.stringify({ serverContent: { inputTranscription: { text: "x" } } }) });
    it.pass(5_000);
    const said = it.call.getState().lines.filter(({ who }) => who === "person").map(({ text }) => text.trim());
    const out = { said, states, told: it.told(), answers: it.answers() };
    it.done();
    return out;
  };
  try {
    const heard: string[] = [];
    const read = await talk((event, from) => void (event.type === "transcript" && heard.push(`${from}: ${event.text}`)));
    assert.deepEqual(heard, ["voice: Before the ears.", "voice_unused: I call it", "ears: I call it Juniper.", "ears: I call it Juniper."]);
    assert.deepEqual(read.said, ["Before the ears. I call it Juniper."]);
    assert.ok(read.states.length > 0);
    assert.deepEqual(await talk(), read);
  } finally {
    globalThis.WebSocket = real;
  }
});

/** A Duplex call whose ears are up, after the agent greeted. The card is drawn as its words, so what went to the line can be read. */
async function earsCall(options: Partial<LiveCallOptions> = {}, greets = true) {
  const real = globalThis.WebSocket;
  let ears: Message = {};
  globalThis.WebSocket = class {
    readyState = 1;
    constructor() {
      ears = this;
    }
    send() {}
    close() {}
  } as unknown as typeof WebSocket;
  const line = { model: "m", socketUrl: "wss://line.test", token: "t", inputRate: 16_000, outputRate: 24_000 };
  let playing = false;
  const gone: number[] = [];
  const it = await startCall("interactions", { ticket: async () => ({ ...line, protocol: "interactions", interactionId: "i", ears: { ...line, protocol: "ears" } }), drawNote: (words) => words, onMissedWords: (waitedMs) => void gone.push(waitedMs), ...options }, { playing: () => playing });
  const earsUp = async () => {
    ears.onopen?.({});
    ears.onmessage?.({ data: JSON.stringify({ setupComplete: {} }) });
    await flush();
  };
  await earsUp();
  const speaks = () => it.receive({ event_type: "output.audio.append", data: loud });
  /** The line sends its silence too. */
  const falls = () => {
    it.pass(1_000);
    it.receive({ event_type: "output.audio.append", data: Buffer.alloc(1_920).toString("base64") });
  };
  if (greets) speaks();
  falls();
  it.pass(3_000);
  return {
    ...it,
    earsUp,
    speaks,
    falls,
    playing: (now: boolean) => void (playing = now),
    gone: () => gone.length,
    waited: () => gone,
    writes: (id: string, text: string) => {
      it.receive({ event_type: "output.transcript.start", transcript_id: id, source: "user" });
      it.receive({ event_type: "output.transcript.delta", transcript_id: id, text });
    },
    earsBegin: (text: string) => ears.onmessage?.({ data: JSON.stringify({ serverContent: { interimInputTranscription: { text } } }) }),
    /** `last`: what the ears' last text of the sentence says. */
    earsFinish: async (text: string, last = text) => {
      ears.onmessage?.({ data: JSON.stringify({ serverContent: { interimInputTranscription: { text } } }) });
      ears.onmessage?.({ data: JSON.stringify({ serverContent: { inputTranscription: { text: last } } }) });
      await flush();
    },
    /** The missed words that went up, each once. */
    cards: () => [...new Set(it.pictures().map(({ data }) => String(data)).filter((words) => words.startsWith("The person said this out loud")))].map((words) => words.split("\n")[0]!.split("take it in: ")[1]),
    finish: () => {
      it.done();
      globalThis.WebSocket = real;
    },
  };
}

test("the first words that only the ears wrote go to the agent on a card, once, and the host is told", async () => {
  const it = await earsCall();
  await it.earsFinish("Press Add a lantern.");
  it.pass(900);
  assert.deepEqual([it.cards(), it.gone()], [[], 0], "the voice model has a second to write them or to speak");
  it.pass(400);
  assert.deepEqual([it.cards(), it.gone()], [["Press Add a lantern."], 1]);
  assert.ok(it.waited()[0]! >= 1_000 && it.waited()[0]! <= 1_400, String(it.waited()));
  assert.deepEqual(it.call.getState().lines.filter(({ who }) => who === "person").map(({ text }) => text.trim()), ["Press Add a lantern."], "their words are on the screen once");
  it.pass(5_000);
  await it.earsFinish("And now the weather.");
  it.pass(5_000);
  assert.deepEqual([it.cards(), it.gone()], [["Press Add a lantern."], 1], "one card on a line, whatever only the ears write after it");
  it.finish();
});

test("missed words wait a second from their end, not from when a busy page had their card drawn", async () => {
  let drawn = () => {};
  const it = await earsCall({ drawNote: (words) => new Promise((resolve) => void (drawn = () => resolve(words))) });
  await it.earsFinish("Press Add a lantern.");
  it.pass(2_500);
  assert.deepEqual([it.cards(), it.gone()], [[], 0]);
  drawn();
  await flush();
  it.pass(300);
  assert.deepEqual([it.cards(), it.gone()], [["Press Add a lantern."], 1]);
  assert.ok(it.waited()[0]! >= 2_500 && it.waited()[0]! <= 2_800, String(it.waited()));
  it.finish();
});

test("a story the ears tell in their last text, asked for one, is nowhere taken for the person's words", async () => {
  // As it came in a recorded call (v4, 2026-12-24): the running text had her sentence, the last one only this.
  const story = "The lighthouse stood on a jagged rock, miles from the nearest town. Elias, the keeper, was a man of few words, content with the company of the gulls and the rhythmic sweep of the great light. He had been there for thirty years, ever since the sea had taken his father.";
  const asked = "Tell me a long story about a lighthouse keeper, please.";
  const heard: string[] = [];
  const it = await earsCall({ onEvent: (event, from) => void (from === "ears" && event.type === "transcript" && heard.push(event.text)) });
  await it.earsFinish(asked, story);
  it.pass(1_400);
  assert.deepEqual(it.cards(), [asked]);
  assert.deepEqual(it.call.getState().lines.filter(({ who }) => who === "person").map(({ text }) => text.trim()), [asked]);
  assert.deepEqual([...new Set(heard)], [asked]);
  it.finish();
});

test("no words go on a card once the voice model wrote any of theirs, one word of them too", async () => {
  for (const wrote of ["Press Add a lantern.", " Press"]) {
    const it = await earsCall();
    it.writes("t1", wrote);
    await it.earsFinish("Press Add a lantern.");
    it.pass(5_000);
    await it.earsFinish("Did you do it?");
    it.pass(5_000);
    assert.deepEqual([it.cards(), it.gone()], [[], 0]);
    it.finish();
  }
});

test("what the ears began to write over the agent's voice, or just after it, is not taken for the person's, and what they say next is", async () => {
  for (const after of [false, true]) {
    const it = await earsCall();
    it.playing(true);
    it.pass(800);
    if (after) {
      it.playing(false);
      it.pass(400);
    }
    it.earsBegin("Hi there");
    it.playing(false);
    it.pass(2_000);
    await it.earsFinish("Hi there, Dana.");
    it.pass(3_000);
    assert.deepEqual(it.cards(), []);
    await it.earsFinish("Did you do it?");
    it.pass(1_400);
    assert.deepEqual(it.cards(), ["Did you do it?"]);
    it.finish();
  }
});

test("what the ears write before the agent was heard on the call is not passed on", async () => {
  const it = await earsCall({}, false);
  await it.earsFinish("And now the weather for the coast.");
  it.pass(5_000);
  assert.deepEqual([it.cards(), it.gone()], [[], 0]);
  it.finish();
});

test("missed words wait for the agent's pause, and are dropped when the voice model writes some of theirs meanwhile", async () => {
  for (const writes of [false, true]) {
    const it = await earsCall();
    it.earsBegin("Press");
    it.speaks();
    await it.earsFinish("Press Add a lantern.");
    it.pass(900);
    assert.deepEqual(it.cards(), []);
    if (writes) it.writes("t1", "Hello?");
    it.falls();
    it.pass(2_000);
    assert.deepEqual([it.cards(), it.gone()], writes ? [[], 0] : [["Press Add a lantern."], 1]);
    it.finish();
  }
});

test("missed words do not meet a sentence the agent starts by itself: they get its next pause, and none go when the voice model writes them late", async () => {
  const it = await earsCall();
  await it.earsFinish("Press Add a lantern.");
  it.pass(800);
  it.playing(true);
  it.speaks();
  it.pass(900);
  assert.deepEqual([it.cards(), it.gone()], [[], 0]);
  it.playing(false);
  it.falls();
  it.pass(2_000);
  assert.deepEqual([it.cards(), it.gone()], [["Press Add a lantern."], 1]);
  assert.ok(it.waited()[0]! > 1_600, String(it.waited()));
  it.finish();
  const late = await earsCall();
  await late.earsFinish("Press Add a lantern.");
  late.pass(600);
  late.writes("t1", "Press Add a lantern.");
  late.pass(5_000);
  assert.deepEqual([late.cards(), late.gone()], [[], 0]);
  late.finish();
});

test("a sentence said beside a spoken cue is not taken for missed: what the voice model wrote of it passed for the cue", async () => {
  const it = await earsCall();
  it.call.type("How many?");
  await flush();
  it.pass(1_800);
  it.writes("t1", "Press Add a lantern.");
  it.earsBegin("Press");
  it.pass(1_400);
  await it.earsFinish("Press Add a lantern.");
  it.pass(5_000);
  assert.deepEqual([it.cards(), it.gone()], [[], 0]);
  it.finish();
});

test("the first words of a new line count as first again", async () => {
  const it = await earsCall({ reopen: true, retryDelay: async () => {} });
  it.writes("t1", "Hello.");
  await it.earsFinish("Hello.");
  await it.drop();
  await it.earsUp();
  it.pass(3_000);
  await it.earsFinish("What sold best?");
  it.pass(1_500);
  assert.deepEqual([it.cards(), it.gone()], [["What sold best?"], 1]);
  it.finish();
});

test("the host is told what the ears are given first when they come up late, and of nothing when no sound waited for them", async () => {
  const real = globalThis.WebSocket;
  let ears: Message = {};
  globalThis.WebSocket = class {
    readyState = 1;
    constructor() {
      ears = this;
    }
    send() {}
    close() {}
  } as unknown as typeof WebSocket;
  const line = { model: "m", socketUrl: "wss://line.test", token: "t", inputRate: 16_000, outputRate: 24_000 };
  try {
    for (const spoke of [0, 400]) {
      const given: { at: number; pcm: Int16Array }[][] = [];
      const it = await startCall("interactions", { ticket: async () => ({ ...line, protocol: "interactions", interactionId: "i", ears: { ...line, protocol: "ears" } }), onEarsGiven: (kept) => void given.push([...kept]) });
      const from = Date.now();
      if (spoke) it.mic(spoke);
      ears.onopen?.({});
      ears.onmessage?.({ data: JSON.stringify({ setupComplete: {} }) });
      await flush();
      it.mic(400);
      assert.deepEqual(given.map((kept) => [kept[0]!.at - from, kept.length]), spoke ? [[0, spoke / 40]] : []);
      it.done();
    }
  } finally {
    globalThis.WebSocket = real;
  }
});
