// How databot reads the brand pipeline from Airflow's REST API, GET only: a run's dispatched brands, the live raw dataset
// each brand's check chose, the shared dbt build and the mapped per-brand builds with their dbt receipts. Pure over an
// injected `get`, so tests feed it zygstinct-shaped answers.
import { rawDatasetFor, type PipelineNames, type WatchConfig } from "./watch.js";

type Row = Record<string, any>;

/** One Airflow GET: the path under /api/v1 and an optional Accept header. Throws on a non-2xx answer. */
export type AirflowGet = (path: string, accept?: string) => Promise<{ status: number; body: string }>;

/** What a dbt build left in its XCom (`common/pipeline.py` build_receipt, plus `informational` and `skipped`). */
export interface Receipt {
  tested: boolean;
  testedModels: string[];
  informational: string[];
  skipped: string[];
}

export interface BuildUnit {
  lane: "shared" | "alone";
  state: string;
  /** The brand of a mapped build; a shared build covers `brandIds`. */
  brandId?: string;
  brandIds?: string[];
  mapIndex?: number;
  endDate?: string;
  /** Absent when the task left no readable receipt (it failed before dbt reported, or the XCom is not JSON). */
  receipt?: Receipt;
}

export interface PipelineRun {
  runId: string;
  state: string;
  startDate?: string;
  endDate?: string;
  /** `conf.brand_ids` of the run: the brands the hourly dispatch asked it for (every brand with a raw dataset). */
  dispatched: string[];
  /** `conf.brand_id` of a one-brand run (manual or webhook). */
  single?: string;
  /** The brands the run's check chose to build, with the raw dataset each uses. */
  checked: { brandId: string; rawDataset?: string; buildsAlone: boolean }[];
  /** Brands whose check raised. */
  checkFailed: string[];
  builds: BuildUnit[];
}

const enc = encodeURIComponent;
const stringsOf = (value: unknown): string[] => (Array.isArray(value) ? value.filter((entry): entry is string => typeof entry === "string") : []);

/**
 * The query of one XCom read. Airflow 2.10 answers `value` as `str(obj)` (a Python repr) unless `stringify=false`, so every
 * read asks for the native value; `mapIndex` picks one mapped instance.
 */
export const xcomQuery = (mapIndex?: number): string => `?stringify=false${mapIndex === undefined ? "" : `&map_index=${mapIndex}`}`;

/** The value of one XCom entry (read with `stringify=false`), or undefined when it is absent or a Python repr, which is not read. */
export function xcomValue(body: string): unknown {
  let entry: Row;
  try {
    entry = JSON.parse(body) as Row;
  } catch {
    return undefined;
  }
  const value = entry?.value;
  if (typeof value !== "string") return value;
  try {
    return JSON.parse(value);
  } catch {
    return undefined;
  }
}

export function receiptOf(value: unknown): Receipt | undefined {
  if (!value || typeof value !== "object" || typeof (value as Row).tested !== "boolean") return undefined;
  const receipt = value as Row;
  return { tested: receipt.tested, testedModels: stringsOf(receipt.tested_models), informational: stringsOf(receipt.informational), skipped: stringsOf(receipt.skipped) };
}

const xcom = async (get: AirflowGet, dagId: string, runId: string, taskId: string, mapIndex?: number): Promise<unknown> => {
  try {
    const response = await get(`/api/v1/dags/${enc(dagId)}/dagRuns/${enc(runId)}/taskInstances/${enc(taskId)}/xcomEntries/return_value${xcomQuery(mapIndex)}`);
    return xcomValue(response.body);
  } catch (error) {
    if (isNotGranted(error)) throw error;
    return undefined;
  }
};

const isNotGranted = (error: unknown): boolean => (error as { code?: unknown } | undefined)?.code === "not-granted";

const taskInstance = async (get: AirflowGet, dagId: string, runId: string, taskId: string): Promise<Row | undefined> => {
  try {
    return JSON.parse((await get(`/api/v1/dags/${enc(dagId)}/dagRuns/${enc(runId)}/taskInstances/${enc(taskId)}`)).body) as Row;
  } catch (error) {
    if (isNotGranted(error)) throw error;
    return undefined;
  }
};

/** The mapped instances of one task of a run (`listMapped`), one row per `map_index`. */
export async function mappedInstances(get: AirflowGet, dagId: string, runId: string, taskId: string): Promise<Row[]> {
  try {
    const page = JSON.parse((await get(`/api/v1/dags/${enc(dagId)}/dagRuns/${enc(runId)}/taskInstances/${enc(taskId)}/listMapped?limit=100`)).body) as Row;
    return (page.task_instances ?? []) as Row[];
  } catch (error) {
    if (isNotGranted(error)) throw error;
    return [];
  }
}

/** Reads one run of the brand pipeline: its brands, its live datasets and its builds with their receipts. */
export async function readPipelineRun(get: AirflowGet, names: PipelineNames, run: Row): Promise<PipelineRun> {
  const runId = String(run.dag_run_id);
  const conf = (run.conf ?? {}) as Row;
  const out: PipelineRun = {
    runId,
    state: String(run.state),
    ...(run.start_date ? { startDate: String(run.start_date) } : {}),
    ...(run.end_date ? { endDate: String(run.end_date) } : {}),
    dispatched: stringsOf(conf.brand_ids),
    ...(typeof conf.brand_id === "string" && conf.brand_id ? { single: conf.brand_id } : {}),
    checked: [],
    checkFailed: [],
    builds: [],
  };
  const checked = (await xcom(get, names.dagId, runId, names.checkTask)) as Row | undefined;
  for (const state of (Array.isArray(checked?.states) ? checked!.states : []) as Row[]) {
    if (typeof state?.brand_id !== "string") continue;
    out.checked.push({ brandId: state.brand_id, ...(typeof state.raw_dataset === "string" ? { rawDataset: state.raw_dataset } : {}), buildsAlone: state.builds_alone === true });
  }
  out.checkFailed = stringsOf(checked?.failed);

  const shared = await taskInstance(get, names.dagId, runId, names.sharedBuildTask);
  if (shared && shared.state) {
    const receipt = receiptOf(await xcom(get, names.dagId, runId, names.sharedBuildTask));
    out.builds.push({
      lane: "shared",
      state: String(shared.state),
      brandIds: out.checked.filter((brand) => !brand.buildsAlone).map((brand) => brand.brandId),
      ...(shared.end_date ? { endDate: String(shared.end_date) } : {}),
      ...(receipt ? { receipt } : {}),
    });
  }
  const mapped = await mappedInstances(get, names.dagId, runId, names.brandBuildTask);
  if (mapped.length) {
    const alone = ((await xcom(get, names.dagId, runId, names.brandsAloneTask)) ?? []) as Row[];
    for (const instance of mapped) {
      const mapIndex = Number(instance.map_index);
      const receipt = instance.state === "success" ? receiptOf(await xcom(get, names.dagId, runId, names.brandBuildTask, mapIndex)) : undefined;
      const brandId = Array.isArray(alone) ? alone[mapIndex]?.brand_id : undefined;
      out.builds.push({
        lane: "alone",
        state: String(instance.state),
        mapIndex,
        ...(typeof brandId === "string" ? { brandId } : {}),
        ...(instance.end_date ? { endDate: String(instance.end_date) } : {}),
        ...(receipt ? { receipt } : {}),
      });
    }
  }
  return out;
}

/** A build counts as tested when it succeeded and its receipt says so. */
export const buildTested = (build: BuildUnit): boolean => build.state === "success" && build.receipt?.tested === true;

const ENDED = new Set(["success", "failed"]);

/**
 * Each brand's outcome in its latest ended run that took it up: the brands the check chose to build, and those whose check
 * raised, with whether the build that covers them succeeded (the shared build for a brand that builds with the others, its own
 * mapped build for one that builds alone). A run still running is skipped: its build has not answered. `runs` newest first.
 */
export function brandOutcomes(runs: readonly PipelineRun[]): Map<string, boolean> {
  const outcomes = new Map<string, boolean>();
  for (const run of runs) {
    if (!ENDED.has(run.state)) continue;
    const built = new Set(builtBrands(run));
    for (const brand of run.checked) if (!outcomes.has(brand.brandId)) outcomes.set(brand.brandId, built.has(brand.brandId));
    for (const brandId of run.checkFailed) if (!outcomes.has(brandId)) outcomes.set(brandId, false);
  }
  return outcomes;
}

/** The brands a run built successfully: the shared build's brands when it passed, each mapped brand whose build passed. */
export function builtBrands(run: PipelineRun): string[] {
  const built: string[] = [];
  for (const build of run.builds) {
    if (build.state !== "success") continue;
    if (build.lane === "alone" && build.brandId) built.push(build.brandId);
    if (build.lane === "shared") built.push(...(build.brandIds ?? []));
  }
  return built;
}

/**
 * The brands to watch for fresh data and the raw dataset each one's is: the brands the newest hourly dispatch asked for (all
 * of them, whether or not they had new data), plus the brand of any one-brand run, each in the configured raw dataset, with
 * the dataset a check chose (a versioned copy) overriding it for that brand. `runs` newest first.
 */
export function watchedBrands(config: WatchConfig, runs: readonly PipelineRun[]): Map<string, string> {
  const brands = new Map<string, string>();
  const batch = runs.find((run) => run.dispatched.length);
  for (const brandId of batch?.dispatched ?? []) brands.set(brandId, rawDatasetFor(config, brandId));
  for (const run of runs) if (run.single && !brands.has(run.single)) brands.set(run.single, rawDatasetFor(config, run.single));
  const overridden = new Set<string>();
  for (const run of runs) {
    for (const brand of run.checked) {
      if (!brands.has(brand.brandId) || overridden.has(brand.brandId) || !brand.rawDataset) continue;
      brands.set(brand.brandId, brand.rawDataset);
      overridden.add(brand.brandId);
    }
  }
  return brands;
}
