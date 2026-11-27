// Extract of zygstinct apps/agent-server/src/connect-ladder.ts at 854edecba: only ConnectOffers, LADDER.
import { type ConnectorProvider } from "@zygstinct/shared";

export interface ConnectOffers {
  /** Public origin of the web app; links are `<webUrl>/connections?source=<provider>`. */
  webUrl: string;
  /** Sources the web app currently offers a tile for. */
  offered: readonly ConnectorProvider[];
}

export interface Rung {
  provider: ConnectorProvider;
  label: string;
  /**
   * What Marley can do for the brand once this source is in, said for him, not to the person. It promises only what the
   * warehouse models deliver today (PI08): a source with nothing modelled beyond its records says so.
   */
  unlocks: string;
  /** Sources that must be connected before this one can be connected or is worth anything. */
  after?: readonly ConnectorProvider[];
  /** A grant of access to an outside account (Meta, Google Workspace), not a data source: any member can connect it, but a first reply never ends on it as the next data source. */
  grant?: boolean;
  /** Sources that do the same job: one connected covers the rest. */
  group?: string;
}

/**
 * The order in which sources pay off for a typical brand. Each step adds value on top of the one before. It is also the
 * catalog of every source Marley supports (journey.ts); a source the web does not show is never linked (CONNECT_OFFERS).
 */
export const LADDER: readonly Rung[] = [
  { provider: "shopify", label: "Shopify", unlocks: "orders, revenue, products and customers: what sells, to whom, new against returning buyers, discounts and refunds" },
  { provider: "meta_ads", label: "Meta Ads", unlocks: "Facebook and Instagram spend and results by campaign and ad, and ROAS set against Shopify sales", after: ["shopify"] },
  { provider: "triple_whale", label: "Triple Whale", unlocks: "Triple Whale's attributed orders for the store, by channel (what it shows depends on the rows that have actually synced, which Marley checks before saying anything)", after: ["shopify"] },
  { provider: "meta_access", label: "Marley's Meta access", unlocks: "live budgets and delivery status straight from the ad account, and the permission any ad change the owner approves will need (Marley does not make changes yet)", grant: true },
  { provider: "klaviyo", label: "Klaviyo", unlocks: "your Klaviyo contacts (flow and campaign results are not available yet)" },
  { provider: "google_ads", label: "Google Ads", unlocks: "Google Ads spend and results by campaign and ad group, next to Meta" },
  { provider: "tiktok_ads", label: "TikTok Ads", unlocks: "your TikTok Ads connection (nothing from it is modelled yet, so TikTok spend and results are not available)" },
  { provider: "recharge", label: "Recharge", unlocks: "Recharge subscriptions, charges and customers (subscriber counts and churn come from those records)" },
  { provider: "gorgias", label: "Gorgias", unlocks: "your Gorgias customers (ticket reasons and volumes are not available yet)", group: "support" },
  { provider: "intercom", label: "Intercom", unlocks: "your Intercom connection (nothing from it is modelled yet, so conversations are not available)", group: "support" },
  { provider: "amazon_seller", label: "Amazon Seller", unlocks: "Amazon orders, returns and buyers next to the Shopify ones, sessions and sales per listing, and FBA stock (Amazon money in another currency than the store's stays out of the combined totals, since Marley converts no currency)" },
  { provider: "amazon_ads", label: "Amazon Ads", unlocks: "Amazon Ads spend and results by campaign, ad group, ad, keyword or target and customer search term, next to the other ad channels (spend in another currency than the store's stays out of the combined totals)" },
  { provider: "applovin", label: "AppLovin", unlocks: "your AppLovin connection (its raw tables sync, but nothing is modelled yet, so AppLovin results are not available)" },
  { provider: "taboola", label: "Taboola", unlocks: "Taboola spend, clicks and conversions per campaign and day next to your other ad platforms, and your top Taboola items" },
  { provider: "google_search_console", label: "Google Search Console", unlocks: "organic Google search clicks, impressions and average position per day, per page and per search query (Google keeps the last 16 months; branded and non-branded searches are not split yet)" },
  { provider: "yotpo", label: "Yotpo", unlocks: "your Yotpo connection (its raw tables sync, but nothing is modelled yet, so reviews are not available)" },
  { provider: "monday", label: "monday.com", unlocks: "your monday.com connection (all its tables sync, including updates, replies and file metadata, but nothing is modelled yet, so boards, tasks and their statuses are not available)" },
  { provider: "flashy", label: "Flashy", unlocks: "Flashy email and SMS results by campaign, by day and by automation: sends, clicks, purchases and the revenue Flashy attributes to them (Flashy's own attribution in the account's currency, never added to Shopify sales)" },
  { provider: "posthog", label: "PostHog", unlocks: "your PostHog connection (its events and people sync, but nothing is modelled yet, so funnels, signups and product usage are not available)" },
  { provider: "google_drive", label: "Google Drive", unlocks: "the documents and sheets the brand chooses to share: plans, briefs and price lists" },
];
