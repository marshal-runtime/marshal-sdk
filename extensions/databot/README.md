# @zyg/databot

Databot owns the zygstinct data pipelines (the Airflow DAGs in `data/airflow/dags`, the dbt project in `data/dbt`, the brand datasets in BigQuery). This package is the bot's definition (`contributes.bots`, three agents, two routines, six KPIs) and its read-only capabilities. What it watches is configuration (`src/watch.ts`; zygstinct's defaults).

- `databot.signals.snapshot`: over the watched, unpaused DAGs, failed runs, failed and retrying tasks (a brand's dbt build names its brand and carries the log tail with dbt's failure summary), import errors, builds that passed untested, and brands whose live raw dataset or shared marts have not changed within their cadence; a fingerprint of the red ids.
- `databot.airflow.dagRuns`, `taskInstances`, `xcom`, `taskLog`: Airflow REST v1 reads (GET only; mapped instances and logs by `map_index`). Logs are capped at 64 KB.
- `databot.bq.tables`: one dataset's tables with last-modified time and row count, from BigQuery's table metadata (no query, no rows); the dataset must be a brand's raw dataset, a shared mart or a configured dataset.
- `databot.bq.query`: BigQuery behind a dry-run gate: metadata only. SELECT only, `region-us.INFORMATION_SCHEMA.TABLE_STORAGE` and any dataset a deployment names in `datasets` (none by default: the service account has no `dataViewer`), at most 2 GB, at most 200 rows.
- `databot.incidents.open | close | sweep | list`: the incident book in bot state; `open` starts the investigator through `bot.databot.incident`, and `sweep` (the watcher's first call) frees the slots of expired investigations and starts the KPI clock. `open`, `close` and `sweep` are `medium` risk because they write state or start investigations; every other capability, `list` included, only reads and is `low`, and a Slack `chat` session gets only the `low` ones.
- `databot.kpi.*`: the six KPI measures (`dagSuccessRate`, `dbtTestedShare`, `brandFreshnessOkShare`, `brandPipelineCoverage`, `diagnosisCoverage`, `timeToDetectP50`). Diagnosis coverage is accountable: its denominator is the failed runs of the watched DAGs, its numerator is a finding that cites such a run.

**Slack.** `identity.slack` names the bot's own Slack app (`A0CNE9ZPBNW`) and its `chat` agent: Sonnet, read tools only, which answers one DM, mention or `/databot ask` and replies through `marshal.bots.slack.reply`. The bot host's Slack front starts it; the tokens live in the host's `bots.json`, never here.

Everything read from outside comes back inside `{untrusted: {source, preamble, text}}`. The Coder bot host gives the package its configuration: `bot`, `stateDir`, `outDir`, `workspaceRoot`, `cloudsdkConfig`, any part of the watch configuration and, for tests only, `fixtures.snapshot`. The zyg-agents build is `dist/engine.cjs` (docs/bots.md, "Databot's engine build").

Build: `node extensions/databot/build.mjs` writes `out/package` (this bot, with `dist/engine.cjs`) and `out/probe` (the test-only `@zyg/databot-probe` fixture bot).
