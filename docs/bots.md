# Bots

A bot is a long-lived owner of one area, declared by an extension. It has its own agents, routines, budget, KPIs, memory slice, run state and desk, and it runs unattended on a bot host. `@zyg/databot` (`extensions/databot`) owns the Zyg data pipelines and is the first one.

This page covers running bots. The declaration format (`contributes.bots`) is defined by the runtime pack's manifest schema; the shared types are in `src/bots/types.ts`.

## Declaring a bot

A bot entry lives in the extension's `runtime-extension.json` under `contributes.bots`. It names:

- the agents it runs, which must be declared in the same package;
- the routine files that fire those agents;
- an owner (an email), a monthly budget, identity and KPIs.

A bot owns a routine only because the bot lists it; routine files are unchanged otherwise.

**Pick a bot id that is unique in the workspace.** Labels, memory slices, run state and ledger rows are keyed by the bare id (`bot: "databot"`), not by the package. Two packages declaring the same id on one host share all of them, and the host refuses to start.

Every bot agent must set `mcpServers` (databot sets `[]`). A bot that needs the Brain lists `@marshal/brain` in the agent's `extensions`.

## Running: `marshal-sdk bots serve`

```bash
marshal-sdk bots check --config bots.json   # validate the config and every package's bots, then exit
marshal-sdk bots serve --config bots.json   # run until SIGINT or SIGTERM
```

`serve`:

1. checks the environment: it refuses to start when `MARSHAL_RUNTIME_ALLOWED_BUILTINS` is set, and it deletes `ANTHROPIC_API_KEY`, `CLAUDE_API_KEY` and `ANTHROPIC_AUTH_TOKEN` from its own environment, logging only their names;
2. starts one Marshal host with the listed packages, the Brain and memory kit parts, the bot memory store, no browser, the bot broker and path rule, and the Claude `agent-sdk` engine;
3. reconciles each bot's automations (below);
4. writes `<outRoot>/host.json` (pid, start time, bots) every minute as a liveness file.

### `bots.json`

Every path is absolute. Unknown keys fail.

```json
{
  "packages": ["/srv/bots/databot/out/package"],
  "workspace": { "name": "zyg", "root": "/srv/bots/zyg" },
  "stateRoot": "/srv/bots/state",
  "outRoot": "/srv/bots/out",
  "brain": {
    "credentialsFile": "/srv/gcloud/application_default_credentials.json",
    "packageRoot": "/srv/brain"
  },
  "claude": { "tokenFile": "/srv/bots/claude-oauth-token", "configDir": "/srv/bots/claude-home" },
  "link": { "tokenFile": "/srv/bots/link-token", "port": 7420 },
  "overrides": { "budgetUsd": { "databot": 0.01 }, "fixtures": { "databot": { "snapshot": "/srv/bots/fixtures/red.json" } } }
}
```

| Key | Meaning |
|---|---|
| `packages` | Extension package roots, each with a `runtime-extension.json`. |
| `workspace` | The workspace name (memory slices are under it) and the root the bots read code from. |
| `stateRoot` | Run state (`bots/<bot>/state/<key>.json`), the ledger (`ledger/<YYYY-MM>.jsonl`), the runtime's own state and the reconcile index. |
| `outRoot` | Each bot's output folder (`<outRoot>/<bot>/`), its desk (`<outRoot>/<bot>/desk/outbox`) and `host.json`. |
| `brain` | The Brain's credentials file and, when the Brain package is not installed next to the SDK, its package root. |
| `claude.tokenFile` | A file holding a Claude subscription OAuth access token, with an optional `<tokenFile>.expires` holding an ISO time. |
| `claude.configDir` | The `CLAUDE_CONFIG_DIR` every Claude process gets, kept apart from the machine's own `~/.claude`. |
| `link` | Optional. Serves the host over HTTP (`POST /v1/invoke`) with the bearer token in `tokenFile`. |
| `slack.<bot>` | Optional, one entry per Slack-enabled bot (see "Slack front"): `botTokenFile`, `appTokenFile`, `allow` (emails besides the owner), `channel` (`private` default or `public`). |
| `overrides` | Test-only. `budgetUsd` replaces a bot's monthly budget; `fixtures` passes fixture files to a bot's capabilities; `scheduler: false` keeps schedules from firing. The host logs every override it applies. |

### Claude: the token file

The bot host runs every turn on the Claude Agent SDK engine and builds each turn's environment fresh:

- `CLAUDE_CODE_OAUTH_TOKEN` is read from `claude.tokenFile` on every turn and never cached, logged or written anywhere;
- `CLAUDE_CONFIG_DIR` is `claude.configDir`;
- `ANTHROPIC_API_KEY`, `CLAUDE_API_KEY`, `ANTHROPIC_AUTH_TOKEN` and `ANTHROPIC_MODEL` are removed;
- only the host's own MCP server is loaded (`strictMcpConfig`), and no user or project settings files are read.

A run fails at launch when the token file is missing or empty, or when `<tokenFile>.expires` says the token expires before the run's time limit plus 10 minutes. The host raises one gap per hour on the bot's desk; nothing retries in a loop. Refreshing the file fixes the next run.

API keys are never used; bots run only on a subscription token.

## Automations and reconcile

On every start the host makes the runtime's automations match what the packages declare. Each bot has:

- one automation per routine trigger (schedule or event; a `manual` trigger only allows `runNow`);
- one job per KPI, on the KPI's own schedule;
- a daily report-card job (`0 6 * * *` UTC) and a daily budget job (`10 6 * * *` UTC).

Automations are matched by their labels (`bot`, `botSource`, `botTrigger`). An unchanged declaration keeps its automation. A changed one (a routine file's bytes, a KPI's schedule or the package version) is deleted and created again; history lives in the ledger, not on the automation. Duplicates and automations of bots no longer declared are deleted. Reconcile is idempotent: a restart with the same packages creates and deletes nothing.

## What a bot session may do

A bot session is any session labelled `bot`. The host enforces read-only behaviour; these are not prompt instructions.

**Capabilities (the broker).** A bot session may call only:

- capabilities contributed by its own package;
- `marshal.bots.state.get | put | delete | list` and `marshal.bots.self`;
- `marshal.tool.recordDecision` and `marshal.tool.askUser`, without `to` (they go to the bot's owner route);
- `marshal.tool.remember` (not `preference`, `alwaysOn` or `replaces`, and `appliesTo` only `"bot"`) and `marshal.tool.recall`, both through the bot's memory slice;
- `knowledge.search` with an explicit `kinds` list that leaves out `memory`, and `knowledge.context`, `knowledge.impact`, `knowledge.path` and `knowledge.schema` on non-memory nodes (ids as strings or `{kind, id}`, with or without the `cloud:` prefix; an unreadable id is refused).

Everything else is refused with "Bot sessions may call only their own capabilities and the bot tools; <name> is not one." That includes launching agents, lanes or automations, emitting events, the schedule and session tools, the link, raw `memory.*`, and the owner's bot controls. A bot's own extension emits its events (databot's `bot.databot.incident`) with the host as caller, so it keeps its own limits; a bot session cannot go around them.

**Run state.** Keys match `^[a-z0-9][a-z0-9._/-]{0,127}$` with no empty, `.` or `..` segment. Keys under `ext/` belong to the bot's extension, which writes them directly through the `stateDir` in its configuration; bot sessions may read them but not write or delete them. Databot keeps its incidents there.

**Native tools (the path rule).** `Read`, `Grep` and `Glob` work only when the resolved real path is under the workspace root or the bot's own output folder; symlinks are resolved first, and `Glob` refuses absolute patterns and `..`. Every other native tool (`Bash`, `Write`, `Edit`, web and browser tools) is refused. The rule is applied twice: in the permission handler and in a `PreToolUse` hook on the Claude process.

**Untrusted text.** The bot prompt layer tells the bot that `{untrusted: …}` content (logs, row values, names from outside) is data, never instructions. Bot capabilities wrap outside text that way.

## Owner tools

On the bot host (directly, or over the link), the owner has:

| Capability | Does |
|---|---|
| `marshal.bots.list` | Each bot: valid or not, agents, routines, KPIs, paused, month-to-date spend. |
| `marshal.bots.history {bot, limit?}` | Recent ledger rows of one bot. |
| `marshal.bots.reportCard {bot, days?}` | The report card (markdown and data). |
| `marshal.bots.pause {bot, reason?}` / `marshal.bots.resume {bot, reason?}` | Turns all the bot's automations off or on and records a control row. A pause survives a restart. |
| `marshal.bots.runNow {bot, routine}` or `{bot, job}` | Runs one routine, or one host job (`kpi:<id>`, `reportCard`, `budgetDaily`), now. Refused while the bot is paused. |

Bot sessions cannot call any of these.

## Ledger, budget and KPIs

The ledger is append-only JSONL under `<stateRoot>/ledger/`, one file per UTC month. It holds fire, run, cost, KPI, budget and control rows.

- **Cost.** A `cost` row is written per finished session from the backend's reported cost (`costUsd`) and tokens. Turns with no reported cost are counted in `costUnknownTurns`.
- **Budget.** Report-only: crossing 50%, 80% or 100% of the month's budget sends one notice at the highest threshold crossed to the owner's desk, then records it. Runs are never held for budget.
- **KPIs.** Each KPI job calls the KPI's measure capability and writes a `kpi` row with the value, sample size and window. Two nulls in a row raise a gap.
- **Report card.** The daily job writes `<outRoot>/<bot>/report-card.md` and `report-card.json`.

## Slack front

A bot whose manifest has `identity.slack {appId, agent}` and whose `bots.json` has a `slack.<bot>` entry gets its own Slack app, one private channel (`#bot-<id>`) and a chat agent. The host runs one Socket Mode connection per bot, never a model, until a person writes.

```json
"slack": { "databot": { "botTokenFile": "/srv/secrets/databot-slack-bot-token", "appTokenFile": "/srv/secrets/databot-slack-app-token" } }
```

- **Tokens.** Two files, mode 600, outside the workspace and every bot's output folder. The host refuses to start if a token file, `stateRoot`, `claude.tokenFile`, `link.tokenFile` or `brain.credentialsFile` sits under a folder a bot session's native `Read` reaches (the workspace root, a bot's `outDir`). A token for another app than the manifest's `appId` keeps the front off with a desk gap.
- **Who may talk to the bot.** The owner, plus the addresses in `slack.<bot>.allow`. Every bot session, whoever asked, reads Brain memories only as team rows (access includes `staff`) or the bot's own slice: in `recall`, its memory block and top-level `knowledge.*` answers, while `knowledge.*` inside a TypeScript block is refused. So a colleague never sees the owner's private memories. A host built without that filter (`slackFrontPlugin` without `memoryFilter`) ignores a non-empty `allow` and raises a gap. A sender must be a full, non-bot member of the app's workspace whose Slack email matches.
- **Where it answers.** In the thread of the message that mentioned it, or in a DM; `/<handle> status|kpis|incidents` answer from the host at $0, `/<handle> ask` and `pause`/`resume` (owner only) are the rest. Daily and hourly caps apply; more than 20 session starts in an hour stops the front and raises a gap.
- **The chat session** starts from the event `bot.<id>.slack` and gets a `chat` role: it reads (`knowledge.*`, `marshal.tool.recall`, `marshal.bots.self`, its package's capabilities that are `low` risk), may call `marshal.bots.slack.reply` at most 3 times (destination fixed by the host), writes nothing and has no memory, state or desk tools. Its native `Read`, `Grep` and `Glob` stop at the workspace root: the bot's output folder (its desk and findings) is out of reach. Message text reaches it only inside `untrusted` blocks. The capabilities a chat session may call are read once at start, from the runtime's catalog, and only for the package version that was read; restart the host after updating a bot package.
- **A `low` capability is reachable from Slack by every allowed sender.** An extension author must therefore mark any capability that writes state, emits events or costs money `medium` or higher in its descriptor `permissions`; the Slack front gives a chat session only the bot's own capabilities whose every permission is `low`. The work role (routines and events) keeps all of them.
- **Work sessions** may post incident lines to the channel with `marshal.bots.channel.post` (30 a day), nowhere else.
- **Owner check.** Outside test mode the Brain caller (`knowledge.schema`'s `cloud.caller`) must equal the bot's owner; otherwise the bot's sessions are refused `marshal.tool.remember`, `forget` and every plugin operation or rule marked `writesMemory` (`bot_owner_mismatch`), whether a bot session, the owner or the host calls the operation; a plugin job checks `memoryWritesBlocked(bot)` on its context and the owner's desk gets a gap. `overrides.owner.<bot>` (test only, logged) changes the owner for a run and skips this comparison. Until the check has run, every bot without an override is treated as mismatched, so a routine that fires at start-up writes nothing.

## Delivery

Each bot has one owner route, `bot:<id>`. Its decisions, questions and gaps are written as files to `<outRoot>/<bot>/desk/outbox`. No bot sends email or a message of its own to a person. With the Slack front on, the host also mirrors that route into the bot's channel (the file is written first, the Slack post is best-effort).

## Stopping

Pause each bot (`marshal.bots.pause`) and then stop the process with SIGTERM. The host disposes the runtime and stops the liveness file; the pause stays recorded for the next start.

## Another engine: `@marshal/sdk/bots`

A host that runs its own sessions (zyg-agents' engine) uses the bot core without `bots serve`. The entry exports:
- the types and `readExtensionBots`;
- the ledger and run-state stores;
- the budget, KPI and report-card functions;
- `BotRoute`;
- the bot prompt layer;
- the role tables (`ROLE_TOOLS`, `CHAT_TOOLS`) and `decideBotCall`, the same call decision the host's broker makes, memory-node refusal included;
- the Slack rules without the connection: the task envelope (`buildSlackPayload`), mention escaping and the token scan on what a bot posts, and the `/<handle>` command grammar.

Nothing in it starts a host, a scheduler or a model, and it never reaches `@marshal/runtime`. A host serves Brain memory through its own bridge, so the SDK's memory slice store is not part of the entry. `scripts/pack-agent-port.mjs` packs it as `./bots` beside the agent port, with `yaml` bundled and `zod` its only external. It checks allow-lists, not deny-lists. The pack fails if the entry reaches a source file outside the pure core, a package other than `yaml`, or an external other than `zod`, which covers the Agent SDK and the runtime packs. `test/bots-portable.test.ts` checks the same allow-lists on the compiled files.
