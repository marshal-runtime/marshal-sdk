// The bot core a host engine can load without the SDK host: everything in `./index.ts` but the memory slice store
// (it reaches `@marshal/runtime`), plus the role tables and the pure Slack rules. `@marshal/sdk/bots` (`../portable.ts`)
// exports this list.
export { readExtensionBots } from "./bot-entries.js";
export { FileLedgerStore, ledgerMonth } from "./ledger.js";
export { FileRunStateStore } from "./run-state.js";
export { budgetThresholds, evaluateBudget, monthToDate } from "./budget.js";
export { kpiWindowMs, parseKpiMeasurement } from "./kpi.js";
export { buildReportCard } from "./report-card.js";
export { BotRoute } from "./bot-route.js";
export { BASE_BOT_TOOLS, BOT_TOOLS, CHAT_TOOLS, decideBotCall, isMemoryNode, OWN_CAPABILITIES, ROLE_TOOLS, type BotCallDecision, type BotOfSession, type BotSessionInfo } from "./roles.js";
// The Slack rules without the host's connection or store: the C12 task envelope, the mention and token checks on what
// a bot posts, and the `/<handle>` command grammar.
export { buildSlackPayload, MAX_MESSAGE_CHARS, MAX_PAYLOAD_JSON_CHARS, MAX_THREAD_CHARS, MAX_THREAD_MESSAGES, type EnvelopeInput, type SlackEventPayload } from "../host/slack/envelope.js";
export { escapeForSlack, MAX_POST_CHARS } from "../host/slack/sender.js";
export { tokenProblem } from "../host/slack/scan.js";
export { helpText, parseCommand, runCommand, type CommandResult, type ParsedCommand, type SlackCommandPorts } from "../host/slack/commands.js";
