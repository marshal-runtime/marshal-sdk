import assert from "node:assert/strict";
import { mock, test, type TestContext } from "node:test";
import { hostCall, type HostOptions } from "../src/host.js";
import { base64FromBytes } from "../src/pcm.js";
import type { LiveTicket } from "../src/wire.js";

type Message = Record<string, any>;
const NOW = 1_000_000;
const flush = async () => {
  for (let turn = 0; turn < 40; turn += 1) await Promise.resolve();
};

class FakeSocket {
  static all: FakeSocket[] = [];
  readyState = 1;
  binaryType = "arraybuffer";
  onopen: ((event: Event) => void) | null = null;
  onmessage: ((event: MessageEvent) => void) | null = null;
  onclose: ((event: CloseEvent) => void) | null = null;
  onerror: ((event: Event) => void) | null = null;
  readonly sent: Message[] = [];
  constructor(readonly url: string) {
    FakeSocket.all.push(this);
  }
  send(data: string) {
    this.sent.push(JSON.parse(data));
  }
  close() {
    this.readyState = 3;
  }
  receive(message: Message) {
    this.onmessage?.({ data: JSON.stringify(message) } as MessageEvent);
  }
  async open(message: Message = { event_type: "interaction.connected" }) {
    this.onopen?.({} as Event);
    this.receive(message);
    await flush();
  }
  async drop(code = 1000) {
    this.readyState = 3;
    this.onclose?.({ code, reason: "" } as CloseEvent);
    await flush();
  }
  types() {
    return this.sent.map((message) => message.event_type).filter((type) => type !== "input.audio.append");
  }
}

/** A hosted call on a stand-in line and a stand-in device. */
async function start(t: TestContext, options: Partial<HostOptions> = {}, protocol: LiveTicket["protocol"] = "interactions", expiresAt?: string) {
  mock.timers.enable({ apis: ["setTimeout", "setInterval", "Date"], now: NOW });
  FakeSocket.all = [];
  mock.property(globalThis, "WebSocket", FakeSocket as unknown as typeof WebSocket);
  const played: number[] = [];
  const asked: unknown[] = [];
  const device = { flushed: 0, stopped: 0 };
  const call = hostCall({
    ticket: async (carry) => {
      asked.push(carry);
      return { protocol, model: "m", socketUrl: "wss://line.test/live", token: `t${asked.length}`, interactionId: `i${asked.length}`, inputRate: 16_000, outputRate: 24_000, ...(expiresAt ? { expiresAt } : {}) };
    },
    device: { start: async () => {}, play: (pcm) => void played.push(new Int16Array(pcm)[0] ?? 0), flush: () => void (device.flushed += 1), stop: () => void (device.stopped += 1) },
    retryDelay: async () => {},
    ...options,
  });
  t.after(() => {
    call.end();
    mock.timers.reset();
    mock.restoreAll();
  });
  const started = call.start();
  await flush();
  await FakeSocket.all[0]!.open(protocol === "bidi" ? { setupComplete: {} } : undefined);
  await started;
  assert.equal(call.getState().phase, "live");
  return { call, played, asked, device, line: (index: number) => FakeSocket.all[index]!, lines: () => FakeSocket.all.length };
}
const sound = (level: number) => ({ event_type: "output.audio.append", data: base64FromBytes(new Int16Array(960).fill(level)) });

test("the voice is played as it comes, silence too, and nothing cuts it on Duplex", async (t) => {
  const { call, device, line, played } = await start(t);
  const levels = [4_000, 3, 3, 5_000, 2, 6_000];
  mock.timers.tick(2_000);
  for (const level of levels) line(0).receive(sound(level));
  line(0).receive({ event_type: "output.interrupted" });
  assert.deepEqual(played, levels);
  assert.equal(device.flushed, 0);
  assert.deepEqual(call.sound(), { transport: "websocket", behindMs: 290 });
});

test("a device gets every word of a voice that is far ahead, and less of its silence", async (t) => {
  const { line, played } = await start(t);
  for (let word = 1; word <= 10; word += 1) {
    for (let count = 0; count < 5; count += 1) line(0).receive(sound(4_000 + word));
    for (let count = 0; count < 10; count += 1) line(0).receive(sound(3));
  }
  for (let at = 0; at < 6_000; at += 20) mock.timers.tick(20);
  assert.deepEqual(played.filter((level) => level > 3), Array.from({ length: 50 }, (_, index) => 4_001 + Math.floor(index / 5)));
  const silent = played.length - 50;
  assert.ok(silent >= 20 && silent < 60, String(silent));
});

test("gemini-4-live, which says that it was interrupted, is silenced", async (t) => {
  const { device, line } = await start(t, {}, "bidi");
  line(0).receive({ serverContent: { interrupted: true } });
  assert.equal(device.flushed, 1);
});

test("a dropped line goes back to the same interaction, and a tool that ran meanwhile is answered there", async (t) => {
  let finish: (result: Record<string, unknown>) => void = () => {};
  let signal: AbortSignal | undefined;
  const { asked, call, device, line, lines } = await start(t, {
    tools: {
      look_up: {
        run: (_args, context) => {
          signal = context.signal;
          return new Promise((resolve) => void (finish = resolve));
        },
      },
    },
  });
  line(0).receive({ event_type: "function_call", call_id: "c1", name: "look_up", arguments: {} });
  await flush();
  line(0).receive({ event_type: "interaction.requires_reconnection" });
  await line(0).drop();
  assert.equal(call.getState().phase, "reconnecting");
  finish({ ok: true, found: 7 });
  await flush();
  assert.equal(lines(), 2);
  assert.equal(line(1).url, line(0).url);
  await line(1).open();
  assert.equal(call.getState().phase, "live");
  assert.equal(asked.length, 1, "no second ticket");
  assert.equal(signal?.aborted, false);
  assert.deepEqual(line(1).types(), ["interaction.connect", "function_result"]);
  assert.deepEqual(line(1).sent.find((message) => message.event_type === "function_result")?.result, { ok: true, found: 7 });
  assert.equal(line(1).sent[0]?.id, "i1");
  assert.ok(!line(0).types().includes("interaction.complete"));
  assert.equal(device.flushed + device.stopped, 0, "the voice and the microphone go on");
});

test("when Google no longer has the interaction, the call goes on with a new one and what was said", async (t) => {
  const { asked, call, line, lines } = await start(t);
  line(0).receive({ event_type: "output.transcript.start", transcript_id: "a", source: "user" });
  line(0).receive({ event_type: "output.transcript.delta", transcript_id: "a", text: "Two red bikes." });
  await line(0).drop(1006);
  for (let index = 1; index <= 3; index += 1) {
    assert.equal(lines(), index + 1);
    line(index).onopen?.({} as Event);
    await line(index).drop(1008);
    assert.ok(!line(index).types().includes("interaction.complete"), "a try that failed must not end the interaction");
  }
  assert.equal(asked.length, 2);
  assert.deepEqual((asked[1] as { text: string }[]).map(({ text }) => text), ["Two red bikes."]);
  await line(4).open();
  assert.equal(line(4).sent[0]?.id, "i2");
  assert.equal(call.getState().phase, "live");
});

test("what he was saying as the line dropped is written down to its end", async (t) => {
  const { call, line } = await start(t);
  line(0).receive({ event_type: "output.transcript.start", transcript_id: "a", source: "model" });
  line(0).receive({ event_type: "output.transcript.delta", transcript_id: "a", text: "It arrives " });
  await line(0).drop();
  await line(1).open();
  line(1).receive({ event_type: "output.transcript.delta", transcript_id: "a", text: "on Thursday." });
  assert.deepEqual(call.getState().lines.map(({ text }) => text), ["It arrives on Thursday."]);
});

test("a ticket that has expired is not tried again", async (t) => {
  const { asked, line } = await start(t, {}, "interactions", new Date(NOW + 60_000).toISOString());
  mock.timers.tick(61_000);
  await line(0).drop();
  assert.equal(asked.length, 2);
  await line(1).open();
  assert.equal(line(1).sent[0]?.id, "i2");
});

test("what the person types while the line is down is told on the next one", async (t) => {
  const notes: string[] = [];
  const { call, line } = await start(t, { drawNote: (words) => (notes.push(words), null) });
  await line(0).drop();
  call.type("Make it blue");
  assert.deepEqual(notes, []);
  await line(1).open();
  assert.deepEqual(notes, ["The person typed: Make it blue"]);
});

test("a conversation Google has ended is not opened again", async (t) => {
  const { call, line, lines } = await start(t);
  line(0).receive({ event_type: "interaction.completed" });
  assert.equal(call.getState().phase, "ended");
  assert.equal(lines(), 1);
});

test("a page with WebRTC uses it for Duplex", async (t) => {
  mock.timers.enable({ apis: ["setTimeout", "setInterval", "Date"], now: NOW });
  const node = { connect() {}, port: { onmessage: null } };
  class Context {
    sampleRate = 48_000;
    currentTime = 0;
    audioWorklet = { addModule: async () => {} };
    resume = async () => {};
    close = async () => {};
    createMediaStreamSource = () => node;
  }
  let peers = 0;
  let sockets = 0;
  const globals = {
    AudioContext: Context,
    AudioWorkletNode: class {
      port = node.port;
    },
    RTCPeerConnection: class {
      constructor() {
        peers += 1;
        throw new Error("far enough");
      }
    },
    WebSocket: class {
      constructor() {
        sockets += 1;
      }
    },
  };
  const before = Object.fromEntries(Object.keys(globals).map((name) => [name, Object.getOwnPropertyDescriptor(globalThis, name)]));
  for (const [name, value] of Object.entries(globals)) Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
  t.after(() => {
    for (const [name, was] of Object.entries(before)) was ? Object.defineProperty(globalThis, name, was) : Reflect.deleteProperty(globalThis, name);
    mock.timers.reset();
  });
  const microphone = async () => ({ getTracks: () => [], getAudioTracks: () => [] }) as unknown as MediaStream;
  const call = hostCall({ microphone, tapUrl: "tap.js", ticket: async () => ({ protocol: "interactions", model: "m", socketUrl: "wss://line.test/live", token: "t", interactionId: "i", inputRate: 16_000, outputRate: 24_000 }) });
  const started = call.start();
  await flush();
  mock.timers.tick(1);
  await started;
  assert.equal(peers, 1);
  assert.equal(sockets, 0);
  assert.equal(call.getState().phase, "failed");
});
