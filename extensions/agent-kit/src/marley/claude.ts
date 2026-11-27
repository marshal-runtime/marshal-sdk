// Extract of zygstinct apps/agent-server/src/claude.ts at 854edecba: only ComposeRunRequest, PortAllocator.
import type { Role } from "./engine/roles.js";
import { type ConversationKey } from "./store.js";
import { ComposeToolRefusedError } from "./types.js";

/**
 * Gives each session a loopback port on its VM for the reverse tunnel; two live sessions never share one. 41000-44999: the rest of the Landlock range
 * (45000-45999) is the Antigravity harnesses' (ssh.ts ANTIGRAVITY_HARNESS_PORTS), so a harness never holds a port a later tunnel needs.
 */
export class PortAllocator {
  private readonly used = new Set<number>();
  private next: number;

  constructor(
    private readonly low = 41_000,
    private readonly high = 44_999,
  ) {
    this.next = low;
  }

  take(): { port: number; release(): void } {
    for (let i = 0; i <= this.high - this.low; i += 1) {
      const port = this.next;
      this.next = this.next >= this.high ? this.low : this.next + 1;
      if (!this.used.has(port)) {
        this.used.add(port);
        return { port, release: () => void this.used.delete(port) };
      }
    }
    throw new Error("no free tunnel port");
  }

  /** How many ports the range holds. */
  get size(): number {
    return this.high - this.low + 1;
  }

  /** How many ports are free now. */
  free(): number {
    return this.size - this.used.size;
  }
}

/** The composer's question (outbox/sandbox-composer.ts): which conversation and sandbox, its words, and the JSON Schema of its structured answer. */
export interface ComposeRunRequest {
  key: ConversationKey;
  hostId: string;
  system: string;
  prompt: string;
  schema: Record<string, unknown>;
  signal: AbortSignal;
  /** The outbox composer's own run takes `OUTBOX_COMPOSER_MODEL`; every other structured run (the confirm judge, the daily review) the chat role's model. */
  composer?: boolean;
  /** A model id for this run only (the daily review's reviewer); unset keeps the rule above. */
  model?: string;
  /** Thinking on for this run (the daily review); unset or false keeps it off like every other structured run. */
  thinking?: boolean;
  /** Adaptive thinking at this effort (the session composer's reply and its pass after a send). */
  effort?: Role["effort"];
  /** The session to resume (the composer's own, outbox/session-composer.ts): its transcript is put back on the VM first. Unset: a fresh session. */
  resume?: string;
  /**
   * Run `resume` as a fork (the composer's pass after a send): the run sees that session's history under a new session id, and nothing it does is written
   * into `resume`. Claude only: Antigravity keeps no native state the port can copy, so a Gemini run with it is refused before anything starts.
   */
  fork?: boolean;
  /** Tools this run may call, by name (only the composer's pass after a send): run by the chat's runtime on the VM, everything else refused. Unset: none. Needs `gate`. */
  tools?: readonly string[];
  /** The gate a run with tools must carry (the afterthought lane's COMPOSER_REFLECT_TOOLS): see ComposeGate. */
  gate?: ComposeGate;
  /** The DM member a gated run reads for (from the caller's fresh directory read): its staged snapshot's viewer. Required with `gate`. */
  memberId?: string;
  /** The session id as soon as the engine reports it (before the run ends), so a host capability can find the conversation of a running session. */
  onSession?: (sessionId: string) => void;
}

/**
 * What a composer run with tools is held to. `exec` goes into the run's own staged snapshot (the VM runtime refuses every operation off its list for that
 * exec), `disallowedTools` is passed to the engine, and `check` sees every tool call the run makes: a non-null answer (a refusal code) is logged without
 * the input and the run carries on; the VM's composer gate refuses the call and its error tells the model what it can call. A listed browser tool is
 * refused before the run starts (ComposeToolRefusedError).
 */
export interface ComposeGate {
  exec: string;
  disallowedTools: readonly string[];
  check(name: string, input: unknown): string | null;
}
