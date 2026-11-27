// Extract of zygstinct apps/agent-server/src/brain-memory/index.ts at 854edecba: only MEMORY_SANDBOX_LABEL.
/**
 * The session label that keeps a session's memory apart from the brand's: an eval conversation's run id (`store.evalOf`, PM26) or the simulator's
 * own name. The server sets it at launch (claude.ts `engineQuery`); the model never does, and a forked session copies it with the other labels.
 */
export const MEMORY_SANDBOX_LABEL = "memorySandbox";
