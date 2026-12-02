import type { KpiMeasurement } from "../types.js";

const invalid = (message: string) => Object.assign(new Error(message), { code: "invalid-request" });
const WINDOW = /^(\d{1,4})(h|d)$/;
const MAX_DETAIL_BYTES = 4096;

/** A KPI window (`^\d{1,4}(h|d)$`) in milliseconds. */
export function kpiWindowMs(window: string): number {
  const match = WINDOW.exec(window);
  if (!match) throw invalid(`KPI window "${window}" must look like 24h or 7d.`);
  const amount = Number(match[1]);
  if (amount <= 0) throw invalid(`KPI window "${window}" must be positive.`);
  return amount * (match[2] === "h" ? 3_600_000 : 86_400_000);
}

/** The input every measurement of a KPI gets, scheduled or tried: the measure's own input, with the bot, KPI, window and time set by the host. */
export const kpiMeasureInput = (measure: { input?: Record<string, unknown> }, bot: string, kpi: string, window: string, asOf: string): Record<string, unknown> => ({ ...(measure.input ?? {}), bot, kpi, window, asOf });

/** Validates a measure capability's output as a KpiMeasurement; throws on anything else. No model computes a KPI. */
export function parseKpiMeasurement(value: unknown): KpiMeasurement {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw invalid("A KPI measurement must be an object.");
  const input = value as Record<string, unknown>;
  const { value: measured, sampleSize, asOf, detail, error } = input;
  if (measured !== null && (typeof measured !== "number" || !Number.isFinite(measured))) throw invalid("KPI value must be a finite number or null.");
  if (typeof sampleSize !== "number" || !Number.isInteger(sampleSize) || sampleSize < 0) throw invalid("KPI sampleSize must be an integer of at least 0.");
  if (typeof asOf !== "string" || !Number.isFinite(Date.parse(asOf))) throw invalid("KPI asOf must be an ISO date.");
  if (detail !== undefined) {
    if (!detail || typeof detail !== "object" || Array.isArray(detail)) throw invalid("KPI detail must be an object.");
    if (Buffer.byteLength(JSON.stringify(detail), "utf8") > MAX_DETAIL_BYTES) throw invalid(`KPI detail is larger than ${MAX_DETAIL_BYTES} bytes.`);
  }
  if (error !== undefined && typeof error !== "string") throw invalid("KPI error must be a string.");
  return {
    value: measured as number | null,
    sampleSize,
    asOf,
    ...(detail !== undefined ? { detail: detail as Record<string, unknown> } : {}),
    ...(error !== undefined ? { error } : {}),
  };
}
