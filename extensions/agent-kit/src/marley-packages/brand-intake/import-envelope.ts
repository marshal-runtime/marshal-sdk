import { z } from "zod";
import { brandAnswersSchema } from "./answers.js";

/**
 * Path A: a ready intake handed over by another page. Design only today; nothing reads this yet.
 * Marley owns the schema. The sender signs it; Marley verifies the signature with a public key it holds.
 */
export const IMPORT_SCHEMA_ID = "marley.brand-profile/v1";

export const importHeaderSchema = z
  .object({
    schema: z.literal(IMPORT_SCHEMA_ID),
    /** Random UUID, used once. A second use is refused. */
    handoffId: z.uuid(),
    issuer: z.string().min(1).max(64),
    /** Which public key signed it, so keys can rotate. */
    kid: z.string().min(1).max(64),
    /** Marley's own origin, so a handoff made for another site is refused. */
    aud: z.url(),
    issuedAt: z.iso.datetime(),
    expiresAt: z.iso.datetime(),
  })
  .strict();

export const importPayloadSchema = z
  .object({
    brand: z.object({ website_url: z.url(), name: z.string().trim().min(1).max(120).optional() }).strict(),
    /** The person the intake belongs to. They must sign in to Marley with this verified Google email. */
    owner: z.object({ email: z.email() }).strict(),
    answers: brandAnswersSchema,
  })
  .strict();

export const importEnvelopeSchema = z
  .object({
    header: importHeaderSchema,
    payload: importPayloadSchema,
    /** Base64url Ed25519 signature over the RFC 8785 canonical JSON of `{header, payload}`. */
    signature: z.string().regex(/^[A-Za-z0-9_-]{86}$/),
  })
  .strict();
export type ImportEnvelope = z.infer<typeof importEnvelopeSchema>;
