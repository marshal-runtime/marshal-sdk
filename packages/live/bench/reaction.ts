/**
 * How fast a Live model turns speech into a tool call, through the real line (src/line.ts). Recorded English speech goes up at the pace it was spoken.
 * Times are from the last loud block of the recording; a negative one means the model acted while the person was still talking.
 */
import { execFileSync } from "node:child_process";
import { appendFileSync, existsSync, readFileSync } from "node:fs";
import { openLine, type LiveSocket } from "../src/line.js";
import { mintLiveCall, type LiveTool } from "../src/mint.js";
import { rmsOf } from "../src/pcm.js";
import type { LiveEvent } from "../src/wire.js";

const [, , out = "", repsArg = "3"] = process.argv;
const key = process.env.LITELLM_API_KEY || execFileSync("gcloud", ["secrets", "versions", "access", "latest", "--secret", "zs-litellm-key", "--project", "zyg-ecom-zygstinct"], { encoding: "utf8" }).trim();
const gateway = { base: "https://litellm.nolos.io", key };
const SAY: Record<string, string> = {
  short: "Open the orders page.",
  form: "Set the size to large and place the order.",
  long: "Open the orders page, then show me only the unpaid ones, and after that export them to a spreadsheet for my accountant.",
};
const tools: LiveTool[] = [
  { name: "do", description: "Carries out one step on the person's screen: open, click, type, choose, scroll. Returns what the screen shows after.", parameters: { type: "object", properties: { goal: { type: "string", description: "The step, in plain words" } }, required: ["goal"] } },
  { name: "stop", description: "Stops the step that is running.", parameters: { type: "object", properties: {} } },
];
const PLAIN = "You control the person's computer for them while you talk. Use your tools to do what they ask. The screen shows a shop's admin: Home, Orders, Products, Customers, and an order form with size and a Place order button.";
const EAGER = PLAIN + " Act the moment the first step is clear, even while they are still speaking: call do for it at once and keep listening, then call do again for each next step as you hear it. Do not speak before you act; the screen shows them what you did. Speak only when they ask something or a step fails, in a few words.";
const configs = [
  { id: "duplex-low-plain", model: "gemini-live-duplex-1", thinking: "low", instructions: PLAIN },
  { id: "duplex-low-eager", model: "gemini-live-duplex-1", thinking: "low", instructions: EAGER },
  { id: "duplex-minimal-eager", model: "gemini-live-duplex-1", thinking: "minimal", instructions: EAGER },
  { id: "4live-eager", model: "gemini-4-live", thinking: undefined, instructions: EAGER },
] as const;

function speech(name: string): Int16Array {
  const base = `${out}/speech/${name}`;
  if (!existsSync(base + ".wav")) {
    execFileSync("say", ["-v", "Samantha", "-o", base + ".aiff", SAY[name] ?? ""]);
    execFileSync("afconvert", ["-f", "WAVE", "-d", "LEI16@16000", "-c", "1", base + ".aiff", base + ".wav"]);
  }
  const file = readFileSync(base + ".wav");
  const at = file.indexOf("data") + 8;
  return new Int16Array(file.buffer.slice(file.byteOffset + at, file.byteOffset + file.length - ((file.length - at) % 2)));
}

async function run(config: (typeof configs)[number], name: string, rep: number): Promise<void> {
  const row: Record<string, unknown> = { config: config.id, say: name, rep };
  try {
    const t0 = Date.now();
    const ticket = await mintLiveCall(gateway, { model: config.model, instructions: config.instructions, tools, ...(config.thinking ? { thinking: config.thinking } : {}) });
    row.mintMs = Date.now() - t0;
    const pcm = speech(name);
    const BLOCK = 640;
    let endAt = Infinity;
    const calls: { at: number; name: string; goal: unknown }[] = [];
    const heard: { at: number; interim: boolean; text: string }[] = [];
    let voiceAt = 0;
    let line: Awaited<ReturnType<typeof openLine>> | undefined;
    const onEvent = (event: LiveEvent) => {
      const at = Date.now();
      if (event.type === "tool_calls")
        for (const call of event.calls) {
          calls.push({ at, name: call.name, goal: call.args.goal });
          setTimeout(() => line?.results([{ id: call.id, name: call.name, result: { ok: true, screen: "Done. The screen shows it." } }]), 300);
        }
      if (event.type === "transcript" && event.who === "person") heard.push({ at, interim: event.interim, text: event.text });
      if (event.type === "remote_voice" && event.speaking && !voiceAt) voiceAt = at;
      if (event.type === "error") row.lineError = event.message;
    };
    const t1 = Date.now();
    line = await openLine({ ticket, createSocket: (url) => new WebSocket(url) as unknown as LiveSocket, onEvent, onDrop: (why) => (row.drop = why) });
    row.connectMs = Date.now() - t1;
    await new Promise((resolve) => setTimeout(resolve, 600));
    const start = Date.now();
    let lastLoud = 0;
    for (let i = 0; i * BLOCK < pcm.length; i += 1) {
      const block = pcm.slice(i * BLOCK, (i + 1) * BLOCK);
      if (rmsOf(block) > 300) lastLoud = i + 1;
    }
    endAt = start + lastLoud * 40;
    row.speechMs = lastLoud * 40;
    for (let i = 0; i * BLOCK < pcm.length; i += 1) {
      const wait = start + i * 40 - Date.now();
      if (wait > 0) await new Promise((resolve) => setTimeout(resolve, wait));
      line.audio(pcm.slice(i * BLOCK, (i + 1) * BLOCK));
    }
    await new Promise((resolve) => setTimeout(resolve, name === "long" ? 14_000 : 8_000));
    line.close();
    row.calls = calls.map((call) => ({ ms: call.at - endAt, name: call.name, goal: call.goal }));
    row.firstCallMs = calls[0] ? calls[0].at - endAt : null;
    row.voiceMs = voiceAt ? voiceAt - endAt : null;
    row.firstHeardMs = heard[0] ? heard[0].at - endAt : null;
    row.heardPieces = heard.length;
    row.interims = heard.filter((piece) => piece.interim).length;
  } catch (error) {
    row.error = error instanceof Error ? `${error.message} ${(error as { detail?: string }).detail ?? ""}` : String(error);
  }
  appendFileSync(`${out}/reaction.jsonl`, JSON.stringify(row) + "\n");
}

for (const name of Object.keys(SAY)) speech(name);
await Promise.all(
  configs.map(async (config) => {
    for (let rep = 1; rep <= Number(repsArg); rep += 1) for (const name of Object.keys(SAY)) await run(config, name, rep);
  }),
);
console.log("finished");
