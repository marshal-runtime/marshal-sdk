import fs from "node:fs";
import path from "node:path";

/**
 * One bot host per state root. Two hosts on the same root write the same runtime event journal and corrupt it (seen in
 * the E2E: "Journal stream runtime.lifecycle expected position …"), so a second start is refused while the first runs.
 * A lock left by a host that died is taken over. Returns the release function.
 */
export function acquireHostLock(stateRoot: string): () => void {
  const file = path.join(stateRoot, "bot-host", "host.lock");
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const body = JSON.stringify({ pid: process.pid, startedAt: new Date().toISOString() });
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      fs.writeFileSync(file, body, { flag: "wx", mode: 0o600 });
      return () => {
        try {
          if (fs.readFileSync(file, "utf8") === body) fs.rmSync(file);
        } catch {
          // Already gone.
        }
      };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      const holder = holderPid(file);
      if (holder !== undefined && alive(holder)) {
        throw new Error(`Another bot host (pid ${holder}) runs on ${stateRoot}; stop it before starting this one.`);
      }
      fs.rmSync(file, { force: true });
    }
  }
  throw new Error(`Could not take the bot host lock ${file}.`);
}

function holderPid(file: string): number | undefined {
  try {
    const pid = (JSON.parse(fs.readFileSync(file, "utf8")) as { pid?: unknown }).pid;
    return typeof pid === "number" && Number.isInteger(pid) && pid > 0 ? pid : undefined;
  } catch {
    return undefined;
  }
}

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}
