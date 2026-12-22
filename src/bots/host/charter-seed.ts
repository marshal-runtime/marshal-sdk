import fs from "node:fs";
import path from "node:path";

import { BotStoreError, canonicalJson, type StoredBot } from "../core/bot-store.js";
import { cleanSoulText, parseCharter, seedSoulFile, type Charter } from "../core/charter.js";
import { BotEntryError } from "../types.js";
import type { FileBotStore } from "./file-bot-store.js";

/** A seed folder as read from disk: `bot.json` and the soul file it names. */
export interface CharterSeed {
  dir: string;
  charter: Omit<Charter, "soul">;
  soul: string;
}

/** Reads `<dir>/bot.json` (and `soul.md` or the file `soul` names). A seed is only the first version of a bot (DESIGN-v4 §5). */
export function readCharterSeed(dir: string): CharterSeed {
  let raw: unknown;
  try {
    raw = JSON.parse(fs.readFileSync(path.join(dir, "bot.json"), "utf8")) as unknown;
  } catch (error) {
    throw new BotEntryError(`${dir}/bot.json: not readable JSON (${error instanceof Error ? error.message : String(error)}).`);
  }
  const charter = parseCharter(raw);
  const file = seedSoulFile(charter);
  let soul = "";
  if (file !== undefined) {
    try {
      soul = fs.readFileSync(path.join(dir, file), "utf8");
    } catch {
      throw new BotEntryError(`charter "${charter.id}": soul file ${file} is not readable in ${dir}.`);
    }
  }
  const cleaned = cleanSoulText(soul);
  if (!cleaned.ok) throw new BotEntryError(`charter "${charter.id}": ${cleaned.reason}.`);
  const { soul: _name, ...rest } = charter;
  return { dir, charter: rest, soul: cleaned.text };
}

export interface SeedResult {
  stored: StoredBot;
  /** `seeded`: the store was empty and the seed became version 1. `kept`: the store already had the bot; the seed was ignored. */
  action: "seeded" | "kept";
  /** True when the store won over a seed that differs from it. */
  seedDiffers: boolean;
}

/**
 * On first start, copies the seed in as version 1 (`source.kind: "seed"`). After that the store wins and the seed is ignored,
 * with one log line when the seed differs from what the store holds.
 */
export function importSeed(store: FileBotStore, seed: CharterSeed, log: (line: string) => void = () => undefined): SeedResult {
  const bot = seed.charter.id;
  const existing = store.read(bot);
  if (!existing) {
    try {
      store.write(bot, { charter: seed.charter, soul: seed.soul }, { expectedVersion: 0, by: "seed", source: { kind: "seed" } });
    } catch (error) {
      // Another process seeded it between our read and our write: the store won, which is the rule.
      if (!(error instanceof BotStoreError && error.code === "conflict")) throw error;
    }
    const stored = store.read(bot)!;
    log(`bot ${bot}: seeded the store from ${seed.dir} (version ${stored.version})`);
    return { stored, action: "seeded", seedDiffers: false };
  }
  const seedDiffers = canonicalJson({ charter: seed.charter, soul: seed.soul }) !== canonicalJson({ charter: existing.charter, soul: existing.soul });
  if (seedDiffers) log(`bot ${bot}: the store (version ${existing.version}) wins over the seed in ${seed.dir}, which differs; the seed is ignored`);
  return { stored: existing, action: "kept", seedDiffers };
}
