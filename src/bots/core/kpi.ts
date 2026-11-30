import type { KpiMeasurement } from "../types.js";

/** A KPI window (`^\\d{1,4}(h|d)$`) in milliseconds. */
export function kpiWindowMs(window: string): number {
  void window;
  throw new Error("not implemented yet (Lane A core)");
}

/** Validates a measure capability's output as a KpiMeasurement; throws on anything else. No model computes a KPI. */
export function parseKpiMeasurement(value: unknown): KpiMeasurement {
  void value;
  throw new Error("not implemented yet (Lane A core)");
}
