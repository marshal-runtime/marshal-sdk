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
  const voice = { loud: false };
  const peers: { channel: Channel; heard: boolean | undefined; closed: boolean }[] = [];
  let allow: (stream: MediaStream) => void = () => {};
  const node = { connect() {} };
  class Peer {
    iceGatheringState = "complete";
    connectionState = "connected";
    localDescription = { sdp: "offer" };
    ontrack: ((event: unknown) => void) | null = null;
    ondatachannel: ((event: unknown) => void) | null = null;
    readonly mine: (typeof peers)[number] = { channel: new Channel(), heard: undefined, closed: false };
    constructor() {
      peers.push(this.mine);
    }
    addTrack(added: { enabled: boolean }) {
      this.mine.heard = added.enabled;
      return { replaceTrack: async () => {} };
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
  const globals = {
    AudioContext: class {
      sampleRate = 48_000;
      currentTime = 0;
      audioWorklet = { addModule: async () => {} };
      resume = async () => {};
      close = async () => {};
      createMediaStreamSource = () => node;
      createAnalyser = () => ({ fftSize: 32, getFloatTimeDomainData: (into: Float32Array) => void into.fill(voice.loud ? 0.1 : 0) });
    },
    AudioWorkletNode: class {
      port = { onmessage: null };
    },
    Audio: class {
      srcObject = null;
      play = async () => {};
    },
    MediaStream: class {},
    RTCPeerConnection: Peer,
    fetch: async () => ({ ok: true, json: async () => ({ answer_sdp: "answer" }) }),
  };
  const before = Object.fromEntries(Object.keys(globals).map((name) => [name, Object.getOwnPropertyDescriptor(globalThis, name)]));
  for (const [name, value] of Object.entries(globals)) Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
  const call = hostCall({
    tapUrl: "tap.js",
    microphone: () => new Promise((resolve) => void (allow = resolve)),
    ticket: async () => ({ protocol: "interactions", model: "m", socketUrl: "wss://line.test/live", token: "t", interactionId: "i", inputRate: 16_000, outputRate: 24_000 }),
    retryDelay: async () => {},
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
  return { call, pass, peers, track, voice, allow: () => (allow({ getTracks: () => [track], getAudioTracks: () => [track] } as unknown as MediaStream), pass(100)) };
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
