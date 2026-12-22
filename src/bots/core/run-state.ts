import { randomBytes } from "node:crypto";
import fs from "node:fs";
import path from "node:path";

import { ENTRY_ID } from "../../agent-entries.js";
import { RUN_STATE_KEY, RUN_STATE_MAX_KEYS, RUN_STATE_MAX_VALUE_BYTES, type RunStateStore } from "../types.js";

const invalid = (message: string) => Object.assign(new Error(message), { code: "invalid-request" });

/**
 * `<stateRoot>/bots/<bot>/state/<key>.json`, holding exactly `JSON.stringify(value)`; puts are atomic (write a temp file,
 * then rename). That file format is the contract: a bot's extension may write `ext/` keys directly in the same form,
 * and `get` reads them. Such a writer must use a valid key (RUN_STATE_KEY) and write a temp file in the same folder,
 * then rename it over `<key>.json`; a partly written file makes `get` fail.
 */
export class FileRunStateStore implements RunStateStore {
  private readonly puts = new Map<string, Promise<void>>();

  constructor(readonly stateRoot: string) {}

  private base(bot: string): string {
    if (!ENTRY_ID.test(bot)) throw invalid(`"${bot}" is not a bot id.`);
    return path.join(this.stateRoot, "bots", bot, "state");
  }

  private checkKey(key: string): void {
    if (typeof key !== "string" || !RUN_STATE_KEY.test(key) || key.endsWith("/") || key.split("/").some((part) => part === "" || part === "." || part === "..")) {
      throw invalid(`"${String(key)}" is not a run-state key (lower-case letters, digits, ".", "_", "-" and "/", up to 128 characters, no empty or ".." segment).`);
    }
  }

  private fileOf(bot: string, key: string): string {
    this.checkKey(key);
    const base = path.resolve(this.base(bot));
    const file = path.resolve(base, ...`${key}.json`.split("/"));
    // A backstop behind checkKey: the path stays lexically under the bot's state directory (symlinks inside it are
    // not followed up front).
    if (!file.startsWith(`${base}${path.sep}`)) throw invalid(`"${key}" leaves the bot's state directory.`);
    return file;
  }

  async get(bot: string, key: string): Promise<unknown | undefined> {
    const file = this.fileOf(bot, key);
    try {
      return JSON.parse(await fs.promises.readFile(file, "utf8")) as unknown;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
      throw error;
    }
  }

  /** One put per bot at a time, so two new keys at the cap cannot both pass the key-count check. */
  put(bot: string, key: string, value: unknown): Promise<void> {
    const previous = this.puts.get(bot) ?? Promise.resolve();
    const next = previous.then(() => this.write(bot, key, value));
    const settled = next.catch(() => undefined);
    this.puts.set(bot, settled);
    void settled.then(() => {
      if (this.puts.get(bot) === settled) this.puts.delete(bot);
    });
    return next;
  }

  private async write(bot: string, key: string, value: unknown): Promise<void> {
    const file = this.fileOf(bot, key);
    const text = JSON.stringify(value);
    if (text === undefined) throw invalid("The value is not JSON.");
    if (Buffer.byteLength(text, "utf8") > RUN_STATE_MAX_VALUE_BYTES) throw invalid(`The value is larger than ${RUN_STATE_MAX_VALUE_BYTES} bytes.`);
    const exists = await fs.promises.stat(file).then(
      () => true,
      () => false,
    );
    if (!exists && (await this.list(bot)).length >= RUN_STATE_MAX_KEYS) throw invalid(`${bot} already holds ${RUN_STATE_MAX_KEYS} state keys.`);
    await fs.promises.mkdir(path.dirname(file), { recursive: true });
    const temporary = `${file}.tmp-${randomBytes(6).toString("hex")}`;
    try {
      // Flushed before the rename: a crash leaves the old value or the new one, never an empty file under the key.
      const handle = await fs.promises.open(temporary, "w");
      try {
        await handle.writeFile(text, "utf8");
        await handle.sync();
      } finally {
        await handle.close();
      }
      await fs.promises.rename(temporary, file);
    } catch (error) {
      await fs.promises.rm(temporary, { force: true });
      throw error;
    }
  }

  async delete(bot: string, key: string): Promise<void> {
    await fs.promises.rm(this.fileOf(bot, key), { force: true });
  }

  async list(bot: string, prefix?: string): Promise<string[]> {
    const base = this.base(bot);
    const keys: string[] = [];
    const walk = async (directory: string, relative: string): Promise<void> => {
      let entries: fs.Dirent[];
      try {
        entries = await fs.promises.readdir(directory, { withFileTypes: true });
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
        throw error;
      }
      for (const entry of entries) {
        if (entry.isDirectory()) await walk(path.join(directory, entry.name), `${relative}${entry.name}/`);
        else if (entry.isFile() && entry.name.endsWith(".json")) keys.push(`${relative}${entry.name.slice(0, -".json".length)}`);
      }
    };
    await walk(base, "");
    return keys.filter((key) => prefix === undefined || key.startsWith(prefix)).sort();
  }
}
