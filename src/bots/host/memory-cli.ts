import fs from "node:fs";
import path from "node:path";

import { LinkClient, LinkError } from "../../link/client.js";
import { readExtensionBots } from "../core/index.js";
import { readBotsConfig, type BotsConfig } from "./config.js";

export const MEMORY_USAGE = `marshal-sdk bots memory <bot> <command> --config <bots.json>

  page                 Show the bot's playbook page (rules with ids and cites, when it was compiled, its age).
  restore <id>         Bring a retired memory of the bot's own slice back.
  playbook off | on    Turn the bot's nightly consolidation and playbook page off or on (a \`memory.<bot>.playbook\` key in bots.json).

These are owner commands: they reach the running host through the \`link\` of bots.json.
`;

interface Out {
  write(text: string): void;
}

/** What `bots memory` reaches: the host over its link. A test passes its own. */
export interface MemoryCliPorts {
  invoke(config: BotsConfig, capability: string, input: Record<string, unknown>): Promise<Record<string, unknown>>;
  now(): number;
}

/** The host's link, from `bots.json`: needs `link.port` (a host on a random port cannot be found from here). */
export function linkOf(config: BotsConfig): LinkClient {
  if (!config.link) throw new Error("bots.json has no `link`; the owner commands reach a running host through it.");
  if (!config.link.port) throw new Error("bots.json `link.port` is 0 or missing; the owner commands need a fixed port to find the host.");
  const bind = config.link.bind ?? "127.0.0.1";
  const host = bind === "0.0.0.0" || bind === "::" ? "127.0.0.1" : bind.includes(":") ? `[${bind}]` : bind;
  const token = fs.readFileSync(config.link.tokenFile, "utf8").trim();
  return new LinkClient({ url: `http://${host}:${config.link.port}`, token, timeoutMs: 60_000 });
}

/** A running host answered and refused. */
export class HostRefused extends Error {}

export const linkPorts: MemoryCliPorts = {
  invoke: async (config, capability, input) => {
    const answer = (await linkOf(config).invoke(capability, input)) as { output?: Record<string, unknown> };
    const output = answer.output ?? {};
    if (output.success === false) throw new HostRefused(String(output.error ?? `${capability} failed`));
    return output;
  },
  now: () => Date.now(),
};

/** Writes `bots.json` with one bot's `memory.<bot>.playbook`, atomically (a temp file in the same folder, then rename). Other keys and their order stay. */
export function writePlaybookSwitch(given: string, bot: string, enabled: boolean): void {
  // A symlinked bots.json (kept in a repo or a mounted folder) is edited where it really lives, so the link stays a link.
  const file = fs.realpathSync(given);
  // A file that is not a valid config is the owner's to fix first; the edit does not repair it.
  readBotsConfig(file);
  const raw = JSON.parse(fs.readFileSync(file, "utf8")) as Record<string, unknown>;
  const memory = (raw.memory && typeof raw.memory === "object" && !Array.isArray(raw.memory) ? raw.memory : {}) as Record<string, unknown>;
  raw.memory = { ...memory, [bot]: { playbook: enabled } };
  // The edited file must still be a valid config: a bad edit never replaces a good file.
  const temp = path.join(path.dirname(file), `.${path.basename(file)}.${process.pid}.tmp`);
  fs.writeFileSync(temp, `${JSON.stringify(raw, null, 2)}\n`, { mode: fs.statSync(file).mode & 0o777 });
  try {
    readBotsConfig(temp);
    fs.renameSync(temp, file);
  } catch (error) {
    fs.rmSync(temp, { force: true });
    throw error;
  }
}

function renderPage(page: Record<string, unknown>): string {
  const lines: string[] = [];
  if (page.playbook === false) lines.push("The playbook is off for this bot: no consolidation runs and sessions do not see the page.");
  if (page.state === "none") {
    lines.push("No playbook page yet (the page scope holds no row).");
  } else if (page.state === "bad") {
    lines.push(`The page cannot be used: ${String(page.problem ?? "unknown reason")}.`);
  } else {
    const rules = (page.rules as { id: string; text: string; cites: string[] }[] | undefined) ?? [];
    lines.push(`Page ${String(page.id)}, compiled ${String(page.compiledAt)}${typeof page.ageDays === "number" ? ` (${page.ageDays} days ago)` : ""}, ${rules.length} rules:`);
    for (const rule of rules) lines.push(`- [${rule.id}] ${rule.text} (cites ${rule.cites.join(", ")})`);
  }
  return lines.join("\n");
}

/** `marshal-sdk bots memory <bot> …`. Returns the exit code. */
export async function memoryCommand(args: readonly string[], configFile: string, out: Out, ports: MemoryCliPorts = linkPorts): Promise<number> {
  const [bot, command, ...rest] = args.filter((arg, index, all) => arg !== "--config" && all[index - 1] !== "--config");
  if (!bot || !command) {
    out.write(MEMORY_USAGE);
    return 2;
  }
  const config = readBotsConfig(configFile);
  const declared = config.packages.flatMap((packageRoot) => readExtensionBots(packageRoot).bots.map((entry) => entry.id));
  if (!declared.includes(bot)) throw new Error(`No bot "${bot}" in the packages of ${configFile} (${declared.join(", ") || "none"}).`);
  if (command === "page") {
    out.write(`${renderPage(await ports.invoke(config, "marshal.bots.memory.page", { bot }))}\n`);
    return 0;
  }
  if (command === "restore") {
    const id = rest[0];
    if (!id || rest.length !== 1) throw new Error("restore needs exactly one memory id: bots memory <bot> restore <id>");
    const restored = await ports.invoke(config, "marshal.bots.memory.restore", { bot, id });
    out.write(`Restored ${String(restored.id)}${typeof restored.version === "number" ? ` (version ${restored.version})` : ""}.\n`);
    return 0;
  }
  if (command === "playbook") {
    const value = rest[0];
    if ((value !== "on" && value !== "off") || rest.length !== 1) throw new Error("playbook needs on or off: bots memory <bot> playbook on|off");
    const enabled = value === "on";
    writePlaybookSwitch(configFile, bot, enabled);
    out.write(`bots.json: memory.${bot}.playbook = ${enabled}.\n`);
    try {
      await ports.invoke(config, "marshal.bots.memory.playbook", { bot, enabled });
      out.write(`The running host applied it: ${bot}'s consolidation and playbook page are ${enabled ? "on" : "off"} now.\n`);
    } catch (error) {
      // A host that took the call but answered late may have applied it: say so instead of "next start".
      if (error instanceof LinkError && error.code === "timeout") {
        out.write(`The host did not answer in time; bots.json is written, and the running host may or may not have applied it (\`bots memory ${bot} page\` shows the playbook flag).\n`);
        return 0;
      }
      // Only a host that cannot be reached means "next start"; a host that answered and refused is an error the owner must see.
      const unreached = error instanceof LinkError ? error.status === 0 : !(error instanceof HostRefused);
      if (!unreached) throw new Error(`bots.json was written, but the running host refused the change: ${(error as Error).message}`);
      out.write(`No running host took it (${(error as Error).message}); it applies at the next start.\n`);
    }
    return 0;
  }
  out.write(MEMORY_USAGE);
  return 2;
}
