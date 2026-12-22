// The bot core a host engine can load without the SDK host: everything in `./index.ts` but the memory slice store
// (it reaches `@marshal/runtime`; its runtime-free rules are in `./slice-rules.ts`), plus the role tables, the pure Slack
// rules, the playbook and the pure half of the kit's nightly compile. `@marshal/sdk/bots` (`../portable.ts`) exports this list.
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
// The memory slice's rules without the Brain route: scopes, tiers, the fence (who may see and change which row), the link
// shapes a write stores, the refusals and the opening block's text.
export {
  BOT_FENCE_REFUSAL,
  BOT_LINK_REFUSAL,
  BOT_OPENING_TIMEOUT_MS,
  BOT_ROLE_REFUSAL,
  BOT_SLICE_REFUSAL,
  BOT_WRITE_REFUSAL,
  BOT_WRITE_REFUSED,
  botPageScope,
  botSliceScope,
  botTierScope,
  DEFAULT_WRITE_TIER,
  inBotSlice,
  isBotScope,
  normalizeNodeId,
  ownerOnlyAccess,
  PATTERN_CHANGED,
  PROMOTION_UNLINKED,
  promotionToken,
  renderPlaybook,
  rowVisibility,
  sliceScopes,
  sliceTierOf,
  storedLinks,
  WRITABLE_TIERS,
  workspaceScope,
  type BotAuthorStep,
  type RowVisibility,
  type SliceScopes,
} from "./slice-rules.js";
export { isServerSetLink } from "./server-links.js";
export { scopeString, type BrainMemoryLink, type MemoryScope } from "../../memory-shapes.js";
export * from "./playbook/index.js";
// The kit's compile step: the plan the consolidator answers with and its checks, the rows it is shown, and when a night is skipped.
export { checkPlan, consumption, MAX_FACT_CHARS, MAX_LINKS, MAX_OPS, pageOf, PlanSchema, runIdsIn, schemaProblems, unionLinks, type ListedRow, type Op, type Plan, type PlanContext } from "../kit/plan.js";
export { classify, hashOfRows, skipReason, type SliceRow } from "../kit/compile.js";
// Who may start a bot session in Slack: the verified-email allow-list.
export { refusalText, SenderAccess, type AccessOptions, type SenderVerdict } from "../host/slack/access.js";
// The prompt composer over assembleHostPrompt's sections, the autonomy sections and the lean base per role (v4 V1).
export * from "./prompt-compose.js";
export * from "./autonomy-sections.js";
// The v4 charter schema, the soul overlay and the store contract (DESIGN-v4 §2, §5); the file store is host code.
export * from "./charter.js";
export * from "./bot-store.js";
