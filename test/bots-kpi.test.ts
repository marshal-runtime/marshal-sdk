import assert from "node:assert/strict";
import { test } from "node:test";

import { kpiWindowMs, parseKpiMeasurement } from "../src/bots/core/kpi.js";

const ASOF = "2026-12-01T00:00:00.000Z";

test("a KPI window is hours or days in milliseconds", () => {
  assert.equal(kpiWindowMs("24h"), 24 * 3_600_000);
  assert.equal(kpiWindowMs("7d"), 7 * 86_400_000);
  assert.equal(kpiWindowMs("1h"), 3_600_000);
  for (const bad of ["", "7", "7w", "d7", "12345d", "0d", "-1h", "7 d"]) assert.throws(() => kpiWindowMs(bad), /window/, bad);
});

test("a valid measurement parses, with or without a value, detail and error", () => {
  assert.deepEqual(parseKpiMeasurement({ value: 0.5, sampleSize: 12, asOf: ASOF }), { value: 0.5, sampleSize: 12, asOf: ASOF });
  assert.deepEqual(parseKpiMeasurement({ value: null, sampleSize: 0, asOf: ASOF, error: "airflow down", detail: { runs: 3 } }), {
    value: null,
    sampleSize: 0,
    asOf: ASOF,
    detail: { runs: 3 },
    error: "airflow down",
  });
});

test("anything else is refused as invalid-request", () => {
  const bad: unknown[] = [
    undefined,
    null,
    [],
    "0.5",
    { sampleSize: 1, asOf: ASOF },
    { value: "0.5", sampleSize: 1, asOf: ASOF },
    { value: Number.NaN, sampleSize: 1, asOf: ASOF },
    { value: Number.POSITIVE_INFINITY, sampleSize: 1, asOf: ASOF },
    { value: 1, sampleSize: -1, asOf: ASOF },
    { value: 1, sampleSize: 1.5, asOf: ASOF },
    { value: 1, sampleSize: 1 },
    { value: 1, sampleSize: 1, asOf: "yesterday" },
    { value: 1, sampleSize: 1, asOf: ASOF, detail: [] },
    { value: 1, sampleSize: 1, asOf: ASOF, detail: { text: "x".repeat(5000) } },
    { value: 1, sampleSize: 1, asOf: ASOF, error: 5 },
  ];
  for (const value of bad) {
    assert.throws(
      () => parseKpiMeasurement(value),
      (error) => (error as { code?: string }).code === "invalid-request",
      JSON.stringify(value)?.slice(0, 60),
    );
  }
});
