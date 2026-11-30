import type { RunStateStore } from "../types.js";

/** `<stateRoot>/bots/<bot>/state/<key>.json`; puts are atomic (write a temp file, then rename). */
export class FileRunStateStore implements RunStateStore {
  constructor(readonly stateRoot: string) {}

  async get(bot: string, key: string): Promise<unknown | undefined> {
    void bot; void key;
    throw new Error("not implemented yet (Lane A core)");
  }

  async put(bot: string, key: string, value: unknown): Promise<void> {
    void bot; void key; void value;
    throw new Error("not implemented yet (Lane A core)");
  }

  async delete(bot: string, key: string): Promise<void> {
    void bot; void key;
    throw new Error("not implemented yet (Lane A core)");
  }

  async list(bot: string, prefix?: string): Promise<string[]> {
    void bot; void prefix;
    throw new Error("not implemented yet (Lane A core)");
  }
}
