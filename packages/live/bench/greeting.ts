/**
 * How long a call that is to speak first stays silent: from the open line to the first sound anyone can hear, with a silent microphone.
 * `said` is everything it says until `listen` seconds after that, so a second greeting shows.
 * node greeting.mjs <out> [calls] [listen] (<out>/setups.json: [{id, instructions, tools, opening}])
 */
import { execFileSync } from "node:child_process";
import { appendFileSync, readFileSync } from "node:fs";
import { openLine, type Line, type LiveSocket } from "../src/line.js";
import { mintLiveCall, type LiveSetup } from "../src/mint.js";
import { rmsOf } from "../src/pcm.js";

const [, , out = "", callsArg = "12", listenArg = "2"] = process.argv;
const key = process.env.LITELLM_API_KEY || execFileSync("gcloud", ["secrets", "versions", "access", "latest", "--secret", "zs-litellm-key", "--project", "zyg-ecom-zygstinct"], { encoding: "utf8" }).trim();
const setups = JSON.parse(readFileSync(`${out}/setups.json`, "utf8")) as (LiveSetup & { id: string })[];
const WAIT_MS = 40_000;
const AT_ONCE = 4;
const LOUD = 300;

async function greeting({ id, ...setup }: LiveSetup & { id: string }): Promise<void> {
  const row: Record<string, unknown> = { id };
  let line: Line | undefined;
  let mic: ReturnType<typeof setInterval> | undefined;
  try {
    const asked = Date.now();
    const ticket = await mintLiveCall({ base: "https://litellm.nolos.io", key }, setup);
    row.mintMs = Date.now() - asked;
    let openAt = 0;
    let said = "";
    const silent = new Int16Array(640);
    row.silentMs = await new Promise<number | null>((resolve, reject) => {
      const late = setTimeout(() => resolve(null), WAIT_MS);
      openLine({
        ticket,
        createSocket: (url) => new WebSocket(url) as unknown as LiveSocket,
        onDrop: reject,
        onEvent: (event) => {
          if (event.type === "transcript" && event.who === "agent") said += event.text;
          if (event.type !== "audio" || rmsOf(new Int16Array(event.pcm)) < LOUD) return;
          clearTimeout(late);
          resolve(Date.now() - openAt);
        },
      }).then((opened) => {
        line = opened;
        openAt = Date.now();
        mic = setInterval(() => opened.audio(silent.slice()), 40);
      }, reject);
    });
    await new Promise((resolve) => setTimeout(resolve, Number(listenArg) * 1_000));
    row.said = said;
  } catch (error) {
    row.error = String(error);
  } finally {
    clearInterval(mic);
    line?.close();
  }
  appendFileSync(`${out}/greeting.jsonl`, JSON.stringify(row) + "\n");
}

const waiting = setups.flatMap((setup) => Array.from({ length: Number(callsArg) }, () => setup));
await Promise.all(
  Array.from({ length: AT_ONCE }, async () => {
    for (let next = waiting.shift(); next; next = waiting.shift()) await greeting(next);
  }),
);
console.log("finished");
