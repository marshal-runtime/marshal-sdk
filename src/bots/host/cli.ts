import { readExtensionBots } from "../core/index.js";
import { exportBot } from "./bot-export.js";
import { readCharterSeed } from "./charter-seed.js";
import { FileBotStore } from "./file-bot-store.js";
import { readBotsConfig } from "./config.js";
import { MEMORY_USAGE, memoryCommand } from "./memory-cli.js";

const USAGE = `marshal-sdk bots <command>

  serve --config <bots.json>   Run the bots of the listed packages until stopped (SIGINT or SIGTERM).
  check --config <bots.json>   Validate the config and every package's bots, then exit.
  export <bot> --config <bots.json> --out <dir> [--with-history]   Write the bot's live store (charter, soul, routines) as a folder for a PR.
  memory <bot> page | restore <id> | playbook on|off --config <bots.json>   Owner controls of a bot's memory.
`;

function configPath(args: readonly string[]): string {
  const index = args.indexOf("--config");
  const value = index >= 0 ? args[index + 1] : undefined;
  if (!value) throw new Error("--config <bots.json> is required.");
  return value;
}

function optionValue(args: readonly string[], name: string): string | undefined {
  const index = args.indexOf(name);
  return index >= 0 ? args[index + 1] : undefined;
}

/** `marshal-sdk bots …` (DESIGN §12). Returns the exit code. */
export async function botsCommand(args: readonly string[]): Promise<number> {
  const [command, ...rest] = args;
  const log = (line: string) => process.stdout.write(`${new Date().toISOString()} ${line}\n`);
  try {
    if (command === "check") {
      const config = readBotsConfig(configPath(rest));
      const ids = new Set<string>();
      for (const packageRoot of config.packages) {
        const declared = readExtensionBots(packageRoot);
        for (const bot of declared.bots) ids.add(bot.id);
        log(`${declared.identity}@${declared.version}: ${declared.bots.map((bot) => bot.id).join(", ") || "no bots"}`);
      }
      for (const dir of config.charters ?? []) {
        const seed = readCharterSeed(dir);
        if (ids.has(seed.charter.id)) throw new Error(`bots.json: charter ${dir}: bot "${seed.charter.id}" is also declared by a package.`);
        ids.add(seed.charter.id);
        log(`charter ${seed.charter.id}: seed in ${dir}`);
      }
      // The same rule `serve` applies: a memory key names a bot the packages declare.
      for (const name of Object.keys(config.memory ?? {})) if (!ids.has(name)) throw new Error(`bots.json: memory.${name}: no bot "${name}" in the packages.`);
      return 0;
    }
    if (command === "serve") {
      const config = readBotsConfig(configPath(rest));
      const { createBotHost } = await import("./bot-host.js");
      const botHost = await createBotHost({ config, log });
      log(`bot host ${botHost.host.runId} serving ${[...botHost.bots.keys()].join(", ")}${botHost.host.link ? ` (link ${botHost.host.link.url})` : ""}`);
      await new Promise<void>((resolve) => {
        const stop = (signal: string) => {
          log(`${signal}: stopping`);
          resolve();
        };
        process.once("SIGINT", () => stop("SIGINT"));
        process.once("SIGTERM", () => stop("SIGTERM"));
      });
      await botHost.dispose();
      log("stopped");
      return 0;
    }
    if (command === "export") {
      const bot = rest[0];
      const out = optionValue(rest, "--out");
      if (!bot || bot.startsWith("--") || !out) throw new Error("usage: marshal-sdk bots export <bot> --config <bots.json> --out <dir> [--with-history]");
      const config = readBotsConfig(configPath(rest));
      const result = exportBot(new FileBotStore(config.stateRoot), bot, out, { withHistory: rest.includes("--with-history") });
      log(`exported ${bot} to ${result.dir}: ${result.files.join(", ")}`);
      return 0;
    }
    if (command === "memory") {
      if (rest.length === 0 || rest[0] === "--help") {
        process.stdout.write(MEMORY_USAGE);
        return rest.length === 0 ? 2 : 0;
      }
      return await memoryCommand(rest, configPath(rest), process.stdout);
    }
    process.stdout.write(USAGE);
    return command ? 2 : 0;
  } catch (error) {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
    return 1;
  }
}
