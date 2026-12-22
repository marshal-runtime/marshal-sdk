// The bot host (Lane B): bot-host, capabilities, broker, can-use-tool, reconcile, cli.
export { createBotHost, DEFAULT_BOT_HOST_PLUGINS, type BotHost, type BotHostOptions, type HostedBot } from "./bot-host.js";
export { HOST_UNIT_SOURCES, mergePluginMaps, pluginToolRules, type BotHostContext, type BotHostPlugin, type BotOperation, type BotToolRule, type PluginUnit } from "./plugins.js";
export { BotsConfigSchema, parseBotsConfig, readBotsConfig, type BotsConfig } from "./config.js";
export { createBotsProvider, stateKeyProblem, type BotsApi } from "./capabilities.js";
export { claudeLaunchOptions, ClaudeTokenError, readClaudeToken, TOKEN_MARGIN_MINUTES } from "./claude-launch.js";
export { API_KEY_VARIABLES, BASE_BOT_TOOLS, botBroker, botCanUseTool, botPreToolUseHook, decideBotCall, prepareBotEnvironment, underRoots, type BotSessionInfo } from "./guards.js";
export { acquireHostLock } from "./host-lock.js";
export { botPromptLayer, BOT_LAYER_MAX_CHARS } from "./prompt-layer.js";
export { BOT_JOBS, botLabels, declaredUnits, reconcileBots, setBotEnabled, type LoadedBot, type ReconcileResult } from "./reconcile.js";
export { botsCommand } from "./cli.js";
export { FileBotStore, type FileBotStoreOptions } from "./file-bot-store.js";
export { importSeed, readCharterSeed, type CharterSeed, type SeedResult } from "./charter-seed.js";
export { importV3Bot, type ImportResult } from "./import-v3.js";
export { exportBot, type ExportResult } from "./bot-export.js";
