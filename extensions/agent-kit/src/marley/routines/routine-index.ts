// Extract of zygstinct apps/agent-server/src/routines/routine-index.ts at 854edecba: only ROUTINE_INDEX_UNAVAILABLE, routineIndexUnavailableBlock.
export const ROUTINE_INDEX_UNAVAILABLE = "routine_index_read_failed";

/** The block a run gets when the record cannot be read: never an empty list, which would read as "nothing ran" (LN03). */
export const routineIndexUnavailableBlock = (): string =>
  `<routines status="unavailable" reason="${ROUTINE_INDEX_UNAVAILABLE}">\nThe server could not read this brand's routine record for this run. Do not say a routine did not run; say you cannot see it right now.\n</routines>`;
