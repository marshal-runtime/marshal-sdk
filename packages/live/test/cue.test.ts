import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { CUE_WORDS, cueSound, type Cue } from "../src/cue.js";
import { openLine, type LiveSocket } from "../src/line.js";
import { bytesFromBase64 } from "../src/pcm.js";

/** A line to a model that takes no text, which shows one card while the person speaks. The clock moves only when told to. */
async function showCard(t: TestContext, options: { cue?: boolean; carriesSound?: boolean }) {
  t.mock.timers.enable({ apis: ["setInterval", "setTimeout", "Date"], now: 1_000_000 });
  const sent: Int16Array[] = [];
  let pictures = 0;
  let played = 0;
  const words: string[] = [];
  const socket: LiveSocket = {
    readyState: 1,
    binaryType: "arraybuffer",
    ...(options.carriesSound ? { carriesSound: true, play: () => ((played += 1), Promise.resolve(true)) } : {}),
    onopen: null,
    onmessage: null,
    onclose: null,
    onerror: null,
    send(data) {
      const message = JSON.parse(String(data)) as { event_type: string; data?: string };
      if (message.event_type === "input.audio.append") sent.push(new Int16Array(bytesFromBase64(message.data ?? "")));
      else if (message.data) pictures += 1;
    },
    close() {},
  };
  const opening = openLine({
    ticket: { protocol: "interactions", model: "m", socketUrl: "wss://line.test", token: "t", interactionId: "i", inputRate: 16_000, outputRate: 24_000 },
    createSocket: () => socket,
    onEvent: (event) => void (event.type === "transcript" && words.push(event.text)),
    onDrop() {},
    drawNote: () => "card",
    ...(options.cue === undefined ? {} : { cue: options.cue }),
  });
  const receive = (message: Record<string, unknown>) => socket.onmessage?.({ data: JSON.stringify(message) } as MessageEvent);
  socket.onopen?.({} as Event);
  receive({ event_type: "interaction.connected" });
  const line = await opening;
  let said = 0;
  const mic = async (ms: number) => {
    for (let at = 0; at < ms; at += 40) {
      line.audio(new Int16Array(640).fill(4_000));
      said += 1;
      t.mock.timers.tick(40);
      await Promise.resolve();
    }
  };
  await mic(400);
  line.tell("The shop is read.");
  await Promise.resolve();
  await mic(200);
  const shownWhileSpeaking = pictures;
  receive({ event_type: "output.transcript.start", transcript_id: "p1", source: "user" });
  receive({ event_type: "output.transcript.delta", transcript_id: "p1", text: "Why isn't it active?" });
  await mic(4_000);
  const first = cueSound().slice(0, 640).join();
  return { shownWhileSpeaking, pictures, played, words, said, mic: sent.filter((block) => block.length === 640 && block[0] === 4_000).length, cues: sent.filter((block) => block.join() === first).length };
}

for (const carriesSound of [false, true])
  test(`a line without a cue shows the card at once and leaves the microphone alone${carriesSound ? " (sound on a track)" : ""}`, async (t) => {
    const call = await showCard(t, { cue: false, carriesSound });
    assert.equal(call.shownWhileSpeaking, 1, "the card goes up while the person speaks");
    assert.equal(call.pictures, 3, "and twice more");
    assert.equal(call.cues + call.played, 0, "nothing is played in the person's place");
    if (!carriesSound) assert.equal(call.mic, call.said, "every block of the microphone goes out");
    assert.deepEqual(call.words, ["Why isn't it active?"], "no words of the person's are taken for a cue");
  });

test("a line plays the cue unless it is told not to", async (t) => {
  const call = await showCard(t, {});
  assert.equal(call.shownWhileSpeaking, 0, "the card waits for quiet");
});

/** A line without a cue whose cards are their own words; each picture that goes out, with when it went. */
async function shownLine(t: TestContext) {
  t.mock.timers.enable({ apis: ["setInterval", "setTimeout", "Date"], now: 1_000_000 });
  const pictures: { at: number; words: string }[] = [];
  const socket: LiveSocket = {
    readyState: 1,
    binaryType: "arraybuffer",
    onopen: null,
    onmessage: null,
    onclose: null,
    onerror: null,
    send(data) {
      const message = JSON.parse(String(data)) as { stream_id?: string; data?: string };
      if (message.stream_id === "notes") pictures.push({ at: Date.now() - 1_000_000, words: message.data ?? "" });
    },
    close() {},
  };
  const opening = openLine({
    ticket: { protocol: "interactions", model: "m", socketUrl: "wss://line.test", token: "t", interactionId: "i", inputRate: 16_000, outputRate: 24_000 },
    createSocket: () => socket,
    onEvent() {},
    onDrop() {},
    drawNote: (words) => words,
    cue: false,
  });
  socket.onopen?.({} as Event);
  socket.onmessage?.({ data: JSON.stringify({ event_type: "interaction.connected" }) } as MessageEvent);
  const line = await opening;
  const pass = async (ms: number) => {
    for (let at = 0; at < ms; at += 50) {
      t.mock.timers.tick(50);
      await Promise.resolve();
    }
  };
  const tell = async (words: string, turn = true) => {
    line.tell(words, { turn });
    await Promise.resolve();
  };
  return { pictures, pass, tell };
}

test("without a cue a card goes up at once and twice more, a second apart, and then never again", async (t) => {
  const { pictures, pass, tell } = await shownLine(t);
  await tell("One");
  await pass(10_000);
  assert.deepEqual(pictures, [0, 1_050, 2_100].map((at) => ({ at, words: "One" })));
});

test("without a cue a newer card takes over at the next picture, with the one before it underneath and no older one", async (t) => {
  const { pictures, pass, tell } = await shownLine(t);
  await tell("One");
  await pass(500);
  await tell("Two");
  await pass(5_000);
  await tell("Three");
  await pass(5_000);
  const two = "Two\n\nAPP NOTE\nOne";
  const three = "Three\n\nAPP NOTE\nTwo";
  assert.deepEqual(pictures.map(({ words }) => words), ["One", two, two, two, three, three, three]);
  assert.deepEqual(pictures.slice(0, 4).map(({ at }) => at), [0, 1_050, 2_100, 3_150]);
});

test("without a cue what is only for memory waits for a card to act on, and the newest of it is shown", async (t) => {
  const { pictures, pass, tell } = await shownLine(t);
  await tell("Act");
  await tell("Old", false);
  await tell("New", false);
  await pass(10_000);
  const quiet = "Context only, don't speak about it.\nNew";
  assert.deepEqual(pictures.map(({ words }) => words), ["Act", "Act", "Act", quiet, quiet, quiet]);
});

test("words typed while the agent speaks get their card and cue once it pauses, and at once when it is silent", async (t) => {
  t.mock.timers.enable({ apis: ["setInterval", "setTimeout", "Date"], now: 1_000_000 });
  const cards: number[] = [];
  const cues: number[] = [];
  const first = cueSound("typed").slice(0, 640).join();
  const socket: LiveSocket = {
    readyState: 1,
    binaryType: "arraybuffer",
    onopen: null,
    onmessage: null,
    onclose: null,
    onerror: null,
    send(data) {
      const message = JSON.parse(String(data)) as { event_type: string; stream_id?: string; data?: string };
      if (message.stream_id === "notes") cards.push(Date.now() - 1_000_000);
      else if (message.event_type === "input.audio.append" && new Int16Array(bytesFromBase64(message.data ?? "")).join() === first) cues.push(Date.now() - 1_000_000);
    },
    close() {},
  };
  const opening = openLine({
    ticket: { protocol: "interactions", model: "m", socketUrl: "wss://line.test", token: "t", interactionId: "i", inputRate: 16_000, outputRate: 24_000 },
    createSocket: () => socket,
    onEvent() {},
    onDrop() {},
    drawNote: () => "card",
  });
  const receive = (message: Record<string, unknown>) => socket.onmessage?.({ data: JSON.stringify(message) } as MessageEvent);
  socket.onopen?.({} as Event);
  receive({ event_type: "interaction.connected" });
  const line = await opening;
  const voice = async (ms: number, level: number) => {
    const data = Buffer.from(new Int16Array(960).fill(level).buffer).toString("base64");
    for (let at = 0; at < ms; at += 40) {
      receive({ event_type: "output.audio.append", data });
      t.mock.timers.tick(40);
      await Promise.resolve();
    }
  };
  await voice(1_000, 9_000);
  line.tell("The person typed: how many?", { now: true });
  await voice(3_000, 9_000);
  assert.deepEqual([cards.length, cues.length], [0, 0], "nothing goes into his sentence");
  await voice(5_000, 0);
  assert.equal(cues.length, 1);
  assert.ok(cues[0]! >= 4_000 && cues[0]! < 5_200, `the cue came at ${cues[0]}`);
  assert.ok(cues[0]! - cards[0]! <= 100, "the card and its cue go together");
  line.tell("The person typed: and now?", { now: true });
  const typedAt = Date.now() - 1_000_000;
  await voice(2_000, 0);
  assert.ok(cues[1]! - typedAt < 300, "he was silent: at once");
  await voice(2_000, 9_000);
  line.tell("The person typed: in a long story?", { now: true });
  await voice(30_000, 9_000);
  assert.equal(cues.length, 2, "not into a story he goes on telling");
  await voice(2_000, 0);
  assert.equal(cues.length, 3, "at the end of it");
});

test("what the person typed is asked for in words of its own, and news keeps the cue for a new card", async (t) => {
  t.mock.timers.enable({ apis: ["setInterval", "setTimeout", "Date"], now: 1_000_000 });
  const typed = cueSound("typed");
  const news = cueSound();
  const blocks: string[] = [];
  const socket: LiveSocket = {
    readyState: 1,
    binaryType: "arraybuffer",
    onopen: null,
    onmessage: null,
    onclose: null,
    onerror: null,
    send(data) {
      const message = JSON.parse(String(data)) as { event_type: string; data?: string };
      if (message.event_type === "input.audio.append") blocks.push(new Int16Array(bytesFromBase64(message.data ?? "")).join());
    },
    close() {},
  };
  const opening = openLine({
    ticket: { protocol: "interactions", model: "m", socketUrl: "wss://line.test", token: "t", interactionId: "i", inputRate: 16_000, outputRate: 24_000 },
    createSocket: () => socket,
    onEvent() {},
    onDrop() {},
    drawNote: () => "card",
  });
  socket.onopen?.({} as Event);
  socket.onmessage?.({ data: JSON.stringify({ event_type: "interaction.connected" }) } as MessageEvent);
  const line = await opening;
  const played = async (words: string, options: { now?: boolean }) => {
    blocks.length = 0;
    line.tell(words, options);
    for (let at = 0; at < 6_000; at += 40) {
      await Promise.resolve();
      t.mock.timers.tick(40);
    }
    const whole = (sound: Int16Array) => Array.from({ length: Math.ceil(sound.length / 640) }, (_, index) => sound.slice(index * 640, (index + 1) * 640).join()).every((block) => blocks.includes(block));
    return { typed: whole(typed), news: whole(news) };
  };
  assert.deepEqual(await played("The person typed: how many?", { now: true }), { typed: true, news: false });
  assert.deepEqual(await played("The shop is read.", {}), { typed: false, news: true });
});

/** A line on which a cue has just been played; what the host is told of the person's words after it. */
async function afterCue(t: TestContext, cue: Cue) {
  t.mock.timers.enable({ apis: ["setInterval", "setTimeout", "Date"], now: 1_000_000 });
  const heard: string[] = [];
  const socket: LiveSocket = { readyState: 1, binaryType: "arraybuffer", onopen: null, onmessage: null, onclose: null, onerror: null, send() {}, close() {} };
  const opening = openLine({
    ticket: { protocol: "interactions", model: "m", socketUrl: "wss://line.test", token: "t", interactionId: "i", inputRate: 16_000, outputRate: 24_000 },
    createSocket: () => socket,
    onEvent: (event) => void ((event.type === "transcript" || event.type === "transcript_end") && heard.push(event.type === "transcript" ? event.text : "end")),
    onDrop() {},
    drawNote: () => "card",
  });
  const receive = (message: Record<string, unknown>) => socket.onmessage?.({ data: JSON.stringify(message) } as MessageEvent);
  socket.onopen?.({} as Event);
  receive({ event_type: "interaction.connected" });
  const line = await opening;
  const pass = async (ms: number) => {
    for (let at = 0; at < ms; at += 40) {
      await Promise.resolve();
      t.mock.timers.tick(40);
    }
  };
  line.tell("A card.", cue === "typed" ? { now: true } : cue === "said" ? { missed: { still: () => true, gone() {} } } : {});
  await pass(cue === "said" ? 1_400 : 400);
  const writes = (id: string, ...parts: string[]) => {
    receive({ event_type: "output.transcript.start", transcript_id: id, source: "user" });
    for (const text of parts) receive({ event_type: "output.transcript.delta", transcript_id: id, text });
    receive({ event_type: "output.transcript.stop", transcript_id: id });
  };
  return { heard, writes, pass };
}

test("what the person says after a cue in the same transcript is theirs, without the cue's words", async (t) => {
  const { heard, writes } = await afterCue(t, "news");
  // As it came on a real call (2026-12-25), where the whole sentence was dropped with the cue.
  writes("p1", " New", " card.", " Go", " ahead.", " This", " list", " go", " before", " my", " next", " meeting,", " so", " please", " press the", " Add");
  assert.equal(heard.slice(0, -1).join(""), " This list go before my next meeting, so please press the Add");
  assert.equal(heard.at(-1), "end");
});

test("a piece that holds the end of the cue and the person's first words is cut between them", async (t) => {
  const { heard, writes } = await afterCue(t, "news");
  writes("p1", " New card. Go ah", "ead. This list", " now");
  assert.deepEqual(heard, [" This list", " now", "end"]);
});

for (const [cue, written] of [["news", "New card. Go ahead."], ["typed", "Please answer what I just typed."], ["said", "Please answer what I just said."], ["said", "just said..."]] as const)
  test(`a cue that comes back by itself is nobody's words: "${written}"`, async (t) => {
    if (written.startsWith("Please") || cue === "news") assert.equal(written.split(" ").length, CUE_WORDS[cue]);
    const { heard, writes, pass } = await afterCue(t, cue);
    writes("p1", ...written.split(/(?= )/));
    assert.deepEqual(heard, []);
    await pass(5_000);
    writes("p2", "What sold best?");
    assert.deepEqual(heard, ["What sold best?", "end"], "the person's next transcript is whole");
  });
