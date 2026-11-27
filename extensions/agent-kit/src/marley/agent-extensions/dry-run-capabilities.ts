// Extract of zygstinct apps/agent-server/src/agent-extensions/dry-run-capabilities.ts at 854edecba: only MISSING_CAPABILITY_REASON, MissingCapabilities, missingCapabilityError.
/**
 * The capabilities a dry run called that its run does not have. A package's prompt can name a tool the brand's runtime never serves (the authoring skill once
 * listed `marley.data.search`); the model then falls back to something else and the dry run passed, so a routine whose instructions point at nothing reached
 * the owner's yes. This reads the runtime's own typed refusal of a direct call (`error.code` of the runtime_exec / runtime_invoke result envelope), never the
 * model's words. A refusal that an inline module caught and kept as text is not seen here.
 */

/** The runtime's typed codes for "no such capability in this session": the VM's catalog has none, or the host does not serve it to this session. */
export const MISSING_CAPABILITY_CODES: ReadonlySet<string> = new Set(["capability_not_found", "host_operation_unavailable"]);

/** The DryRunResult `reason` of such a run. */
export const MISSING_CAPABILITY_REASON = "missing_capability";

const RUNTIME_CALL_TOOLS: ReadonlySet<string> = new Set(["runtime_exec", "runtime_invoke"]);

const MAX_NAMES = 10;

type Block = { type?: unknown; id?: unknown; name?: unknown; input?: unknown; tool_use_id?: unknown; content?: unknown };

const blocksOf = (message: unknown): Block[] => {
  const content = (message as { message?: { content?: unknown } } | null)?.message?.content;
  return Array.isArray(content) ? (content as Block[]) : [];
};

/** The capability a runtime call names (`target` of runtime_exec's operation form, `capability` of runtime_invoke), else null (an inline module, another tool). */
function calledCapability(block: Block): string | null {
  const name = typeof block.name === "string" ? block.name.split("__").pop() ?? "" : "";
  if (!RUNTIME_CALL_TOOLS.has(name)) return null;
  const input = (block.input ?? {}) as { targetType?: unknown; target?: unknown; capability?: unknown };
  const capability = name === "runtime_invoke" ? input.capability ?? input.target : input.targetType === "operation" ? input.target : null;
  return typeof capability === "string" && capability ? capability.slice(0, 120) : null;
}

/** The `error.code` of a runtime result envelope (JSON text, maybe after an `Error: ` prefix), else null. */
export function envelopeErrorCode(content: unknown): string | null {
  const text = typeof content === "string" ? content : Array.isArray(content) ? content.map((part) => (typeof part?.text === "string" ? part.text : "")).join("") : "";
  const start = text.indexOf("{");
  if (start < 0) return null;
  try {
    const code = (JSON.parse(text.slice(start)) as { error?: { code?: unknown } }).error?.code;
    return typeof code === "string" ? code : null;
  } catch {
    return null;
  }
}

/** Fed every message of a dry run's stream; `missing()` is what the run called and could not have. */
export class MissingCapabilities {
  private readonly calls = new Map<string, string>();
  private readonly found = new Set<string>();

  observe(message: SDKMessageLike): void {
    for (const block of blocksOf(message)) {
      if (block.type === "tool_use" && typeof block.id === "string") {
        const capability = calledCapability(block);
        if (capability) this.calls.set(block.id, capability);
      } else if (block.type === "tool_result" && typeof block.tool_use_id === "string") {
        const capability = this.calls.get(block.tool_use_id);
        const code = capability ? envelopeErrorCode(block.content) : null;
        if (capability && code && MISSING_CAPABILITY_CODES.has(code) && this.found.size < MAX_NAMES) this.found.add(capability);
      }
    }
  }

  missing(): string[] {
    return [...this.found];
  }
}

type SDKMessageLike = unknown;

/** The words of a missing-capability dry run's `error`: what it called and what the author does next. */
export const missingCapabilityError = (names: readonly string[]): string =>
  `the run called ${names.join(", ")}, which this routine's runs do not have; a scheduled run would lack ${names.length === 1 ? "it" : "them"} too. Rewrite the prompt to use tools runtime_search finds in the run, then dry-run again.`.slice(0, 500);
