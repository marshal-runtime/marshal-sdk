import type { BrandAnswerKey } from "./answers.js";

export interface IntakeStep {
  id: string;
  title: string;
  /** One line under the title. */
  hint: string;
  /** The answer fields this screen collects, in display order. */
  fields: readonly BrandAnswerKey[];
}

/**
 * The screens, in order. One topic per screen so each fits a 390 px wide phone without scrolling sideways.
 * Zyg's order is kept (brand, voice, audience, selling, product) with the brand-only questions grouped by theme.
 */
export const INTAKE_STEPS = [
  { id: "about", title: "Your brand", hint: "The basics, in your own words.", fields: ["brand_name", "tagline", "category", "origin_story", "main_problem"] },
  { id: "look", title: "How it looks", hint: "Marley uses this when it makes images and documents for you.", fields: ["logo_url", "color_palette", "fonts"] },
  { id: "audience", title: "Who you sell to", hint: "Add up to five kinds of customer. Mark the main one.", fields: ["target_personas"] },
  { id: "voice", title: "How you sound", hint: "Words that fit your brand, and words that do not.", fields: ["tone_words", "not_tone_words", "slogans"] },
  { id: "rules", title: "What you never say", hint: "Claims and angles Marley must not use.", fields: ["not_slogans"] },
  { id: "claims", title: "What you promise", hint: "Each claim you make, and what backs it up.", fields: ["claims"] },
  { id: "edge", title: "Your edge", hint: "Who you compete with, and what they cannot copy.", fields: ["competitors", "moat"] },
  { id: "selling", title: "Where you sell and advertise", hint: "Rough numbers are fine. Only owners see these. Marley uses them only in an owner's direct chat.", fields: ["currency", "annual_revenue", "sales_channels", "marketing_channels"] },
  { id: "products", title: "Your key products", hint: "The ones that matter most.", fields: ["products"] },
  { id: "focus", title: "What should Marley watch first?", hint: "Pick any. You can change this later.", fields: ["focus"] },
] as const satisfies readonly IntakeStep[];

export type IntakeStepId = (typeof INTAKE_STEPS)[number]["id"];
export const INTAKE_STEP_IDS = INTAKE_STEPS.map((step) => step.id) as IntakeStepId[];
