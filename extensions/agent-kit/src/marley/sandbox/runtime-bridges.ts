// Extract of zygstinct apps/agent-server/src/sandbox/runtime-bridges.ts at 854edecba: only reportedBridge, RuntimeBridges:declare.
import { createHash } from "node:crypto";
import { ANTIGRAVITY_BRIDGE_SOURCE } from "@zygstinct/marshal-sdk-port/host";
import type { Logger } from "../logger.js";

/**
 * Whether a brand's runtime holds the Antigravity bridge this server speaks to, as its own `zs-init status` reported it (versions.antigravityBridge:
 * the sha256 of /opt/zygstinct/antigravity/bridge.py, null without one; a snapshot from before that key reports nothing). The Daytona provider records
 * it at every boot it reads a status for (no probe of its own), and the turn runner and the routine engine read it before a Gemini model starts: a
 * runtime known to lack the bridge runs the Claude model instead of failing on the VM moment after moment (the launcher refuses a missing or other
 * bridge, chat-exec.py). Usable means the reported hash is the one the spawner sends (ssh.ts antigravitySpawner: sha256 over the SDK's bridge source,
 * UTF-8). A brand nobody reported is unknown, and its callers keep today's behaviour: a VM runtime (SshRunner, the local VM container of
 * `zs-local antigravity`) reports nothing, so it is never refused here, and its launcher stays the check.
 * The last value per brand is kept in a small state file, so a server restart does not forget a runtime that lacks the bridge before its next boot.
 */
export type BridgeState = "ready" | "absent" | "mismatch";

/** sha256 of the vendored SDK's bridge source, as the spawner hashes it (UTF-8), or null when the SDK carries none. */
export function vendoredBridgeSha256(source: unknown = ANTIGRAVITY_BRIDGE_SOURCE): string | null {
  return typeof source === "string" && source ? createHash("sha256").update(source, "utf8").digest("hex") : null;
}

const SHA256 = /^[0-9a-f]{64}$/;

/** A status's versions.antigravityBridge, as recorded: a hash, or null (none, unreadable, missing key on an older snapshot, or not a hash). */
export function reportedBridge(versions: unknown): string | null {
  const value = versions && typeof versions === "object" ? (versions as Record<string, unknown>).antigravityBridge : undefined;
  return typeof value === "string" && SHA256.test(value) ? value : null;
}

export declare class RuntimeBridges {
  private readonly states;
  private readonly logged;
  private readonly options;
  constructor(options: {
    /** The hash a usable runtime must report (vendoredBridgeSha256); null: no runtime is usable. */
    expected: string | null;
    logger: Logger;
    /** Log a runtime without the bridge only where Gemini can run at all (the Vertex route is configured); recorded either way. */
    active: boolean;
    /** Where the last state per brand is kept across restarts; absent: memory only. */
    file?: string;
  });
  /** One `zs-init status` of the brand's runtime: its reported bridge hash (reportedBridge), recorded and logged once per brand and state (ready at info, else a warning). */
record(brandId: string, sandboxId: string, reported: string | null): BridgeState;
  /** false only for a runtime that reported no usable bridge; true when it reported this server's bridge; undefined when nothing was reported. */
usable(brandId: string): boolean | undefined;
  private save;
}
