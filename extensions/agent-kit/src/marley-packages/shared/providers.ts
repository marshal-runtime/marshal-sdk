export const CONNECTOR_PROVIDERS = [
  "shopify",
  "meta_ads",
  "meta_access",
  "google_ads",
  "tiktok_ads",
  "klaviyo",
  "gorgias",
  "intercom",
  "triple_whale",
  "recharge",
  "amazon_seller",
  "amazon_ads",
  "applovin",
  "yotpo",
  "monday",
  "flashy",
  "posthog",
  "google_drive",
  "google_workspace",
  "google_workspace_actions",
  "google_footage",
  "shopify_reports",
  "taboola",
  "google_search_console",
] as const;
export type ConnectorProvider = (typeof CONNECTOR_PROVIDERS)[number];

/**
 * The providers Airflow announces as data.source.ready (its dataSource): every Fivetran source a sync can land
 * (data/airflow/dags/common/config.py SOURCES) under its provider id (fivetran.PROVIDERS). A wait on any other provider never
 * fires. data/airflow/tests/test_brands_events.py keeps this list equal to what Airflow sends.
 */
export const READY_SOURCES = [
  "shopify",
  "meta_ads",
  "google_ads",
  "tiktok_ads",
  "gorgias",
  "intercom",
  "klaviyo",
  "recharge",
  "triple_whale",
  "amazon_seller",
  "amazon_ads",
  "applovin",
  "yotpo",
  "monday",
  "flashy",
  "taboola",
  "google_search_console",
] as const satisfies readonly ConnectorProvider[];
export type ReadySource = (typeof READY_SOURCES)[number];

export const CONNECTION_STATUSES = ["pending", "connected", "failed", "broken"] as const;
export type ConnectionStatus = (typeof CONNECTION_STATUSES)[number];
