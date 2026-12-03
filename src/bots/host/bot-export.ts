import fs from "node:fs";
import path from "node:path";

import type { StoredBot } from "../core/bot-store.js";
import type { FileBotStore } from "./file-bot-store.js";

export interface ExportResult {
  dir: string;
  files: string[];
}

/**
 * Writes the live store as a folder for a PR: `bot.json` (the charter, `soul: "soul.md"` when there is a soul), `soul.md` and
 * `routines/*.json`; with `withHistory`, `history/`. Only the charter, soul, imported routines and history are read, so
 * nothing of `host/slack/`, `state/`, proposals, people or the notebook, and no token or path from `bots.json`, can land in it.
 */
export function exportBot(store: FileBotStore, bot: string, out: string, options: { withHistory?: boolean } = {}): ExportResult {
  const stored: StoredBot | undefined = store.read(bot);
  if (!stored) throw new Error(`Bot "${bot}" has no store: nothing to export.`);
  const files: string[] = [];
  const write = (relative: string, text: string) => {
    const target = path.join(out, ...relative.split("/"));
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, text, "utf8");
    files.push(relative);
  };
  const charter = { ...stored.charter, ...(stored.soul ? { soul: "soul.md" } : {}) };
  write("bot.json", `${JSON.stringify(charter, null, 2)}\n`);
  if (stored.soul) write("soul.md", `${stored.soul}\n`);
  for (const routine of store.routines(bot)) write(`routines/${routine.id}.json`, `${JSON.stringify(routine, null, 2)}\n`);
  if (options.withHistory) for (const row of store.history(bot)) write(`history/${row.version}.json`, `${JSON.stringify(row, null, 2)}\n`);
  return { dir: out, files };
}
