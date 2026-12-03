// `@marshal/sdk/bots` (v3 Z1, Z2 S2): the parts of bots a host that runs its own sessions can use without the SDK's bot host:
// the types, manifest parsing, ledger, run state, budget, KPIs, report card, desk route, the prompt layer, the memory slice's
// rules, the playbook, the kit's compile step and the Slack sender allow-list. Nothing here starts a host, a scheduler or a
// model, and nothing reaches `@marshal/runtime` (a host such as zyg-agents serves Brain memory through its own bridge, so
// the SDK's memory slice store, which is the Brain route, is not part of it). The pack and
// test/bots-portable.test.ts fail if this entry reaches a file or package outside that core.
export * from "./types.js";
export * from "./core/portable-core.js";
export { botPromptLayer, BOT_LAYER_MAX_CHARS, type BotPromptFacts } from "./host/prompt-layer.js";
