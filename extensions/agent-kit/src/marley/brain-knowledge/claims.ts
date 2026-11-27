// Extract of zygstinct apps/agent-server/src/brain-knowledge/claims.ts at 854edecba: only routineBrainClaimsFor.
/** The labels claimsFor reads, all set by the server at launch (run-records/labels.ts marleySessionLabels, claude.ts viewerLabel). */
const BRAND_LABEL = "brand";

export const BRAND_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/**
 * The caller email of a brand's sessions. @marshal/brain's delegated mode refuses a call without a lower-case caller email claim and ties each
 * conversation to its first one, and sends it as `x-brain-caller`. It is made by this server from the brand id (no person, no phone number); the
 * route refuses a request whose caller is not the claimed brand's.
 */
export const callerEmailOf = (brandId: string): string => `b${brandId.toLowerCase().replace(/-/g, "")}@brand.marley.internal`;

/** The SDK's per-session claims (marshal-sdk #183 `SessionClaims`), as kit.brain `claimsFor` answers them. */
export interface SessionClaimsLike {
  callerEmail?: string;
  brand?: string;
  member?: string;
  conversationId?: string;
  access?: readonly string[];
}

/**
 * kit.brain `claimsFor` of a routine run (routine-engine.ts): the brand alone, from the session's server-set `brand` label. A routine run is scheduled
 * work, never a member's private viewer (PM01), so it carries no member, conversation or access claim whatever labels its session has: the route then
 * reads only the brand's own and shared stores.
 */
export function routineBrainClaimsFor(session: { labels?: Record<string, string> | undefined }): SessionClaimsLike | undefined {
  const brand = session.labels?.[BRAND_LABEL]?.toLowerCase();
  if (!brand || !BRAND_ID.test(brand)) return undefined;
  return { callerEmail: callerEmailOf(brand), brand };
}
