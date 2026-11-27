// Extract of zygstinct apps/agent-server/src/config.ts at 854edecba: only ServerConfig.
import * as path from "node:path";
import { type ConnectOffers } from "./connect-ladder.js";
import { type CodeLayerPin } from "./sandbox/daytona/code-layer.js";
import { type VertexConfig } from "./vertex.js";

/** A sandbox VM the server can reach, keyed by host id (agent_hosts.id). */
export interface SandboxHostEntry {
  instance: string;
  zone: string;
}

/** Everything the agent server needs at runtime. Env vars win over the config file. */
export interface ServerConfig {
  serverName: string;
  project: string;
  root: string;
  stateDir: string;
  gatewayUrl: string;
  /** BRAND_REPO_KEY_SECRET_PREFIX: the Secret Manager prefix of brands' GitHub deploy keys (default production's `zs-brand-repo-key-`; staging names its own, as its provisioner does). */
  brandRepoKeySecretPrefix: string;
  /** META_ACTIONS_ENABLED=true: owners may approve Meta changes Marley proposes in their DM. */
  metaActionsEnabled: boolean;
  /** WORKSPACE_ACTIONS_ENABLED=true: owners may approve Google Workspace writes (mail, Docs, calendar) that Marley proposes in their DM. */
  workspaceActionsEnabled: boolean;
  /** WORKSPACE_ACTIONS_BRANDS: the only brands whose owners may use Google Workspace actions, whatever the switch says. Canonical lower-case UUIDs, comma separated; empty or malformed means none. */
  workspaceActionsBrands: ReadonlySet<string>;
  /** BRAIN_WORKER_BRANDS: the brands whose graph the always-on brain worker writes to Spanner while their sandbox is stopped (docs/design/brain-worker.md). Canonical lower-case UUIDs, comma separated; empty or malformed means none (default off). */
  brainWorkerBrands: ReadonlySet<string>;
  /** COMPETITOR_WATCH_BRANDS: the brands the competitor watch exists for (MLY-870; today the collect run of @marley/competitor-watch, agent-extensions/competitor-watch.ts). Canonical lower-case UUIDs, comma separated; empty or malformed means none (default off). */
  competitorWatchBrands: ReadonlySet<string>;
  /** COMPETITOR_SCOUT_BRANDS (feature flag `competitor-watch`, MLY-907): the brands of COMPETITOR_WATCH_BRANDS whose free-time scouting step is folded into the watch. Empty: every brand keeps today's scout. */
  competitorScoutBrands: ReadonlySet<string>;
  /** BRIGHTDATA_UNLOCKER_ZONE: the Bright Data Web Unlocker zone the collect job sends a refused read through (MLY-870). Unset: that door is recorded as `brightdata_no_zone` and Bright Data's hosted scrape stands in. */
  brightDataUnlockerZone: string | null;
  /** BRIGHTDATA_SERP_ZONE: the Bright Data search zone the competitor watch's search run asks Google results through (MLY-880). Unset: a search run sends nothing and ends `no_zone`. */
  brightDataSerpZone: string | null;
  /** BRIGHTDATA_BROWSER_ZONE: the Bright Data Browser API zone the collect job pictures rivals' pages and the cart drawer through (MLY-877). Unset: the look is `not_configured` and the cart step reads the cart without its picture. */
  brightDataBrowserZone: string | null;
  /** COMPETITOR_UCP_PROFILE_URL: the public agent profile (a UCP document over HTTPS) the cart step names to a store's own agent interface (MLY-877). Unset: a store with an agent interface answers `ucp_no_profile` and its cart is not read (the cart endpoint is only for a store with no agent interface). */
  competitorUcpProfileUrl: string | null;
  /** The competitor page read (MLY-876): COMPETITOR_ANALYSIS_MODEL, the LiteLLM model it reads with (default gemini-3.5-flash), and COMPETITOR_ANALYSIS_MONTHLY_USD, the month's spend after which no new pass starts (checked before each pass; default 25). */
  competitorAnalysis: { model: string; monthlyCapUsd: number };
  /** COMPETITOR_WATCH_TICK_SECONDS in ms: how often the competitor watch's schedule looks for due rivals (MLY-873; default 300 seconds). 0 turns the schedule off; operator runs still start. */
  competitorWatchTickMs: number;
  /** BRAIN_RUNTIME_ROOT: where the image installed the corpus engine packages for the brain worker (default /opt/zygstinct/brain-runtime). */
  brainRuntimeRoot: string;
  /** Every brand: everything a session says goes to the one outbox (docs/design/organism-outbox.md), and the outbox agent decides what reaches the person. No setting turns it off. */
  organismOutboxBrands: ReadonlySet<string>;
  /**
   * ORGANISM_FIRST_CONTACT_BRANDS: the brands whose signup owner's first reply is first contact (first-contact.ts): one finding of the first-look record with
   * its figure and one question, no voice, the onboarding lines folded into the one message. Local and test brands only; production stays Omer's decision
   * (PI09/D53). Canonical lower-case UUIDs, comma separated; empty or malformed means none (default off).
   */
  organismFirstContactBrands: ReadonlySet<string>;
  /**
   * AUTO_INTAKE_BRANDS: the brands whose intake Marley fills and researches from their own website at onboarding, with no owner input (auto-intake.ts,
   * the @marley/auto-intake routine). Canonical lower-case UUIDs, comma separated, or `*` for every brand, production included (Omer R7, 2026-11-25:
   * every brand gets its intake; it reads only the brand's public site and tells the owner once through the intake reveal); empty or malformed means none.
   */
  autoIntakeBrands: ReadonlySet<string>;
  /** AUTO_INTAKE_SKIP_BRANDS: brands never run even under `*` (Omer R7: Amit Pasha, a brand we are stepping out of). Canonical UUIDs, comma separated. */
  autoIntakeSkipBrands: ReadonlySet<string>;
  /**
   * AUTO_INTAKE_VENDORS: the auto intake's paid sources (auto-intake-vendors.ts): `trustpilot` (DataForSEO, about $0.015 a brand) and `deep_research`
   * (Gemini Deep Research through LiteLLM, about $2-4 a brand), comma separated; empty means none (default off). Only for AUTO_INTAKE_BRANDS brands.
   */
  autoIntakeVendors: { trustpilot: boolean; deepResearch: boolean };
  /** ORGANISM_DATA_CARDS_BRANDS: the brands whose chat and worker prompts carry the product-cost card and the data-event text, and whose pixel-walk workers carry the walk card (src/cards). Canonical lower-case UUIDs, comma separated; empty or malformed means none (default off). */
  organismDataCardsBrands: ReadonlySet<string>;
  /** CONNECTOR_REQUESTS_ENABLED=true: any active member's DM may file a request for a source the site has no tile for (connector-requests.ts). */
  connectorRequestsEnabled: boolean;
  /** TEAM_INVITES_ENABLED=true: a member DM may set up a teammate's invite to forward (team-invites.ts). */
  teamInvitesEnabled: boolean;
  /**
   * PIXEL_AUDIT_DAILY: on unless exactly `false`. The pixel check has no schedule (R148, MLY-750): it runs when the brand's signup owner asks in chat
   * (`zs.pixels.check_now`) and at onboarding, as a background re-audit under the owner's consent; a complete run is offered to the owner through the proactive
   * schedule `pixel-check` as the report page, with a "Since" section and a video when something is new or fixed (pixel-watch.ts, MLY-361). An incomplete or
   * failed run sends nothing. `false` is the operator's kill switch.
   */
  pixelAuditDaily: boolean;
  /** BROWSER_RELAY_PORT: the port of the browser relay's WebSocket (browser-relay.ts), on every interface; 0 or unset: no relay. */
  browserRelayPort: number;
  /** Where Marley links a person to connect a source (WEB_URL), and which sources the web app offers (CONNECT_OFFERS). */
  connectOffers: ConnectOffers;
  /**
   * ONBOARDING_JOURNEY=true (exactly): every turn's host context carries "Where this brand is" and the connecting guide reads
   * it; the brand graph gets one connector per supported source and the onboarding milestones (journey.ts). Off by default.
   */
  onboardingJourney: boolean;
  /** TEAM_ROUTINE_ACCESS_ENABLED (default on; exactly `false` turns it off): any active member in their own direct chat gets the morning-brief voice and mapper grant and the brand's latest routine results (routines/team-results.ts). */
  teamRoutineAccess: boolean;
  /**
   * ROUTINE_MODEL, for model experiments without a package edit: the chat package's routine role (over its profile and AGENT_MODEL), and every Opus
   * profile the routine engine runs (free time, forks, lanes and server breakers, the daily brief, onboarding, the intake reveal; routine-engine.ts
   * routineModelFor). Sonnet and Haiku profiles keep theirs. Unset: the first VERTEX_MODELS model (gemini-4-neon) when Vertex is configured, otherwise
   * none (the profiles' models); `profile` keeps the profiles' models even with Vertex (Omer R2, 2026-11-22: Neon in place of Opus). Malformed gives none.
   */
  routineModel: string | null;
  /**
   * FREE_TIME_MODEL: explicit model override for free-time frontier runs (`free-time` daily hunt and its forks, lanes and server breakers), independent
   * of ROUTINE_MODEL so free time can switch cleanly between `gemini-4-neon` and `claude-opus-5-5` (Omer R12, 2026-11-25). Unset inherits `routineModel`
   * (default `gemini-4-neon` whenever Vertex is configured); `profile` keeps the package profile's own `claude-opus-5-5`; malformed gives none.
   */
  freeTimeModel: string | null;
  /**
   * FREE_TIME_HUNT_EVERY_DAYS: how many days of the brand's calendar lie between two free-time hunts of a brand (free-time.ts `huntNotDue`, gate
   * G-T-free-time-hunt-cadence): a whole number from 1 (every day) to 30. Unset: 3 (Omer R25, 2026-11-25: a daily hunt cost $8-14 a brand a day). The
   * follow-through pass and the dream keep their own daily schedules.
   */
  freeTimeHuntEveryDays: number;
  /**
   * VERTEX_PROJECT and the other VERTEX_* settings (vertex.ts): Vertex AI with a monthly budget (VERTEX_MONTHLY_SPEND_CAP_USD, required). Null when VERTEX_PROJECT
   * is unset.
   */
  vertex: VertexConfig | null;
  /**
   * OUTBOX_COMPOSER_MODEL: the model of a direct chat's composer session (outbox/session-composer.ts). Unset or malformed gives gemini-4-neon (Omer,
   * 2026-11-22), which runs on Antigravity on the brand VM through this server's /vertex route when `vertex` is set; otherwise the session runs
   * `composerFallbackModel`. A claude-* id runs that model on the brand's sandbox (claude.ts compose).
   */
  composerModel: string;
  /**
   * OUTBOX_COMPOSER_FALLBACK_MODEL: the Claude model of the one-call composer run: beside a direct chat's Gemini session, every retry of a refused answer, and
   * a group's composer. Default claude-opus-5-5 (Omer, 2026-11-26): on the composer bench (62 cases x3, main f362cfdca738) Opus scored 0.809 against
   * Sonnet's 0.781 with 5 red lines against 7, and on dev its call took 7.5 s median and 12.1 s p90 against 4.9 / 6.7 s, both inside the 17 s
   * preference, so the owner's wait when Neon is slow does not change. On Haiku it relayed its turns' notes flat (bench 2026-11-18).
   */
  composerFallbackModel: string;
  /** OUTBOX_COMPOSER_THINKING: the composer session's reply effort (`low` default; Gemini 4 Neon refuses `minimal`), or `default` for the model's own. */
  composerThinking: string | null;
  /**
   * The composer's own session per direct chat (outbox/session-composer.ts, docs/design/composer-agent.md). OUTBOX_COMPOSER_SESSION_HEDGE_SECONDS (default 0, at once):
   * when the Claude run on the sandbox starts beside a session turn (by the budget less its 22 s p90 at the latest). OUTBOX_COMPOSER_SESSION_PREFER_SECONDS
   * (default 17): until then a Claude answer waits for the session's, which wins if it comes; after that, or once the session failed, the first answer is the
   * moment's.
   * OUTBOX_COMPOSER_CONTEXT_TOKENS (default 120000): past it the session is summarized and started again at its next pass after a send (at a reply, only past
   * one and a half times it, carrying the last summary). OUTBOX_COMPOSER_GEMINI_CONTEXT_TOKENS (default 64000): the same bound for a session on Gemini, whose
   * first call slows past about 100k input. OUTBOX_COMPOSER_REFLECT_SECONDS (default 300): the pass after a send's own budget.
   */
  composerSessionHedgeMs: number;
  composerSessionPreferMs: number;
  /**
   * OUTBOX_COMPOSER_PRIME_SECONDS (default 600, 0 = off): a direct chat that had a Gemini reply run keeps its next reply's Antigravity bridge started on the
   * brand VM (ClaudeTurnRunner.primeComposer) for this long unused, so a reply run does not wait for the bridge's ssh, launcher and import.
   */
  composerPrimeMs: number;
  /** OUTBOX_COMPOSER_PRIME_PER_HOST (default 8, at least 1): the most primed bridges kept on one host; the oldest is closed for a new one. */
  composerPrimesPerHost: number;
  composerContextTokens: number;
  composerGeminiContextTokens: number;
  composerReflectMs: number;
  /** OPENAI_BASE_URL: LiteLLM's OpenAI pass-through ending in `/v1` (default `https://litellm.nolos.io/openai/v1`), the only route of the OpenAI Decisions
   *  call behind POST /zs/decide; held here without the `/v1` because marshal-sdk's decide service appends `/v1/decisions`. The key is SECRET_LITELLM_KEY. */
  openaiRoot: string;
  /** Most workers at once for one conversation (default 3), for one brand (default 3) and the capacity kept free of workers for people's chat turns (BACKGROUND_TURN_RESERVE, default 1). */
  backgroundWorkersPerConversation: number;
  backgroundWorkersPerBrand: number;
  backgroundTurnReserve: number;
  /** Bucket the gateway saves inbound media to and the server writes outbound files to. */
  attachmentsBucket: string;
  /** Marley's artifact store (ARTIFACTS_BUCKET): set, a reply's documents go to this bucket and the chat gets a link to the web app's Files page; unset, they go as WhatsApp documents. */
  artifactsBucket: string | null;
  footageBucket: string | null;
  footageJob: string;
  footageRegion: string;
  footageSecret: string;
  /** ARTIFACT_WEB_SECRET: Secret Manager name of the web app's bearer token for the artifact read route (default zs-artifact-web-token). */
  artifactWebSecret: string;
  /** ARTIFACTS_TEAM_VISIBLE (default on, "for now", owner 2026-11-05): every active member of the brand opens every file of the brand, whichever DM it went to. "false" restores DM-private files (SD16). */
  artifactsTeamVisible: boolean;
  /** SUBSCRIPTION: the Pub/Sub subscription the service pulls; "" when unset (startup refuses that unless DISABLE_PUBSUB=true). */
  subscription: string;
  concurrency: number;
  contextBudgetTokens: number;
  idleRolloverMs: number;
  /** Overrides the role file's model when set. */
  model: string | null;
  agentNames: string[];
  shutdownGraceMs: number;
  healthIntervalMs: number;
  poolRefreshMs: number;
  /** brightDataKey: SECRET_BRIGHTDATA_KEY, the Secret Manager name of the Bright Data key the competitor watch's collect job reads rivals' public pages through when the plain read is refused (MLY-870). Read by the server only, never sent to a brand VM, never logged. */
  /** foreplayKey: SECRET_FOREPLAY_KEY, the Secret Manager name of the Foreplay API key the ad ledger reads rivals' Meta ads through (MLY-875). metaAdLibraryToken: SECRET_META_AD_LIBRARY_TOKEN, the name of the Meta Ad Library API token for the cross-check. Both read per pull by the server only; no secret means the pull answers `no_key`. Never sent to a brand VM, never logged. */
  /** trustpilotKey: SECRET_TRUSTPILOT_KEY, the Secret Manager name of the Trustpilot API key the competitor watch's reviews run reads a rival's Trustpilot reviews with (MLY-880). Read per run by the server only; no secret means Trustpilot is recorded as not read (`vendor_no_key`). Never sent to a brand VM, never logged. */
  secrets: { litellmKey: string; pgPassword: string; pgAppPassword: string; pgDataPassword: string; pgRlsKey: string; connectLinkKey: string; browserPairingKey: string; dataForSeoLogin: string; dataForSeoPassword: string; brightDataKey: string; foreplayKey: string; metaAdLibraryToken: string; trustpilotKey: string };
  /** competitorsDatabase: PG_COMPETITORS_DATABASE, the shared competitor store (MLY-870), reached as `appUser` on the same host. */
  pg: { host: string | null; port: number; database: string; user: string; appUser: string; dataDatabase: string; dataUser: string; sourcesDatabase: string; competitorsDatabase: string };
  bigQueryMaxBytes: number;
  /** Brand id to the sandbox host id that serves it, for every brand whose brain broker needs a pushed Spanner token. Empty: no token is minted or pushed. */
  brainTokenBrands: Record<string, string>;
  sandbox: {
    /** The pinned Claude Code binary on the sandbox VM. */
    claudeBin: string;
    brandsRoot: string;
    /** Secret holding the SSH private key. */
    keySecret: string;
    runnerUser: string;
    /** Log in as this user instead of the brand user (interim, until the sandbox image has the brand users). */
    fixedUser: string | null;
    connectTimeoutS: number;
    /** Fallback when agent_hosts has no row for a host id. */
    hosts: Record<string, SandboxHostEntry>;
    /** host id to fixed IP, for local development and tests. */
    ipOverrides: Record<string, string>;
    zone: string;
    cacheMs: number;
    /** Keep a conversation's Claude Code process alive this long after a turn (0 = start one per turn); default 120 s. */
    liveIdleMs: number;
    /** Most live processes at once; the least recently used is closed first. */
    liveMax: number;
    /** Recycle a process after this many turns. */
    liveMaxTurns: number;
  };
  proxy: {
    /** MODEL_UPSTREAM: the LiteLLM proxy every model call goes to (D-LITELLM); default https://litellm.nolos.io. A test points it at a fake. */
    upstream: string;
  };
  backup: { bucket: string };
  /** Test-only switches. Read from the process environment only, never from config.json. */
  testing: { fakeModel: boolean };
  /**
   * Brands the team uses for internal testing: only their model sessions may use subscription pool members; every other
   * brand is served by the API-key member alone.
   */
  internalBrandIds: string[];
  /**
   * Brands whose members the inspector's test chat and Prompt lab may write as (TEST_CHAT_BRAND_IDS: brand ids, or "*" for
   * every brand). Unset, it is INTERNAL_BRAND_IDS. It decides nothing about the subscription pool.
   */
  testChatBrands: "all" | string[];
  /**
   * MLY-700: the platform maintainer the inspector acts as for operator nudges (INSPECTOR_NUDGE_MAINTAINER_EMAIL, the user's Google email, lower-cased).
   * Anyone signed in to the inspector nudges and approves as this user, on any brand in `maintainer_brands` for them. Null: nudges from the inspector are off.
   */
  inspectorNudgeMaintainer: string | null;
  /** D64: the UA routine runs silently; the frozen-brief send path of D58 stays off unless this is "true". */
  /** The daily owner report routine for every brand's signup owner; on unless OWNER_REPORTS_ENABLED is "false". */
  ownerReportsEnabled: boolean;
  /** Who runs routines: `server` (today's scheduler and routine graph) or `extensions` (SDK agent extensions from the per-brand registry). Any other value stops startup. */
  /** A directory whose subfolders are the release's agent extension packages (extensions/agents/*), published as the release versions at start. Unset: none. */
  extensionPackagesDir: string | null;
  /** Loopback HTTP endpoint for sending messages to the agent from the inspector. Off unless enabled. */
  testIngress: { enabled: boolean; host: string; port: number; tokenFile: string };
  /** Per-brand hold and state over the admin API (admin-api.ts; the provisioner's brain job reads it). Off unless ADMIN_API_ENABLED=1, so the old stack opens no listener. */
  adminApi: { enabled: boolean; host: string; port: number; audience: string; callers: string[]; maxHoldMs: number };
  /**
   * The Marley Brain route (brain-knowledge/route.ts): Marley's knowledge.* served from this server over the brand corpora, called by the SDK kit's
   * Brain with this server's own ID token. Off unless BRAIN_ROUTE_ENABLED=1 (the VM has no knowledge.* any more, so every
   * environment sets it: compose and the services values; an off route logs `brain_route.disabled` at start). `callers` is BRAIN_ROUTE_CALLERS, or when
   * empty this server's own service account from the metadata server at start (fillRouteCallers); with neither every call is refused and
   * `brain_route.no_callers` is logged. Sessions get knowledge.* from it. `url` is what the kit calls (default the loopback listener; the kit accepts plain
   * http only on 127.0.0.1/localhost). The kit mints the ID token from the metadata server (GKE workload identity) for `audience`.
   */
  brainRoute: { enabled: boolean; host: string; port: number; url: string; audience: string; callers: string[] };
  /** Daytona sandboxes (every brand). The required settings are checked on first use. */
  daytona: {
    /**
     * `env` label of the sandboxes this server owns. No default: a deployed server must set it, equal to its SUBSCRIPTION's environment
     * (`runtimeEnvironment`), so staging can never adopt a production sandbox (MLY-412). Null only on a local stack.
     */
    env: string | null;
    /** Cloud SQL private IP the brand link's -R 15432 reaches. */
    cloudSqlPrivateIp: string | null;
    /** Public keys the sandbox's sshd trusts (1 to 4): the public half of `zs-sandbox-ssh`. */
    sandboxSshKeys: string[];
    /** TLS server name and CA secret of the brand Postgres; both or neither. */
    pgServerName: string | null;
    pgCaSecret: string | null;
    /** Spanner instance of the Brain policy; unset: sandboxes get no brain policy. */
    brainInstance: string | null;
    /** Snapshot every brand's sandbox runs (no per-brand override). */
    defaultSnapshot: string | null;
    /** The code layer pinned next to the snapshot (DAYTONA_CODE_LAYER, a layer object's gs:// URI); null: none. */
    codeLayer: CodeLayerPin | null;
    defaultIdleStopMinutes: number;
    /** How often running sandboxes made from another snapshot are looked for (DAYTONA_UPGRADE_SWEEP_SECONDS, default 120). */
    upgradeSweepSeconds: number;
    /** How long a sandbox may stay stale before the sweep upgrades it at the next turn boundary even while its brand is busy (DAYTONA_UPGRADE_DEADLINE_SECONDS, default 900). */
    upgradeDeadlineSeconds: number;
  };
  logLevel: "debug" | "info" | "warn" | "error";
  disablePubsub: boolean;
}

type Env = Record<string, string | undefined>;
