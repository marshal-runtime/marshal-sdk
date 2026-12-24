import assert from "node:assert/strict";
import { mock, test } from "node:test";

import { LiveCall } from "../src/call.js";
import { createVoiceHold, type HisSound } from "../src/hold-voice.js";
import type { LiveSocket } from "../src/line.js";
import type { AskTurnOver } from "../src/turn-over.js";
import type { LiveEvent } from "../src/wire.js";

type Message = Record<string, any>;
const sound = (level: number, samples: number) => Int16Array.from({ length: samples }, (_, at) => (at % 8 < 4 ? level : -level));
const VOICE = Buffer.from(sound(9_000, 960).buffer).toString("base64");
const QUIET = Buffer.from(sound(0, 960).buffer).toString("base64");
const settle = async () => {
  for (let turn = 0; turn < 20; turn += 1) await Promise.resolve();
};

/** A Duplex call that holds its voice while they speak. Every step is 40 ms: a block from the microphone and one of the voice. */
async function startCall(notOverThem = true, playing?: () => boolean, askTurnOver?: AskTurnOver, onEvent?: (event: LiveEvent) => void, ears = false) {
  let finish = () => {};
  let atOnce = false;
  mock.timers.enable({ apis: ["setTimeout", "setInterval", "Date"], now: 1_000_000 });
  const sent: Message[] = [];
  const played: number[] = [];
  const flushed: number[] = [];
  const socket: LiveSocket = { readyState: 1, binaryType: "arraybuffer", onopen: null, onmessage: null, onclose: null, onerror: null, send: (data) => void sent.push(JSON.parse(data)), close: () => {} };
  const receive = (message: Message) => socket.onmessage?.({ data: JSON.stringify(message) } as MessageEvent);
  let mic: (pcm: Int16Array, taken?: Int16Array) => void = () => {};
  const notes: string[] = [];
  const call = new LiveCall({
    ticket: async () => ({ protocol: "interactions", model: "model", socketUrl: "wss://line.test", token: "t", interactionId: "i", inputRate: 16_000, outputRate: 24_000, ...(ears ? { ears: { protocol: "ears" as const, model: "ears", socketUrl: "wss://ears.test", token: "e", inputRate: 16_000, outputRate: 24_000 } } : {}) }),
    audio: () => ({ start: async (onBlock) => void (mic = onBlock), play: (pcm) => void (new Int16Array(pcm)[0] && played.push(Date.now())), flush: () => void flushed.push(Date.now()), stop: () => {}, ...(playing ? { playing } : {}) }),
    socket: () => socket,
    reopen: false,
    notOverThem,
    ...(askTurnOver ? { askTurnOver } : {}),
    ...(onEvent ? { onEvent } : {}),
    otherTool: () => (atOnce ? Promise.resolve({ ok: true }) : new Promise((resolve) => (finish = () => resolve({ ok: true })))),
    onProblem: () => {},
    drawNote: (words) => void notes.push(words),
  });
  const started = call.start();
  await settle();
  socket.onopen?.({} as Event);
  receive({ event_type: "interaction.connected" });
  await started;
  let said = 0;
  let spoke = 0;
  const words = (source: "user" | "model", text: string) => {
    const transcript_id = `t${(said += 1)}`;
    receive({ event_type: "output.transcript.start", transcript_id, source });
    receive({ event_type: "output.transcript.delta", transcript_id, text });
    receive({ event_type: "output.transcript.stop", transcript_id });
  };
  /** For this long: how loud the microphone is, whether the voice sounds, and a word of theirs every 400 ms, written down 600 ms after it was said. */
  const go = async (ms: number, { room = 0, voice = false, talks = false, blanks = false }: { room?: number | ((at: number) => number); voice?: boolean; talks?: boolean; blanks?: boolean } = {}) => {
    for (let at = 0; at < ms; at += 40) {
      // Speech falls between the syllables.
      const level = talks ? (at % 240 < 160 ? 6_000 : 40) : 0;
      const taken = sound(Math.max(level, typeof room === "function" ? room(at) : room), 640);
      if (blanks) mic(at % 400 < 200 ? sound(0, 640) : taken, taken);
      else mic(taken);
      spoke = talks ? spoke + 40 : 0;
      if (spoke >= 600 && spoke % 400 === 200) words("user", " word");
      receive({ event_type: "output.audio.append", data: voice ? VOICE : QUIET });
      await settle();
      mock.timers.tick(40);
    }
  };
  return { call, receive, finish: () => finish(), toolsAnswerAtOnce: () => void (atOnce = true), hear: (pcm: Int16Array) => mic(pcm), say: () => receive({ event_type: "output.audio.append", data: VOICE }), over: () => receive({ event_type: "interaction.status_update", status: "idle" }), tick: async (ms: number) => (await settle(), mock.timers.tick(ms)), go, words, notes, played, flushed, now: () => Date.now(), lines: () => call.getState().lines.filter(({ who }) => who === "agent").map(({ text }) => text), done: () => (call.end(), mock.timers.reset()) };
}

test("a word said into their pause is dropped, kept off the screen, and told to the agent", async () => {
  const it = await startCall();
  await it.go(3_000, { talks: true });
  it.words("model", "Mhm.");
  await it.go(320, { talks: true, voice: true });
  await it.go(2_000, { talks: true });
  assert.equal(it.notes.length, 1, "told while they still talk");
  await it.go(4_000, { talks: true });
  await it.go(3_000);
  assert.deepEqual(it.played, []);
  assert.deepEqual(it.lines(), []);
  assert.equal(it.notes.length, 1);
  assert.match(it.notes[0] ?? "", /Context only[^]*Mhm\./);
  it.done();
});

test("without the rule it is played, as before", async () => {
  const it = await startCall(false);
  await it.go(3_000, { talks: true });
  it.words("model", "Mhm.");
  await it.go(320, { talks: true, voice: true });
  assert.equal(it.played.length, 8);
  assert.deepEqual(it.lines(), ["Mhm."]);
  it.done();
});

test("it is quiet at their first word, and after a short one goes on from the same place", async () => {
  const it = await startCall();
  it.words("model", "First we pick the dates.");
  await it.go(2_000, { voice: true });
  const from = it.now();
  const before = it.played.length;
  // "Yeah": 200 ms of their voice, written down a little later.
  await it.go(200, { voice: true, talks: true });
  const silentAt = it.flushed.at(-1) ?? Infinity;
  assert.ok(silentAt - from <= 200, `silent after ${silentAt - from} ms`);
  const held = it.played.length;
  await it.go(1_700, { voice: true });
  assert.equal(it.played.length, held, "nothing in their pause");
  await it.go(3_000, { voice: true });
  await it.go(3_000);
  // 6.4 s of voice came. What was handed on and taken back is played again, so nothing is missing.
  assert.ok(it.played.length >= 160, `${it.played.length} blocks, ${before} before`);
  assert.deepEqual(it.notes, []);
  it.done();
});

test("an answer to all they said is played whole once they have been quiet", async () => {
  for (const room of [0, 1_200]) {
    const it = await startCall();
    await it.go(4_000, { talks: true, room });
    await it.go(1_100, { room });
    const from = it.now();
    it.words("model", "Eleven thousand.");
    await it.go(1_000, { voice: true, room });
    await it.go(2_000, { room });
    assert.equal(it.played.length, 25, `a room of ${room}`);
    assert.ok((it.played[0] ?? Infinity) - from <= 1_000, `${(it.played[0] ?? 0) - from} ms late in a room of ${room}`);
    assert.deepEqual(it.lines(), ["Eleven thousand."]);
    assert.deepEqual(it.notes, []);
    it.done();
  }
});

// Real calls, 2026-12-23: held on loudness alone, 12 of 12 answers were never heard in a clatter.
test("a clatter has no words, so it holds an answer for a moment only and never drops it", async () => {
  const it = await startCall();
  await it.go(3_000, { talks: true });
  const clatter = (at: number) => (at % 200 < 80 ? 7_000 : 30);
  await it.go(1_200, { room: clatter });
  const from = it.now();
  it.words("model", "Eleven thousand.");
  await it.go(2_000, { voice: true, room: clatter });
  await it.go(4_000, { room: clatter });
  assert.equal(it.played.length, 50);
  assert.ok((it.played[0] ?? Infinity) - from <= 1_100, `it came ${(it.played[0] ?? 0) - from} ms late`);
  assert.deepEqual(it.notes, []);
  it.done();
});

test("in a clatter their next words still make it quiet", async () => {
  const it = await startCall();
  const clatter = (at: number) => (at % 200 < 80 ? 7_000 : 30);
  await it.go(6_000, { room: clatter });
  await it.go(2_000, { voice: true, room: clatter });
  assert.ok(it.played.length > 0, "the clatter alone does not hold it");
  const flushes = it.flushed.length;
  await it.go(1_200, { voice: true, talks: true, room: clatter });
  assert.ok(it.flushed.length > flushes);
  it.done();
});

test("once a clatter is over, their first sound makes it quiet again, before any word is written", async () => {
  const it = await startCall();
  await it.go(5_000, { room: (at) => (at % 200 < 80 ? 7_000 : 30) });
  await it.go(2_400);
  await it.go(1_000, { voice: true });
  const flushes = it.flushed.length;
  await it.go(240, { voice: true, talks: true });
  assert.equal(it.flushed.length, flushes + 1);
  it.done();
});

// A real call, 2026-12-23: they thought for 1.8 s and went on. No word had been written for longer than a clatter is given.
test("they go on after a pause to think: it stays quiet, though their next words are not written yet", async () => {
  const it = await startCall();
  await it.go(3_000, { talks: true });
  await it.go(1_800);
  it.words("model", "Got it.");
  await it.go(4_000, { talks: true, voice: true });
  assert.deepEqual(it.played, []);
  it.done();
});

test("a click in their pause does not make what they say next a clatter", () => {
  const thinks = (at: number) => between(1_000, 3_000)(at) || (at === 4_000 ? 0.2 : between(4_880, 7_000)(at));
  // `left` checks that it is never let go while they talk.
  assert.deepEqual(left(9_000, thinks, [2_000, 3_000, 6_280], phrase(4_600, 6_000)), []);
});

// A real call, 2026-12-23: it talked for 5.2 s into what they said, was taken to talk over a television, and was let go before they were done.
test("however long it talks into their words, none of it is played before they are done", async () => {
  const it = await startCall();
  await it.go(2_000, { talks: true });
  it.words("model", "The weekly report is ready.");
  await it.go(4_000, { talks: true, voice: true });
  await it.go(880, { talks: true });
  await it.go(1_200, { talks: true, voice: true });
  await it.go(1_000, { talks: true });
  assert.deepEqual(it.played, []);
  it.done();
});

test("news waits for what the speakers still owe, though the voice was handed on long ago", async () => {
  let owes = true;
  const it = await startCall(true, () => owes);
  it.words("model", "Hi there.");
  await it.go(400, { voice: true });
  it.call.tellWhenQuiet("The report is ready.");
  await it.go(12_000);
  owes = false;
  await it.go(7_000);
  assert.deepEqual(it.notes, []);
  await it.go(2_000);
  assert.equal(it.notes.length, 1);
  it.done();
});

// Real calls through a page that blanks the echo, 2026-12-23: in a loud fan answers came 2 to 7 s late.
test("a host that blanks the echo in the microphone hands on what it took, so a loud fan is still the room", async () => {
  const it = await startCall();
  await it.go(4_000, { room: 1_500 });
  // It is blanked only while the voice plays.
  await it.go(3_000, { voice: true, room: 1_500, blanks: true });
  assert.deepEqual(it.flushed, []);
  assert.ok(it.played.length >= 70, String(it.played.length));
  it.done();
});

test("blocks a little longer than a slice leave no sliver that is loud by chance: a fan is not the person", async () => {
  const it = await startCall();
  let seed = 7;
  let low = 0;
  const fan = () => {
    seed = (seed * 48_271) % 2_147_483_647;
    low = 0.9 * low + 0.1 * (seed / 1_073_741_824 - 1);
    return Math.round(low * 14_000);
  };
  const hear = async (blocks: number, { talks = false, voice = false } = {}) => {
    for (let block = 0; block < blocks; block += 1) {
      it.hear(Int16Array.from({ length: 645 }, (_, at) => fan() + (talks && block % 6 < 4 ? (at % 8 < 4 ? 6_000 : -6_000) : 0)));
      if (talks && block % 10 === 9) it.words("user", " word");
      if (voice) it.say();
      await it.tick(40);
    }
  };
  await hear(70);
  await hear(70, { talks: true });
  const from = it.now();
  await hear(28);
  await hear(70, { voice: true });
  assert.ok((it.played[0] ?? Infinity) - from <= 2_300, `${(it.played[0] ?? Infinity) - from} ms after they stopped`);
  it.done();
});

test("a line that tells of its interruptions itself is left as it was", async () => {
  mock.timers.enable({ apis: ["setTimeout", "setInterval", "Date"], now: 1_000_000 });
  const played: number[] = [];
  let mic: (pcm: Int16Array) => void = () => {};
  const socket: LiveSocket = { readyState: 1, binaryType: "arraybuffer", onopen: null, onmessage: null, onclose: null, onerror: null, send: () => {}, close: () => {} };
  const receive = (message: Message) => socket.onmessage?.({ data: JSON.stringify(message) } as MessageEvent);
  const call = new LiveCall({
    ticket: async () => ({ protocol: "bidi", model: "model", socketUrl: "wss://line.test", token: "t", inputRate: 16_000, outputRate: 24_000 }),
    audio: () => ({ start: async (onBlock) => void (mic = onBlock), play: () => void played.push(Date.now()), flush: () => {}, stop: () => {} }),
    socket: () => socket,
    reopen: false,
    notOverThem: true,
  });
  const started = call.start();
  await settle();
  socket.onopen?.({} as Event);
  receive({ setupComplete: {} });
  await started;
  for (let block = 0; block < 25; block += 1) mic(sound(0, 640));
  for (let block = 0; block < 10; block += 1) {
    mic(sound(6_000, 640));
    receive({ serverContent: { modelTurn: { parts: [{ inlineData: { mimeType: "audio/pcm;rate=24000", data: VOICE } }] } } });
    await settle();
    mock.timers.tick(40);
  }
  assert.equal(played.length, 10);
  call.end();
  mock.timers.reset();
});

test("single knocks without words do not hold it for ever", async () => {
  const it = await startCall();
  await it.go(2_000);
  const from = it.now();
  await it.go(8_000, { voice: true, room: (at) => (at % 1_000 < 160 ? 7_000 : 30) });
  assert.ok(it.played.some((at) => at - from > 3_500), "it goes on while the knocks do");
  it.done();
});

test("they go on after a long pause: what it began in the pause is not played over them", async () => {
  const it = await startCall();
  await it.go(3_000, { talks: true });
  await it.go(1_200);
  it.words("model", "Got it.");
  await it.go(600, { voice: true });
  await it.go(4_000, { talks: true });
  assert.deepEqual(it.played, []);
  await it.go(4_000);
  assert.deepEqual(it.played, []);
  assert.match(it.notes[0] ?? "", /Got it\./);
  it.done();
});

// The voice agent's site calls, 2026-12-23: they stopped to think for 2.5 s, and what they went on with was taken for sound without words.
test("the quiet of a long pause is not sound without words", () => {
  const hold = createVoiceHold();
  let wentOn = 0;
  for (let at = 40; at <= 5_600; at += 40) {
    const speaks = at < 1_600 || at >= 4_100;
    if (at === 1_000 || at === 1_800 || at === 5_400) hold.words(at);
    hold.heard({ micRms: speaks ? 0.1 * Math.max(0.05, Math.abs(Math.sin((at / 310) * Math.PI))) : 0.0005, playedRms: 0, at }, at);
    if (hold.wordless(at)) wentOn += 1;
  }
  assert.equal(wentOn, 0);
});

/** They talk for 2 s and are quiet; its answer begins 1.1 s into the quiet. How long after their last sound it was played. */
async function answerAfter(ask?: AskTurnOver): Promise<number> {
  const it = await startCall(true, undefined, ask);
  await it.go(2_000, { talks: true });
  const quietFrom = it.now();
  await it.go(400);
  it.words("user", " word");
  await it.go(700);
  it.words("model", "Eleven thousand.");
  await it.go(1_000, { voice: true });
  await it.go(3_000);
  assert.equal(it.played.length, 25, "none of it is lost");
  const after = (it.played[0] ?? Infinity) - quietFrom;
  it.done();
  return after;
}

test("sure that they have finished, it answers as soon as it has an answer; unsure, or without one, it waits as before", async () => {
  const asked: { said: string; before: string }[] = [];
  const sure = await answerAfter(async (said, before) => {
    asked.push({ said, before });
    return 0.93;
  });
  assert.ok(sure <= 1_200, `${sure} ms`);
  assert.equal(asked.at(-1)?.said, "word word word word word");
  const unasked = await answerAfter();
  assert.ok(unasked >= 1_900 && unasked <= 2_200, `${unasked} ms`);
  for (const ask of [async () => 0.5, async () => null, async () => Promise.reject(new Error("down"))]) assert.equal(await answerAfter(ask), unasked);
});

test("sure that they stopped in the middle of a thought, it waits longer than their pause", async () => {
  for (const [done, quiet] of [[0.05, true], [undefined, false]] as const) {
    const it = await startCall(true, undefined, done === undefined ? undefined : async () => done);
    await it.go(2_000, { talks: true });
    await it.go(400);
    it.words("user", " and then");
    it.words("model", "Got it.");
    await it.go(2_100, { voice: true });
    assert.equal(it.played.length === 0, quiet);
    await it.go(2_000, { talks: true });
    it.done();
  }
});

test("a yes is judged with what it answers, and only with what they heard of it", async () => {
  const asked: { said: string; before: string }[] = [];
  const it = await startCall(true, undefined, async (said, before) => {
    asked.push({ said, before });
    return null;
  });
  it.words("model", "Shall I send it?");
  await it.go(1_000, { voice: true });
  await it.go(1_000);
  await it.go(800, { talks: true });
  it.words("model", "Not heard.");
  await it.go(200, { talks: true, voice: true });
  await it.go(600);
  it.words("user", " word");
  await it.go(400);
  assert.equal(asked.at(-1)?.before, "Shall I send it?");
  it.done();
});

test("news that was never heard, because they spoke, is told again at the next quiet moment; news they heard is not", async () => {
  for (const heard of [false, true]) {
    const it = await startCall();
    await it.go(9_000);
    it.call.tellWhenQuiet("The report is ready.");
    const told = () => it.notes.filter((note) => note.includes("The report is ready.")).length;
    await it.go(1_000);
    assert.equal(told(), 1);
    if (heard) await it.go(800, { voice: true });
    await it.go(1_000, { talks: true });
    await it.go(800, { talks: true, voice: true });
    await it.go(1_000, { talks: true });
    await it.go(3_000);
    // They are answered.
    await it.go(1_000, { voice: true });
    await it.go(12_000);
    assert.equal(told(), heard ? 1 : 2);
    it.done();
  }
});

/** The microphone alone from 0 for so long, words written at these times: what the voice still says of `held` once they are quiet. */
function left(ms: number, mic: (at: number) => number, words: readonly number[], held: HisSound[]): HisSound[] {
  const hold = createVoiceHold();
  for (let at = 40; at <= ms; at += 40) {
    if (words.includes(at)) hold.words(at);
    hold.heard({ micRms: mic(at) || 0.0005, playedRms: 0, at }, at);
    assert.equal(hold.wordless(at), false);
  }
  return hold.over(held);
}
const phrase = (from: number, to: number): HisSound[] => Array.from({ length: (to - from) / 40 }, (_, i) => ({ pcm: new ArrayBuffer(0), rms: 0.1, ms: 40, at: from + i * 40 }));
const between = (from: number, to: number) => (at: number) => (at >= from && at < to ? 0.1 * Math.max(0.05, Math.abs(Math.sin((at / 310) * Math.PI))) : 0);

// Found by the review of the site's own rule (zygstinct #4627), with its tests.
test("only a sound with words drops what it says", () => {
  const long = phrase(1_000, 6_000);
  assert.deepEqual(left(5_800, between(3_000, 3_800), [], long), long, "a cough while it speaks");
  const answer = phrase(3_800, 6_000);
  for (const ms of [40, 800]) {
    const mic = (at: number) => between(1_000, 2_600)(at) || (at >= 4_400 && at < 4_400 + ms ? 0.2 : 0);
    assert.deepEqual(left(7_200, mic, [2_000, 3_000], [...phrase(1_000, 1_400), ...answer]), answer, `${ms} ms of sound while it waits`);
  }
  const cough = (at: number) => between(1_000, 2_600)(at) || (at >= 3_600 && at < 4_400 ? 0.2 : 0);
  assert.deepEqual(left(7_200, cough, [2_000, 3_920], answer), answer, "the last words of a question are not those of the cough after it");
  const later = phrase(6_400, 7_000);
  const goesOn = (at: number) => between(1_000, 2_600)(at) || between(4_400, 5_200)(at);
  assert.deepEqual(left(7_200, goesOn, [2_000, 3_000, 5_000, 5_720], [...phrase(3_800, 4_400), ...later]), later, "they went on with words");
});

// The set-up call had this fault (zygstinct #4655): the ears write the same words again after he answered them.
test("a cough is not what they say because the ears write their earlier words again; new words over it are", async () => {
  const real = globalThis.WebSocket;
  // Chinese and Thai put no space between words.
  for (const [first, again, whole] of [
    ["how did we do", "How did we do?", true],
    ["how did we do", "How did we do? Wait", false],
    ["我们做得怎么样", "我们做得怎么样？", true],
    ["我们做得怎么样", "我们做得怎么样？等一下", false],
    ["เราทำได้ดีไหม", "เราทำได้ดีไหมรอก่อน", false],
  ] as const) {
    let ears: { onopen?: (event: unknown) => void; onmessage?: (event: unknown) => void } = {};
    globalThis.WebSocket = class {
      readyState = 1;
      constructor() {
        ears = this as typeof ears;
      }
      send() {}
      close() {}
    } as unknown as typeof WebSocket;
    try {
      const it = await startCall(true, undefined, undefined, undefined, true);
      const writes = (text: string) => ears.onmessage?.({ data: JSON.stringify({ serverContent: { interimInputTranscription: { text } } }) });
      ears.onopen?.({});
      ears.onmessage?.({ data: JSON.stringify({ setupComplete: {} }) });
      await settle();
      const talk = (at: number) => (at % 240 < 160 ? 6_000 : 40);
      await it.go(1_200, { room: talk });
      writes(first);
      await it.go(2_400);
      await it.go(2_000, { voice: true });
      await it.go(600, { room: talk, voice: true });
      writes(again);
      await it.go(400, { room: talk, voice: true });
      await it.go(6_000);
      assert.equal(it.played.length >= 75, whole, `"${again}": ${it.played.length} blocks of 75 were played`);
      it.done();
    } finally {
      globalThis.WebSocket = real;
    }
  }
});

// The set-up call had this gap too (zygstinct #4655): once the ears are up the model's own words are not used, and they had not heard what was said before.
test("what was said before the ears are up, or while they are away, goes to them first", async () => {
  const real = globalThis.WebSocket;
  const lines: { heard: number[]; onopen?: (event: unknown) => void; onmessage?: (event: unknown) => void; onclose?: (event: unknown) => void }[] = [];
  globalThis.WebSocket = class {
    readyState = 1;
    heard: number[] = [];
    constructor() {
      lines.push(this as (typeof lines)[number]);
    }
    send(data: string) {
      const pcm = JSON.parse(data).realtimeInput?.audio?.data;
      if (pcm) this.heard.push(Buffer.from(pcm, "base64").readInt16LE(0));
    }
    close() {}
  } as unknown as typeof WebSocket;
  const up = async (line: (typeof lines)[number]) => {
    line.onopen?.({});
    line.onmessage?.({ data: JSON.stringify({ setupComplete: {} }) });
    await settle();
  };
  try {
    const it = await startCall(true, undefined, undefined, undefined, true);
    const says = async (from: number, to: number) => {
      for (let block = from; block <= to; block += 1) {
        it.hear(sound(block, 1_600));
        await it.tick(100);
      }
    };
    const to = (from: number, last: number) => Array.from({ length: last - from + 1 }, (_, at) => from + at);
    await says(1, 120);
    await up(lines[0]!);
    assert.deepEqual(lines[0]!.heard, to(21, 120), "the last 10 s, in order");
    await says(121, 122);
    assert.deepEqual(lines[0]!.heard.slice(-2), [121, 122], "then as it comes");
    lines[0]!.onclose?.({ code: 1006, reason: "" });
    await says(123, 172);
    it.words("user", " word");
    await says(173, 174);
    assert.equal(lines.length, 2, "they are opened again");
    await up(lines[1]!);
    assert.deepEqual(lines[1]!.heard, to(143, 174), "what the model wrote down is left out, except its last 3 s");
    it.done();
  } finally {
    globalThis.WebSocket = real;
  }
});

// Real calls on the site, 2026-12-23: with clicks in the microphone the answers began about 3.5 s after the question, not 2 s.
test("a click in their quiet does not start the wait again, a sound as long as a word does", async () => {
  for (const [ms, begins] of [[40, 2_000], [800, 3_800]] as const) {
    const it = await startCall();
    await it.go(3_000, { talks: true });
    const quiet = it.now();
    await it.go(1_000);
    await it.go(ms, { room: 7_000 });
    await it.go(4_000, { voice: true });
    assert.ok(Math.abs(it.played[0]! - quiet - begins) <= 120, `${ms} ms of sound: it began ${it.played[0]! - quiet} ms after them`);
    it.done();
  }
});

test("in a call, a click while it waits loses no answer, and a cough over it only makes it pause", async () => {
  const click = await startCall();
  await click.go(3_000, { talks: true });
  await click.go(1_000);
  await click.go(600, { voice: true });
  await click.go(40, { room: 7_000 });
  await click.go(4_000);
  assert.equal(click.played.length, 15);
  click.done();
  const cough = await startCall();
  await cough.go(2_000, { voice: true });
  const flushes = cough.flushed.length;
  await cough.go(800, { room: 7_000, voice: true });
  assert.equal(cough.flushed.length, flushes + 1, "it stops for it all the same");
  await cough.go(4_000);
  assert.ok(cough.played.length >= 70, `${cough.played.length} blocks of 70`);
  assert.deepEqual(cough.notes, []);
  cough.done();
});

// Real calls, 2026-12-23: in 7 of 8 pauses of 1.8 s it made a sound of about 20 ms just as they went on, since the first 120 ms of a voice are not one yet.
test("in a pause that ends just before the wait does, nothing is played as they go on, not even a moment", async () => {
  // From 1.96 s on the wait is over before anything of theirs has come in.
  for (const pause of [1_840, 1_880, 1_920]) {
    const it = await startCall();
    await it.go(3_000, { talks: true });
    await it.go(pause - 800);
    it.words("model", "Got it.");
    await it.go(800, { voice: true });
    await it.go(3_000, { talks: true, voice: true });
    assert.deepEqual(it.played, [], `a pause of ${pause} ms`);
    it.done();
  }
});

// The site's own rule had this fault (zygstinct #4627): the answer to what they said counted as the news being told.
test("news they talked over is told again, though the answer to them was heard; news they heard most of is not", async () => {
  for (const [heardMs, times] of [[0, 2], [400, 2], [3_000, 1]] as const) {
    const it = await startCall();
    await it.go(9_000);
    it.call.tellWhenQuiet("The report is ready.");
    const told = () => it.notes.filter((note) => note.includes("The report is ready.")).length;
    await it.go(1_000);
    assert.equal(told(), 1);
    if (heardMs) await it.go(heardMs, { voice: true });
    await it.go(1_000, { talks: true });
    await it.go(1_000, { talks: true, voice: true });
    // The answer begins at once, before the wait is over and anything is dropped.
    await it.go(400);
    await it.go(3_000, { voice: true });
    await it.go(14_000);
    assert.equal(told(), times, `${heardMs} ms of it heard`);
    it.done();
  }
});

// Real calls, 2026-12-23: it told news after a quiet, they began to speak in the same moment, and it talked on over them for 0.8 to 1.6 s.
test("when both begin after a long quiet it stops at once, as it does in the middle of a talk", async () => {
  for (const quiet of [1_000, 15_000, 60_000])
    for (const lead of [0, 240, 480]) {
      const it = await startCall();
      // Its voice comes ahead of the speakers, as it does over a line.
      const ahead = () => {
        for (let piece = 0; piece < 10; piece += 1) it.say();
      };
      ahead();
      await it.go(3_000, { voice: true });
      await it.go(quiet);
      ahead();
      await it.go(lead, { voice: true });
      const from = it.now();
      const flushes = it.flushed.length;
      await it.go(1_000, { voice: true, talks: true });
      const stopped = (it.flushed[flushes] ?? Infinity) - from;
      assert.ok(stopped <= 160, `${quiet} ms of quiet, ${lead} ms into its words: it stopped after ${stopped} ms`);
      it.done();
    }
});

for (const [how, before] of [["came faster than it plays", 0], ["was held back by a short sound of theirs", 200]] as const)
  test(`the host is told that a turn is over once it was heard, when it ${how}`, async () => {
    const seen: string[] = [];
    const it = await startCall(true, undefined, undefined, ({ type }) => void ((type === "audio" || type === "turn_complete") && seen.at(-1) !== type && seen.push(type)));
    await it.go(1_000);
    if (before) await it.go(before, { talks: true });
    seen.length = 0;
    it.words("model", "First we pick the dates.");
    for (let piece = 0; piece < 75; piece += 1) it.say();
    it.over();
    await it.go(2_000);
    assert.equal(seen.at(-1), "audio", "it is still talking");
    await it.go(4_000);
    assert.equal(seen.at(-1), "turn_complete");
    const ends = seen.length;
    await it.go(4_000);
    assert.equal(seen.length, ends, "told once");
    it.done();
  });

test("a reply whose end the line has not told yet is over when they say something new, before their words, and after a while of quiet", async () => {
  const seen: string[] = [];
  const it = await startCall(true, undefined, undefined, (event) => void ((event.type === "turn_complete" || (event.type === "transcript" && event.who === "person")) && seen.push(event.type)));
  await it.go(1_000);
  it.words("model", "Paris.");
  await it.go(1_000, { voice: true });
  await it.go(2_000);
  assert.deepEqual(seen, []);
  it.words("user", "How many days are there in a week?");
  assert.deepEqual(seen, ["turn_complete", "transcript"]);
  await it.go(2_000);
  it.words("model", "Seven.");
  await it.go(1_000, { voice: true });
  await it.go(4_000);
  assert.equal(seen.length, 2);
  await it.go(2_000);
  assert.deepEqual(seen, ["turn_complete", "transcript", "turn_complete"]);
  it.over();
  await it.go(2_000);
  assert.equal(seen.length, 3, "told once, also when the line says it late");
  it.done();
});

test("a reply whose first words come before its sound is not over with them, however long ago the last one was", async () => {
  const seen: string[] = [];
  const it = await startCall(true, undefined, undefined, ({ type }) => void (type === "turn_complete" && seen.push(type)));
  await it.go(1_000);
  it.words("model", "Paris.");
  await it.go(1_000, { voice: true });
  it.over();
  await it.go(9_000);
  assert.equal(seen.length, 1);
  it.words("model", "Let's");
  await it.go(1_000);
  assert.equal(seen.length, 1, "it has only begun");
  await it.go(1_000, { voice: true });
  it.over();
  await it.go(3_000);
  assert.equal(seen.length, 2);
  it.done();
});

test("a reply is not over while he has not begun on what a tool brought at once", async () => {
  const seen: string[] = [];
  const it = await startCall(true, undefined, undefined, ({ type }) => void (type === "turn_complete" && seen.push(type)));
  await it.go(1_000);
  it.words("model", "Let me check.");
  await it.go(1_000, { voice: true });
  it.toolsAnswerAtOnce();
  it.receive({ event_type: "function_call", call_id: "c1", name: "look", arguments: {} });
  await it.go(8_000);
  assert.deepEqual(seen, []);
  it.words("model", "Seven parcels.");
  await it.go(1_000, { voice: true });
  it.over();
  await it.go(3_000);
  assert.deepEqual(seen, ["turn_complete"]);
  it.done();
});

test("the host is told of the end of a reply once: not in a pause of it, not while a tool of it runs, and not before what is held has played", async () => {
  const seen: string[] = [];
  const it = await startCall(true, undefined, undefined, ({ type }) => void ((type === "turn_complete" || type === "remote_voice") && seen.push(type)));
  await it.go(1_000);
  it.words("model", "First we pick the dates.");
  await it.go(1_000, { voice: true });
  // The words of the next phrase are there, its sound comes later.
  it.words("model", "Then the offer.");
  await it.go(2_500);
  assert.deepEqual(seen, []);
  await it.go(1_000, { voice: true });
  it.receive({ event_type: "function_call", call_id: "c1", name: "look", arguments: {} });
  await it.go(4_000);
  assert.deepEqual(seen, [], "the tool of it still runs");
  it.finish();
  await it.go(3_000);
  assert.deepEqual(seen, [], "and what it brought is not told yet");
  it.words("model", "Seven parcels.");
  for (let piece = 0; piece < 50; piece += 1) it.say();
  it.over();
  await it.go(1_000);
  assert.deepEqual(seen, []);
  await it.go(3_000);
  assert.deepEqual(seen, ["turn_complete"]);
  it.over();
  await it.go(3_000);
  assert.deepEqual(seen, ["turn_complete"]);
  it.done();
});

