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
  /**
   * Datasets a `databot.bq.query` SELECT may read rows of, by exact name. Empty by default: the service account has
   * `jobUser` and `metadataViewer` and no `dataViewer`, so databot reads metadata only (table lists, `TABLE_STORAGE`).
   * A deployment that is later granted `dataViewer` names the datasets here.
   */
  datasets: string[];
  /**
   * The dataset families `cadence` keys name: a brand's raw dataset (`raw` matches any name of the family, `rawFor` is the
   * name of one brand's live one, `{compact}` being its UUID without dashes), and the shared marts every brand's build writes.
   */
  families: { raw: string; rawFor: string; marts: string[] };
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

export const ZYGSTINCT: WatchConfig = {
  project: "zyg-ecom-zygstinct",
  region: "us",
  composer: { environment: "zyg-ecom-zygstinct-airflow", location: "us-central1" },
  dags: ZYGSTINCT_DAGS,
  datasets: [],
  // `brand_<32 hex>_<source>` with an optional `_v_<14 digits>_<8 hex>` copy suffix (data/airflow/dags/common/config.py RAW_DATASET_RE).
  families: { raw: "^brand_[0-9a-f]{32}_[a-z0-9_]+$", rawFor: "brand_{compact}_shopify", marts: ["zyg_layer", "zyg_analytics"] },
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
      rawFor: typeof families.rawFor === "string" ? families.rawFor : base.families.rawFor,
      marts: list(families.marts, base.families.marts, "families.marts"),
    },
    cadence: { raw: hours(cadence.raw, base.cadence.raw, "cadence.raw"), marts: hours(cadence.marts, base.cadence.marts, "cadence.marts") },
    pipeline: Object.fromEntries(Object.entries(base.pipeline).map(([key, value]) => [key, text(pipeline[key], value, `pipeline.${key}`)])) as unknown as PipelineNames,
  };
  new RegExp(merged.families.raw);
  if (!merged.families.rawFor.includes("{compact}") || !isRawDataset(merged, rawDatasetFor(merged, "0".repeat(32)))) throw new Error("databot configuration: families.rawFor must contain {compact} and name a dataset of the raw family.");
  return merged;
}

/** A dataset name from outside (an Airflow result) is a plain name of the raw family before it is read. */
export const isRawDataset = (config: WatchConfig, name: unknown): name is string => typeof name === "string" && NAME.test(name) && new RegExp(config.families.raw).test(name);

/** A brand's live raw dataset by its name: the dashed UUID of Airflow's `brand_ids` without dashes, in the family's template. */
export const rawDatasetFor = (config: WatchConfig, brandId: string): string => config.families.rawFor.replace("{compact}", brandId.replaceAll("-", "").toLowerCase());
