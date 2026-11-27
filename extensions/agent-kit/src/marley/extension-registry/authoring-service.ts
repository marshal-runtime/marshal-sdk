// Extract of zygstinct apps/agent-server/src/extension-registry/authoring-service.ts at 854edecba: only CapturedProposal, DryRunRequest, DryRunResult.
import { type ExtensionVersionRef } from "./sdk-registry.js";

/** One proposal a dry run captured instead of sending. */
export interface CapturedProposal {
  kind: string;
  summary: string;
}

export interface DryRunRequest {
  ref: ExtensionVersionRef;
  agentId: string;
  /** The read-only copy of the version the run loads. */
  packageDir: string;
  input: Record<string, unknown>;
}

export interface DryRunResult {
  ok: boolean;
  runId: string;
  sessionId?: string;
  /** What the run proposed (replies, alerts, changes): captured, never delivered. */
  captured: CapturedProposal[];
  /** Messages the runner delivered to anyone. A dry run must report 0; anything else fails the gate. */
  delivered: number;
  finalText?: string;
  costUsd?: number;
  /** Why the run did not pass, as the host's typed code (`busy`: another dry run of the brand is running; `timeout`; `failed`; `unavailable`), with `error` in words. */
  reason?: string;
  error?: string;
}
