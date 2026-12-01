# @zyg/databot

Databot owns the Zyg data pipelines. This package is the bot's definition (`contributes.bots`, three agents, two routines, four KPIs) and its read-only capabilities.

- `databot.signals.snapshot`: failed and retrying production DAG runs, import errors, the last 8 `pipeline_e2e` runs, failing dbt tests, and a fingerprint of the red ids.
- `databot.airflow.dagRuns`, `databot.airflow.taskLog`: Airflow REST v1 reads. Logs are capped at 64 KB.
- `databot.bq.query`: BigQuery behind a dry-run gate. SELECT only, `infra_pipeline_tables.*` and the INFORMATION_SCHEMA views TABLES, COLUMNS, PARTITIONS, TABLE_STORAGE, SCHEMATA, at most 2 GB, at most 200 rows.
- `databot.incidents.open | close | sweep | list`: the incident book in bot state; `open` starts the investigator through `bot.databot.incident`, and `sweep` (the watcher's first call) frees the slots of expired investigations and starts the KPI clock. `open`, `close` and `sweep` are `medium` risk because they write state or start investigations; every other capability, `list` included, only reads and is `low`, and a Slack `chat` session gets only the `low` ones.
- `databot.kpi.*`: the four KPI measures. Diagnosis coverage is accountable: its denominator is Airflow's failed production runs, its numerator is a finding that cites such a run.

**Slack.** `identity.slack` names the bot's own Slack app (`A0CNE9ZPBNW`) and its `chat` agent: Sonnet, read tools only, which answers one DM, mention or `/databot ask` and replies through `marshal.bots.slack.reply`. The bot host's Slack front starts it; the tokens live in the host's `bots.json`, never here.

Everything read from outside comes back inside `{untrusted: {source, preamble, text}}`. The bot host gives the package its configuration: `bot`, `stateDir`, `outDir`, `workspaceRoot`, `cloudsdkConfig` and, for tests only, `fixtures.snapshot`.

Build: `node extensions/databot/build.mjs` writes `out/package` (this bot) and `out/probe` (the test-only `@zyg/databot-probe` fixture bot).
