import { z } from "zod";

/**
 * The brand intake answers. Field names follow the intake Zyg runs today (copied, not imported), so a ready intake maps
 * onto this shape with renames only. Differences from that schema are listed in docs/plans/brand-intake.md.
 *
 * Every field is optional: the intake can be skipped at any step and finished later. A field is `{value, source}`;
 * `source` says who last supplied the value, and a DETECTED or IMPORTED value never replaces a USER value.
 */
export const ANSWER_SOURCES = ["USER", "DETECTED", "IMPORTED"] as const;
export type AnswerSource = (typeof ANSWER_SOURCES)[number];
const source = z.enum(ANSWER_SOURCES);

const text = (max: number) => z.string().trim().min(1).max(max);
const field = <T extends z.ZodType>(value: T) => z.object({ value, source }).strict();

const HEX_OR_EMPTY = /^(#[0-9A-Fa-f]{6})?$/;
const DOMAIN = /^ *(?:https?:\/\/)?(?:[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?\.)+[A-Za-z]{2,63}(?:[/?#][^ ]*)? *$/i;

export const CLAIM_TYPES = ["CLINICAL", "SOCIAL", "PERSON_AUTHORITY", "ORGANIZATION_AUTHORITY"] as const;
export const SALES_CHANNELS = ["DTC_WEBSITE", "AMAZON", "RETAIL", "WHOLESALE", "OTHER_MARKETPLACE"] as const;
export const SALES_FREQUENCIES = ["MONTHLY", "QUARTERLY", "YEARLY"] as const;
export const MARKETING_CHANNELS = ["facebook_ads", "google_ads", "influencer", "tiktok", "other"] as const;
export const MARKET_FRAMINGS = ["Premium", "Everyday", "Luxury", "Clinical/Professional", "Mass-market"] as const;
/** Marley's own addition: what the owner wants Marley to watch first. Drives the day-0 message. */
export const FOCUS_AREAS = ["sales", "ads", "customers", "products", "reports", "competitors"] as const;

const claim = z
  .object({
    claim: text(300),
    evidence: z.string().trim().max(600).default(""),
    type: z.enum(CLAIM_TYPES),
    source_name: text(120).optional(),
    source: source.optional(),
  })
  .strict();

const persona = z
  .object({
    label: text(120),
    gender: z.string().trim().max(120).default(""),
    age_range: z.string().trim().max(120).default(""),
    lifestyle: z.string().trim().max(200).default(""),
    interest: z.string().trim().max(200).default(""),
    is_primary: z.boolean().optional(),
    source: source.optional(),
  })
  .strict();

const competitor = z
  .object({
    brand: text(120),
    domain: z.string().regex(DOMAIN).max(200).optional(),
    main_difference: text(600),
    source: source.optional(),
  })
  .strict();

const salesChannel = z
  .object({
    channel: z.enum(SALES_CHANNELS),
    is_primary_channel: z.boolean().optional(),
    frequency: z.enum(SALES_FREQUENCIES),
    revenue: z.number().min(0).max(1e12),
    source: source.optional(),
  })
  .strict();

const marketingChannel = z
  .object({
    channel: z.enum(MARKETING_CHANNELS),
    monthly_budget: z.number().min(0).max(1e10),
    cpa: z.number().min(0).max(1e7),
    cpm: z.number().min(0).max(1e7),
    source: source.optional(),
  })
  .strict();

export const PRODUCT_FORMATS = ["CREAM", "SERUM", "OIL", "GEL", "LOTION", "SPRAY", "POWDER", "PILLS_CAPSULES", "WIPES"] as const;
export const PRODUCT_SIZE_UNITS = ["ML", "GRAM", "OZ", "FL_OZ", "CAPSULES", "PCS"] as const;
/** A brand can list many products. Zyg's export holds all of them; the import reads at most 1 MB, so this is far above any real catalog. */
export const MAX_PRODUCTS = 200;

const productText = (max: number) => z.string().trim().min(1).max(max).optional();

const product = z
  .object({
    name: text(160),
    description: z.string().trim().max(1000).default(""),
    price: z.number().min(0).max(1e8).optional(),
    pain_points: z.string().trim().max(1000).default(""),
    market_framing: z.enum(MARKET_FRAMINGS).optional(),
    usps: z.array(z.object({ claim: text(300), evidence: z.string().trim().max(600).default("") }).strict()).max(5).default([]),
    badges: z.array(text(60)).max(12).default([]),
    ingredients: productText(2000),
    ingredient_highlights: productText(1000),
    expected_results: productText(1000),
    usage_instructions: productText(1000),
    claims: z.array(claim).max(8).optional(),
    format: z.enum(PRODUCT_FORMATS).optional(),
    size: z.object({ amount: z.number().positive().max(1e6), unit: z.enum(PRODUCT_SIZE_UNITS) }).strict().optional(),
    is_active: z.boolean().optional(),
    source: source.optional(),
  })
  .strict();

const wordList = (maxItems: number, maxLength: number) => z.array(text(maxLength)).min(1).max(maxItems);

export const brandAnswersSchema = z
  .object({
    brand_name: field(text(120)),
    tagline: field(text(200)),
    category: field(text(200)),
    origin_story: field(text(4000)),
    main_problem: field(text(2000)),
    moat: field(text(2000)),
    logo_url: field(z.url({ protocol: /^https$/ }).max(500)),
    color_palette: field(
      z
        .object({
          primary: z.string().regex(HEX_OR_EMPTY),
          secondary: z.string().regex(HEX_OR_EMPTY),
          accent: z.string().regex(HEX_OR_EMPTY),
          background: z.string().regex(HEX_OR_EMPTY),
          text: z.string().regex(HEX_OR_EMPTY),
        })
        .strict(),
    ),
    fonts: field(z.object({ headline: z.string().trim().max(80), body: z.string().trim().max(80) }).strict()),
    tone_words: field(wordList(12, 40)),
    not_tone_words: field(wordList(12, 40)),
    slogans: field(wordList(5, 120)),
    not_slogans: field(wordList(15, 200)),
    claims: field(z.array(claim).min(1).max(15)),
    target_personas: field(
      z
        .array(persona)
        .min(1)
        .max(5)
        .refine((rows) => rows.filter((row) => row.is_primary).length <= 1, "At most one persona may be primary."),
    ),
    competitors: field(z.array(competitor).min(1).max(10)),
    currency: field(z.string().regex(/^[A-Z]{3}$/)),
    annual_revenue: field(z.number().min(0).max(1e12)),
    sales_channels: field(
      z
        .array(salesChannel)
        .min(1)
        .max(8)
        .refine((rows) => rows.filter((row) => row.is_primary_channel).length <= 1, "At most one channel may be primary."),
    ),
    marketing_channels: field(z.array(marketingChannel).min(1).max(8)),
    products: field(z.array(product).min(1).max(MAX_PRODUCTS)),
    focus: field(z.object({ areas: z.array(z.enum(FOCUS_AREAS)).max(FOCUS_AREAS.length), note: z.string().trim().max(500).default("") }).strict()),
  })
  .partial()
  .strict();

export type BrandAnswers = z.infer<typeof brandAnswersSchema>;
export type BrandAnswerKey = keyof BrandAnswers;
export const BRAND_ANSWER_KEYS = Object.keys(brandAnswersSchema.shape) as BrandAnswerKey[];

/**
 * The size of the stored answers. All answers except `products` share 60,000 bytes (UTF-8 JSON). The products answer has its own
 * bound, sized for MAX_PRODUCTS products at about 4 KB each; the import (1 MB source cap) trims to it, and the shared JSON file for the
 * agent stays under the 1 MiB write limit of the VM with it.
 */
export const MAX_ANSWERS_BYTES = 60_000;
export const MAX_PRODUCTS_BYTES = 800_000;

const utf8 = (value: unknown): number => new TextEncoder().encode(JSON.stringify(value)).length;

/** Null when the answers fit their budgets, else which budget they exceed. */
export function answersTooLarge(answers: Partial<Record<string, unknown>>): "products" | "profile" | null {
  const { products, ...rest } = answers;
  if (products !== undefined && utf8(products) > MAX_PRODUCTS_BYTES) return "products";
  return utf8(rest) > MAX_ANSWERS_BYTES ? "profile" : null;
}

/** Fields that hold money. They go to the owner-only memory file on the VM, never to the brand-wide one. */
export const FINANCIAL_KEYS = ["currency", "annual_revenue", "sales_channels", "marketing_channels"] as const satisfies readonly BrandAnswerKey[];
