import { randomBytes } from "node:crypto";
import fs from "node:fs";
import path from "node:path";

/** Lock files this process holds; a lock naming our own pid that is not here was left by an earlier process. */
const held = new Set<string>();

/**
 * One bot host per state root. Two hosts on the same root write the same runtime event journal and corrupt it (seen in
 * the E2E: "Journal stream runtime.lifecycle expected position …"), so a second start is refused while the first runs.
 * The lock is created with its content in one step (a hard link of a written temp file), and a lock left by a dead host
 * is taken over by renaming it away first, so two starts can never both win. Returns the release function.
 */
export function acquireHostLock(stateRoot: string): () => void {
  const file = path.join(stateRoot, "bot-host", "host.lock");
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const body = JSON.stringify({ pid: process.pid, startedAt: new Date().toISOString(), nonce: randomBytes(8).toString("hex") });
  const temporary = `${file}.${process.pid}.${randomBytes(6).toString("hex")}`;
  fs.writeFileSync(temporary, body, { mode: 0o600 });
  try {
    for (let attempt = 0; attempt < 3; attempt += 1) {
      try {
        fs.linkSync(temporary, file);
        held.add(file);
        return () => {
          held.delete(file);
          try {
            if (fs.readFileSync(file, "utf8") === body) fs.rmSync(file);
          } catch {
            // Already gone.
          }
        };
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
        const holder = holderPid(file);
        if (holder !== undefined && heldByLiveHost(holder, file)) {
          throw new Error(`Another bot host (pid ${holder}) runs on ${stateRoot}; stop it before starting this one (lock ${file}).`);
        }
        takeOverStale(file);
      }
    }
    throw new Error(`Could not take the bot host lock ${file}.`);
  } finally {
    fs.rmSync(temporary, { force: true });
  }
}

/** Moves a stale lock away; if what was moved turns out to be a live host's lock (another start won), it is put back. */
function takeOverStale(file: string): void {
  const aside = `${file}.stale-${randomBytes(6).toString("hex")}`;
  try {
    fs.renameSync(file, aside);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
    throw error;
  }
  const holder = holderPid(aside);
  if (holder !== undefined && heldByLiveHost(holder, aside)) {
    try {
      fs.linkSync(aside, file);
    } catch {
      // Someone else already holds the lock again; the next attempt sees theirs.
    }
  }
  fs.rmSync(aside, { force: true });
}

function holderPid(file: string): number | undefined {
  try {
    const pid = (JSON.parse(fs.readFileSync(file, "utf8")) as { pid?: unknown }).pid;
    return typeof pid === "number" && Number.isInteger(pid) && pid > 0 ? pid : undefined;
  } catch {
    return undefined;
  }
}

function heldByLiveHost(pid: number, file: string): boolean {
  if (pid === process.pid) return held.has(file) || held.has(path.join(path.dirname(file), "host.lock"));
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}
