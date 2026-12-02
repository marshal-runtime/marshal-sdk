// What databot watches, as configuration: the project, the Composer environment, the DAGs, the datasets its BigQuery reads
// may touch and how stale each family of data may get. Nothing in the code names a project, a DAG or a dataset; the
// defaults below are zygstinct's (zyg-edge/zygstinct data/airflow/dags and data/dbt at main 39ccaaa74, checked against
// test/fixtures/zygstinct/dags.json), and a bot's configuration may replace any part of them.

export interface PipelineNames {
  /** The DAG that builds every brand's tables, and its tasks: the check, the shared dbt build, the mapped per-brand build. */
  dagId: string;
  checkTask: string;
  sharedBuildTask: string;
  brandBuildTask: string;
  /** The task whose result lists the states of the brands that build alone (its list index is the mapped task's `map_index`). */
  brandsAloneTask: string;
  /** The DAG that runs every dbt test daily, and its task. */
  testsDagId: string;
  testsTask: string;
}

export interface WatchConfig {
  project: string;
  /** BigQuery region of the project's `region-<region>` INFORMATION_SCHEMA views. */
  region: string;
  composer: { environment: string; location: string };
  /** The DAGs databot watches; a paused one is skipped. */
  dags: string[];
  /** The datasets (prod) a `databot.bq.query` SELECT may read, by exact name. */
  datasets: string[];
  /** The dataset families `cadence` keys name: a brand's raw dataset, and the shared marts every brand's build writes. */
  families: { raw: RegExp | string; marts: string[] };
  /** Hours a family may go without a change before it is red. */
  cadence: { raw: number; marts: number };
  pipeline: PipelineNames;
}

/** zygstinct's DAG ids, from `dag_id=` in data/airflow/dags/*.py. */
export const ZYGSTINCT_DAGS = [
  "bq_postgres_mirror",
  "dbt_daily_tests",
  "fivetran_health",
  "footage_dispatch",
  "marley_cogs_daily",
  "marley_pixel_events",
  "marley_pixel_manual",
  "monday_files",
  "shopify_brand_dispatch",
  "shopify_brand_pipeline",
  "shopify_compliance",
  "shopify_reports_pull",
  "shopify_store_load",
  "triple_whale_pull",
];

/** The prod datasets dbt writes (`+schema:` in data/dbt/dbt_project.yml), the seeds and entities datasets, and the pixel and ops landing datasets. No dev dataset. */
export const ZYGSTINCT_DATASETS = [
  "dbt_staging",
  "dbt_seeds",
  "dbt_int_orders",
  "dbt_int_customers",
  "dbt_int_support",
  "dbt_int_work",
  "dbt_int_ad_metrics",
  "dbt_int_email_sms",
  "unified_shopify",
  "zyg_layer",
  "zyg_analytics",
  "sales_shopify",
  "sales_amazon",
  "marketing_facebook",
  "marketing_google",
  "marketing_tiktok",
  "marketing_applovin",
  "marketing_taboola",
  "marketing_amazon",
  "entities",
  "marley_pixel",
  "marley_ops",
];

export const ZYGSTINCT: WatchConfig = {
  project: "zyg-ecom-zygstinct",
  region: "us",
  composer: { environment: "zyg-ecom-zygstinct-airflow", location: "us-central1" },
  dags: ZYGSTINCT_DAGS,
  datasets: ZYGSTINCT_DATASETS,
  // `brand_<32 hex>_<source>` with an optional `_v_<14 digits>_<8 hex>` copy suffix (data/airflow/dags/common/config.py RAW_DATASET_RE).
  families: { raw: "^brand_[0-9a-f]{32}_[a-z0-9_]+$", marts: ["zyg_layer", "zyg_analytics"] },
  cadence: { raw: 6, marts: 6 },
  pipeline: {
    dagId: "shopify_brand_pipeline",
    checkTask: "check_new_data",
    sharedBuildTask: "dbt_build",
    brandBuildTask: "alone.brand_build",
    brandsAloneTask: "brands_alone",
    testsDagId: "dbt_daily_tests",
    testsTask: "run_tests",
  },
};

const unique = (values: readonly string[]) => [...new Set(values)];
const NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,249}$/;

/** The configuration a bot runs with: zygstinct's defaults, each given part replacing its default. Throws on a malformed part. */
export function watchConfig(given: Record<string, any> | undefined): WatchConfig {
  const base = ZYGSTINCT;
  const g = given ?? {};
  const list = (value: unknown, fallback: readonly string[], what: string) => {
    if (value === undefined) return [...fallback];
    if (!Array.isArray(value) || value.some((entry) => typeof entry !== "string" || !NAME.test(entry))) throw new Error(`databot configuration: ${what} must be a list of names.`);
    return unique(value as string[]);
  };
  const text = (value: unknown, fallback: string, what: string) => {
    if (value === undefined) return fallback;
    if (typeof value !== "string" || !NAME.test(value)) throw new Error(`databot configuration: ${what} must be a name.`);
    return value;
  };
  const hours = (value: unknown, fallback: number, what: string) => {
    if (value === undefined) return fallback;
    if (typeof value !== "number" || !(value > 0) || value > 24 * 30) throw new Error(`databot configuration: ${what} must be hours between 0 and 720.`);
    return value;
  };
  const composer = (g.composer ?? {}) as Record<string, unknown>;
  const pipeline = (g.pipeline ?? {}) as Record<string, unknown>;
  const families = (g.families ?? {}) as Record<string, unknown>;
  const cadence = (g.cadence ?? {}) as Record<string, unknown>;
  const merged: WatchConfig = {
    project: text(g.project, base.project, "project"),
    region: text(g.region, base.region, "region"),
    composer: { environment: text(composer.environment, base.composer.environment, "composer.environment"), location: text(composer.location, base.composer.location, "composer.location") },
    dags: list(g.dags, base.dags, "dags"),
    datasets: list(g.datasets, base.datasets, "datasets"),
    families: {
      raw: typeof families.raw === "string" ? families.raw : base.families.raw,
      marts: list(families.marts, base.families.marts, "families.marts"),
    },
    cadence: { raw: hours(cadence.raw, base.cadence.raw, "cadence.raw"), marts: hours(cadence.marts, base.cadence.marts, "cadence.marts") },
    pipeline: Object.fromEntries(Object.entries(base.pipeline).map(([key, value]) => [key, text(pipeline[key], value, `pipeline.${key}`)])) as unknown as PipelineNames,
  };
  new RegExp(merged.families.raw as string);
  return merged;
}

/** A dataset name the reads put in SQL: a name from outside (an Airflow result) is checked against the raw family before it is used. */
export const isRawDataset = (config: WatchConfig, name: unknown): name is string => typeof name === "string" && new RegExp(config.families.raw as string).test(name);
