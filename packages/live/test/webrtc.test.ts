import assert from "node:assert/strict";
import { mock, test, type TestContext } from "node:test";
import { hostCall, type HostOptions } from "../src/host.js";
import { flush, NOW, type Message } from "./stand-in.js";

class Channel {
  readyState = "open";
  label = "events";
  onopen: (() => void) | null = null;
  onmessage: ((event: { data: string }) => void) | null = null;
  onclose: (() => void) | null = null;
  readonly sent: Message[] = [];
  send(raw: string) {
    this.sent.push(JSON.parse(raw));
  }
  close() {
    this.readyState = "closed";
  }
  receive(message: Message) {
    this.onmessage?.({ data: JSON.stringify(message) });
  }
}

/** A page with WebRTC. `mic.allow` answers the microphone's prompt; `voice.loud` is what the page hears of the call. */
function page(t: TestContext, options: Partial<HostOptions> = {}) {
  mock.timers.enable({ apis: ["setTimeout", "setInterval", "Date"], now: NOW });
  const track = { enabled: true, stop() {} };
  const voice = { loud: false, packets: 1, arriving: true };
  const contexts: Context[] = [];
  const elements: { autoplay: boolean; paused: boolean; onpause: (() => void) | null; plays: number }[] = [];
  const late: number[] = [];
  const problems: string[] = [];
  let onBlock: (pcm: Float32Array) => void = () => {};
  let allowed = true;
  const peers: { channel: Channel; heard: boolean | undefined; closed: boolean; tracks: unknown[] }[] = [];
  let allow: (stream: MediaStream) => void = () => {};
  const node = { connect() {} };
  class Peer {
    iceGatheringState = "complete";
    connectionState = "connected";
    localDescription = { sdp: "offer" };
    ontrack: ((event: unknown) => void) | null = null;
    ondatachannel: ((event: unknown) => void) | null = null;
    readonly mine: (typeof peers)[number] = { channel: new Channel(), heard: undefined, closed: false, tracks: [] };
    constructor() {
      peers.push(this.mine);
    }
    addTrack(added: { enabled: boolean }) {
      this.mine.heard = added.enabled;
      this.mine.tracks.push(added);
      return { replaceTrack: async (track: unknown) => void this.mine.tracks.push(track) };
    }
    async getStats() {
      if (voice.arriving) voice.packets += 25;
      return new Map([["in", { type: "inbound-rtp", packetsReceived: voice.packets }]]);
    }
    addTransceiver() {
      return { sender: { replaceTrack: async () => {} } };
    }
    createDataChannel() {}
    async createOffer() {
      return {};
    }
    async setLocalDescription() {}
    async setRemoteDescription() {
      this.ontrack?.({ track: { kind: "audio" } });
      this.ondatachannel?.({ channel: this.mine.channel });
      this.mine.channel.receive({ event_type: "interaction.connected" });
    }
    close() {
      this.mine.closed = true;
    }
  }
  class Context {
    state = "running";
    onstatechange: (() => void) | null = null;
    sampleRate = 16_000;
    destination = "speakers";
    audioWorklet = { addModule: async () => {} };
    constructor() {
      contexts.push(this);
    }
    get currentTime() {
      return Date.now() / 1_000;
    }
    resume = async () => {
      if (!allowed) throw new Error("NotAllowedError");
      this.state = "running";
    };
    close = async () => void (this.state = "closed");
    createMediaStreamSource = () => node;
    createMediaStreamDestination = () => ({ stream: { getAudioTracks: () => ["late words"] } });
    createBuffer = (_: number, length: number) => {
      const samples = new Float32Array(length);
      return { getChannelData: () => samples };
    };
    createBufferSource = () => {
      const source = { buffer: null as { getChannelData(): Float32Array } | null, onended: null, connect: () => {}, stop: () => {}, start: () => void late.push(Math.round(Math.abs(source.buffer!.getChannelData()[0]!) * 32_768)) };
      return source;
    };
    createAnalyser = () => ({ fftSize: 32, getFloatTimeDomainData: (into: Float32Array) => void into.fill(voice.loud ? 0.1 : 0) });
  }
  const globals = {
    AudioContext: Context,
    AudioWorkletNode: class {
      port = {
        set onmessage(listener: ((event: { data: Float32Array }) => void) | null) {
          onBlock = (data) => listener?.({ data });
        },
      };
    },
    Audio: class {
      srcObject = null;
      autoplay = false;
      paused = false;
      plays = 0;
      onpause: (() => void) | null = null;
      constructor() {
        elements.push(this);
      }
      play = async () => {
        this.plays += 1;
        if (!allowed) throw new Error("NotAllowedError");
        this.paused = false;
      };
    },
    MediaStream: class {},
    RTCPeerConnection: Peer,
    fetch: async () => ({ ok: true, json: async () => ({ answer_sdp: "answer" }) }),
  };
  const before = Object.fromEntries(Object.keys(globals).map((name) => [name, Object.getOwnPropertyDescriptor(globalThis, name)]));
  for (const [name, value] of Object.entries(globals)) Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
  const call = hostCall({
    sight: "none",
    tapUrl: "tap.js",
    microphone: () => new Promise((resolve) => void (allow = resolve)),
    ticket: async () => ({ protocol: "interactions", model: "m", socketUrl: "wss://line.test/live", token: "t", interactionId: "i", inputRate: 16_000, outputRate: 24_000 }),
    retryDelay: async () => {},
    on: { problem: (error) => void problems.push(error instanceof Error ? error.message : String(error)) },
    ...options,
  });
  t.after(() => {
    call.end();
    for (const [name, was] of Object.entries(before)) was ? Object.defineProperty(globalThis, name, was) : Reflect.deleteProperty(globalThis, name);
    mock.timers.reset();
  });
  const pass = async (ms: number) => {
    for (let at = 0; at < ms; at += 50) {
      mock.timers.tick(50);
      await flush();
    }
  };
  const say = async (levels: readonly number[]) => {
    for (const level of levels) {
      onBlock(new Float32Array(640).fill(level / 32_767));
      mock.timers.tick(40);
      await flush();
    }
  };
  return { allowSound: (yes: boolean) => void (allowed = yes), call, contexts, elements, late, pass, peers, problems, say, track, voice, allow: () => (allow({ getTracks: () => [track], getAudioTracks: () => [track] } as unknown as MediaStream), pass(100)) };
}

test("muted while the microphone's prompt is open, nothing of the person goes out", async (t) => {
  const { allow, call, peers, track } = page(t);
  void call.start();
  await flush();
  call.setMuted(true);
  await allow();
  assert.equal(call.getState().phase, "live");
  assert.equal(call.getState().muted, true);
  assert.equal(peers[0]?.heard, false, "the track was already quiet when the line got it");
  assert.equal(track.enabled, false);
  call.setMuted(false);
  assert.equal(track.enabled, true);
});

test("an answer given to a channel that is closing goes out on the next line", async (t) => {
  let finish: (result: Record<string, unknown>) => void = () => {};
  const { allow, call, pass, peers } = page(t, { tools: { look_up: { run: () => new Promise((resolve) => void (finish = resolve)) } } });
  void call.start();
  await flush();
  await allow();
  const { channel } = peers[0]!;
  channel.receive({ event_type: "function_call", call_id: "c1", name: "look_up", arguments: {} });
  await flush();
  channel.readyState = "closing";
  finish({ ok: true, found: 7 });
  await flush();
  channel.onclose?.();
  await pass(200);
  assert.equal(call.getState().phase, "live");
  assert.equal(peers.length, 2);
  assert.deepEqual(peers[1]!.channel.sent.map(({ event_type, call_id, result }) => ({ event_type, call_id, result })), [{ event_type: "function_result", call_id: "c1", result: { ok: true, found: 7 } }]);
});

test("when Google ends the conversation the voice in the browser's buffer is heard first", async (t) => {
  const { allow, call, pass, peers, voice } = page(t);
  void call.start();
  await flush();
  await allow();
  voice.loud = true;
  await pass(500);
  assert.equal(call.getState().speaking, true);
  peers[0]!.channel.receive({ event_type: "interaction.completed" });
  peers[0]!.channel.onclose?.();
  await pass(1_000);
  assert.equal(call.getState().phase, "live");
  assert.equal(peers[0]!.closed, false);
  voice.loud = false;
  await pass(2_000);
  assert.equal(call.getState().phase, "ended");
  assert.equal(peers[0]!.closed, true);
  assert.equal(peers.length, 1);
});

test("over WebRTC the words said while the line was down go in through the audio track, then the microphone does", async (t) => {
  const { allow, call, late, pass, peers, say, track, voice } = page(t);
  void call.start();
  await flush();
  await allow();
  await say(Array<number>(80).fill(20));
  // The network is gone: nothing arrives, and the channel closes only two seconds later.
  voice.arriving = false;
  await say(Array.from({ length: 50 }, (_, index) => 4_000 + 10 * index));
  peers[0]!.channel.onclose?.();
  voice.arriving = true;
  await pass(100);
  assert.equal(peers.length, 2);
  assert.deepEqual(peers[1]!.tracks, [track, "late words"]);
  await say(Array<number>(100).fill(20));
  const loud = late.filter((level) => level > 1_000);
  assert.ok(loud.length >= 48 && loud.length <= 63, String(loud.length));
  assert.deepEqual(loud, loud.toSorted((a, b) => a - b), "in order, none twice");
  assert.deepEqual(peers[1]!.tracks, [track, "late words", track], "the live microphone again");
});

test("over WebRTC a connection that brings no sound for ten seconds is dropped", async (t) => {
  const { allow, call, pass, peers, voice } = page(t);
  void call.start();
  await flush();
  await allow();
  await pass(20_000);
  assert.equal(peers.length, 1);
  voice.arriving = false;
  await pass(12_000);
  assert.equal(peers.length, 2);
});

test("sound the browser paused starts again by itself, or with the next gesture, and the person is told once", async (t) => {
  const listeners = new Map<string, () => void>();
  const listening = { addEventListener: (name: string, listener: () => void) => void listeners.set(name, listener), removeEventListener: (name: string) => void listeners.delete(name) };
  for (const [name, value] of Object.entries(listening)) Object.defineProperty(globalThis, name, { value, configurable: true });
  t.after(() => {
    for (const name of Object.keys(listening)) Reflect.deleteProperty(globalThis, name);
  });
  const { allow, allowSound, call, contexts, elements, pass, problems } = page(t);
  void call.start();
  await flush();
  await allow();
  assert.equal(elements[0]!.autoplay, true);
  const [mic, player] = contexts;
  const interrupt = () => {
    mic!.state = player!.state = "interrupted";
    elements[0]!.paused = true;
    player!.onstatechange?.();
    elements[0]!.onpause?.();
  };
  interrupt();
  await pass(2_000);
  assert.deepEqual([mic!.state, player!.state, elements[0]!.paused], ["running", "running", false]);
  assert.deepEqual(problems, []);
  allowSound(false);
  interrupt();
  await pass(3_000);
  interrupt();
  await pass(3_000);
  assert.equal(player!.state, "interrupted");
  assert.equal(problems.length, 1);
  allowSound(true);
  listeners.get("pointerdown")?.();
  await flush();
  assert.deepEqual([mic!.state, player!.state, elements[0]!.paused], ["running", "running", false]);
  call.end();
  assert.equal(listeners.size, 0);
});
