// `@marshal/sdk/bots` (v3 Z1): the parts of bots a host that runs its own sessions can use without the SDK's bot host:
// the types, manifest parsing, ledger, run state, budget, KPIs, report card, desk route and the prompt layer. Nothing
// here starts a host, a scheduler or a model, and nothing reaches `@marshal/runtime` (a host such as zyg-agents serves
// Brain memory through its own bridge, so the SDK's memory slice store is not part of it). The pack and a test fail if
// this entry reaches `createMarshalHost`.
export * from "./types.js";
export { readExtensionBots } from "./core/bot-entries.js";
export { FileLedgerStore, ledgerMonth } from "./core/ledger.js";
export { FileRunStateStore } from "./core/run-state.js";
export { budgetThresholds, evaluateBudget, monthToDate } from "./core/budget.js";
export { kpiWindowMs, parseKpiMeasurement } from "./core/kpi.js";
export { buildReportCard } from "./core/report-card.js";
export { BotRoute } from "./core/bot-route.js";
export { botPromptLayer, BOT_LAYER_MAX_CHARS, type BotPromptFacts } from "./host/prompt-layer.js";
