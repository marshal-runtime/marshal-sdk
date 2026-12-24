import assert from "node:assert/strict";
import { mock, type TestContext } from "node:test";
import { hostCallOn, type HostOptions } from "../src/host.js";
import { base64FromBytes } from "../src/pcm.js";
import type { LiveTicket } from "../src/wire.js";

export type Message = Record<string, any>;
export const NOW = 1_000_000;
export const flush = async () => {
  for (let turn = 0; turn < 40; turn += 1) await Promise.resolve();
};

export class FakeSocket {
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
export async function start(t: TestContext, options: Partial<HostOptions> = {}, protocol: LiveTicket["protocol"] = "interactions", expiresAt?: string) {
  mock.timers.enable({ apis: ["setTimeout", "setInterval", "Date"], now: NOW });
  FakeSocket.all = [];
  mock.property(globalThis, "WebSocket", FakeSocket as unknown as typeof WebSocket);
  const played: number[] = [];
  const asked: unknown[] = [];
  const device = { flushed: 0, stopped: 0, mic: (_: Int16Array) => {} };
  const call = hostCallOn({
    ticket: async (carry) => {
      asked.push(carry);
      return { protocol, model: "m", socketUrl: "wss://line.test/live", token: `t${asked.length}`, interactionId: `i${asked.length}`, inputRate: 16_000, outputRate: 24_000, ...(expiresAt ? { expiresAt } : {}) };
    },
    retryDelay: async () => {},
    sight: "none",
    ...options,
  }, {
    device: { start: async (onBlock) => void (device.mic = onBlock), play: (pcm) => void played.push(new Int16Array(pcm)[0] ?? 0), flush: () => void (device.flushed += 1), stop: () => void (device.stopped += 1) },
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
export const sound = (level: number) => ({ event_type: "output.audio.append", data: base64FromBytes(new Int16Array(960).fill(level)) });
