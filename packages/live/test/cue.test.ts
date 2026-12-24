import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { cueSound } from "../src/cue.js";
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
    assert.equal(call.pictures, 3, "and twice more, since nothing else tells of it");
    assert.equal(call.cues + call.played, 0, "nothing is played in the person's place");
    if (!carriesSound) assert.equal(call.mic, call.said, "every block of the microphone goes out");
    assert.deepEqual(call.words, ["Why isn't it active?"], "no words of the person's are taken for a cue");
  });

test("a line plays the cue unless it is told not to", async (t) => {
  const call = await showCard(t, {});
  assert.equal(call.shownWhileSpeaking, 0, "the card waits for quiet");
});
