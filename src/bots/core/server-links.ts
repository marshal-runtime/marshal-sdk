import type { BrainMemoryLink } from "../../memory-shapes.js";

/**
 * Edges the Brain adds to a bot's row itself (who wrote it, for whom). A read hands them back with the row's links, and the
 * Brain refuses a write that names them, so a write that carries a row's links forward leaves them out.
 * Keep in step with zyg-agents `src/quillstone/bot-acting.ts` (BOT_AUTHORED_REL, BOT_AUTHORED_SCHEMA_REL, ON_BEHALF_OF_REL).
 */
const SERVER_SET_RELS = new Set(["written_by_bot", "bot_wrote", "on_behalf_of"]);

/** Whether a link is an edge only the Brain sets, by its relation name. */
export const isServerSetLink = (link: BrainMemoryLink): boolean => typeof link.rel === "string" && SERVER_SET_RELS.has(link.rel.trim().toLowerCase());
