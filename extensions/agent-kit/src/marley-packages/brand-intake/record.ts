import { z } from "zod";
import { BRAND_ANSWER_KEYS, brandAnswersSchema, type BrandAnswers } from "./answers.js";
import { INTAKE_STEP_IDS } from "./steps.js";

export const PROFILE_STATUSES = ["draft", "completed", "skipped"] as const;
export type ProfileStatus = (typeof PROFILE_STATUSES)[number];
/**
 * self: the owner filled it in on Marley. import: it arrived ready from another intake page (see the import contract).
 * auto: the agent server filled it from the brand's own website with no owner input (apps/agent-server/src/auto-intake.ts).
 */
export const PROFILE_SOURCES = ["self", "import", "auto"] as const;
export type ProfileSource = (typeof PROFILE_SOURCES)[number];

const stepId = z.enum(INTAKE_STEP_IDS as [string, ...string[]]);

/** Where the owner is, so the intake resumes on the right screen. Skipping a step is recorded, never required. */
export const progressSchema = z
  .object({
    currentStep: stepId.optional(),
    visited: z.array(stepId).max(32).default([]),
    skipped: z.array(stepId).max(32).default([]),
  })
  .strict();
export type IntakeProgress = z.infer<typeof progressSchema>;

/** The row of `brand_profiles`, as the web app and the agent server read it. */
export interface BrandProfile {
  brandId: string;
  /** 1 on creation, +1 on every save. Also the optimistic-concurrency token. */
  version: number;
  status: ProfileStatus;
  source: ProfileSource;
  answers: BrandAnswers;
  progress: IntakeProgress;
  completedAt: Date | null;
  skippedAt: Date | null;
  updatedAt: Date;
  updatedByUserId: string | null;
}

/**
 * `PATCH /api/brand-profile` body. `answers` merges field by field: a key present replaces that field and an absent key
 * is left alone. `clear` names fields to remove. The server rejects a stale `baseVersion` with 409.
 */
export const profilePatchSchema = z
  .object({
    baseVersion: z.number().int().min(0),
    answers: brandAnswersSchema.optional(),
    clear: z.array(z.enum(BRAND_ANSWER_KEYS as [string, ...string[]])).max(32).optional(),
    progress: progressSchema.optional(),
    complete: z.boolean().optional(),
    skip: z.boolean().optional(),
  })
  .strict();
export type ProfilePatch = z.infer<typeof profilePatchSchema>;
