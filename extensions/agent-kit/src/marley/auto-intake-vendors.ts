// Extract of zygstinct apps/agent-server/src/auto-intake-vendors.ts at 854edecba: only IntakeVendors:declare.
import type { Logger } from "./logger.js";
import type { Store } from "./store.js";
import type { VertexAuth } from "./vertex.js";

export interface Review {
  rating: number | null;
  title: string | null;
  text: string | null;
  date: string | null;
  language: string | null;
  verified: boolean | null;
  replied: boolean;
}

export type ReviewsResult =
  | { status: "pending"; detail: string }
  | { status: "ready"; domain: string; trustpilotRating: number | null; reviewsCount: number | null; reviews: Review[] }
  | { status: "none"; domain: string; detail: string }
  | { status: "failed"; detail: string }
  | { status: "unavailable"; detail: string };

export type ResearchResult =
  | { status: "running"; startedAt: string }
  | { status: "ready"; report: string; truncated: boolean }
  | { status: "failed"; detail: string }
  | { status: "unavailable"; detail: string };

export interface IntakeVendorsDeps {
  store: Store;
  logger: Logger;
  now?: () => number;
  fetch?: typeof fetch;
  /** The brand's website on file (directory), never the run's input. */
  websiteOf: (brandId: string) => Promise<string | null>;
  /** DataForSEO login and password from Secret Manager (config.intakeVendors); absent: reviews are unavailable. */
  dataForSeo?: { login: () => Promise<string | null>; password: () => Promise<string | null> };
  /** LiteLLM's origin and key (config.vertex, liteLlmAuth); absent: Deep Research is unavailable. */
  gemini?: { origin: string; auth: VertexAuth };
}

export declare class IntakeVendors {
  private readonly now;
  private readonly fetch;
  /** One vendor call per brand at a time, so two polls never post twice. */
private readonly busy;
  private readonly deps;
  constructor(deps: IntakeVendorsDeps);
  get reviewsAvailable(): boolean;
  get researchAvailable(): boolean;
  /** `marley.intake.reviews`: the brand's own Trustpilot reviews. First call posts the two tasks; later calls poll them; then the stored result. */
reviews(brandId: string): Promise<ReviewsResult>;
  /** `marley.intake.deep_research`: first call (with a brief) starts the one interaction; later calls poll it; then the stored report. */
deepResearch(brandId: string, brief: unknown): Promise<ResearchResult>;
  private serial;
  private row;
  private set;
  private reviewsNow;
  private reviewsFailed;
  private researchNow;
  private researchFailed;
  private dataForSeoAuth;
  private call;
}
