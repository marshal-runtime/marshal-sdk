// `@marshal/sdk/bots` (v3 Z1): the parts of bots a host that runs its own sessions can use without the SDK's bot host:
// the types, manifest parsing, ledger, run state, budget, KPIs, report card, memory slice, desk route and the prompt
// layer. Nothing here starts a host, a scheduler or a model; a test fails if this entry reaches `createMarshalHost`.
export * from "./types.js";
export * from "./core/index.js";
export { botPromptLayer, BOT_LAYER_MAX_CHARS, type BotPromptFacts } from "./host/prompt-layer.js";
