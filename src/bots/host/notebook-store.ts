import { randomBytes } from "node:crypto";
import fs from "node:fs";
import path from "node:path";

import { emptyNotebook, recordAsk, closeAsks, type Notebook } from "../core/notebook.js";

/**
 * The host's files for a charter bot's notebook and people (DESIGN-v4 §3, §6): `host/notebook.json` and
 * `host/people/<slack-user>.json` under the bot's store root. Only the host writes them; a session tool reaches neither
 * (the state tools refuse `host/` keys and the notebook is shown, never edited).
 */
const SLACK_USER = /^[A-Za-z0-9]{1,32}$/;

function writeAtomic(file: string, content: string): void {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const temp = `${file}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
  fs.writeFileSync(temp, content, { mode: 0o600 });
  fs.renameSync(temp, file);
}

export class NotebookStore {
  constructor(
    private readonly root: string,
    private readonly now: () => Date,
  ) {}

  private get file(): string {
    return path.join(this.root, "host", "notebook.json");
  }

  read(): Notebook {
    try {
      const parsed = JSON.parse(fs.readFileSync(this.file, "utf8")) as Partial<Notebook> | null; // SF-4: every list is checked below
      if (parsed && parsed.version === 1) {
        const list = <T>(value: unknown): T[] => (Array.isArray(value) ? (value as T[]) : []);
        return { version: 1, updatedAt: typeof parsed.updatedAt === "string" ? parsed.updatedAt : this.now().toISOString(), asks: list(parsed.asks), routines: list(parsed.routines), kpis: list(parsed.kpis), workers: list(parsed.workers), notable: list(parsed.notable) };
      }
    } catch {
      // A missing or unreadable notebook starts empty; the host rebuilds it.
    }
    return emptyNotebook(this.now().toISOString());
  }

  update(change: (notebook: Notebook) => Notebook | undefined): Notebook {
    const current = this.read();
    const next = change(current);
    if (!next) return current;
    writeAtomic(this.file, JSON.stringify(next, null, 1));
    return next;
  }

  /** Records `slack.reply`'s `ask`; false when this person was already asked today. */
  recordAsk(input: { person: string; text: string; key: string }): boolean {
    let recorded = false;
    this.update((notebook) => {
      const next = recordAsk(notebook, input, this.now().toISOString());
      recorded = next !== undefined;
      return next;
    });
    return recorded;
  }

  /** A person who writes again has answered what was open. */
  answered(person: string): void {
    this.update((notebook) => {
      const next = closeAsks(notebook, person, this.now().toISOString());
      return next === notebook ? undefined : next;
    });
  }
}

export interface PersonRecord {
  preferences: string[];
}

/** `host/people/<slack-user>.json`: what one person asked of the bot (written by the host, V4's click); shown only in that person's DM session. */
export function readPerson(root: string, user: string): PersonRecord | undefined {
  if (!SLACK_USER.test(user)) return undefined;
  try {
    const parsed = JSON.parse(fs.readFileSync(path.join(root, "host", "people", `${user}.json`), "utf8")) as { preferences?: unknown } | null; // SF-4: strings filtered below
    const preferences = Array.isArray(parsed?.preferences) ? parsed!.preferences.filter((line): line is string => typeof line === "string" && line.trim().length > 0).slice(0, 20) : [];
    return { preferences };
  } catch {
    return undefined;
  }
}

export function writePerson(root: string, user: string, record: PersonRecord): void {
  if (!SLACK_USER.test(user)) throw new Error("A person file is named by a Slack user id.");
  writeAtomic(path.join(root, "host", "people", `${user}.json`), JSON.stringify({ preferences: record.preferences.slice(0, 20) }, null, 1));
}
