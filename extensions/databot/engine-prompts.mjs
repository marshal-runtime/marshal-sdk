// The engine build's wording of databot's prompt and task files. The source files (prompts/, tasks/) stay what the Coder
// host runs; this table is the whole difference: on zyg-agents a session has no `marshal.tool.*` desktop names, the Brain
// is reached through its typed tools, and the bot's memory is `marshal.bots.memory.*`. Each entry must match its source
// exactly once, so a prompt edit that drifts from the table fails the build instead of shipping a name nothing serves.

/** The bridge names the engine's `bot` workflow serves besides databot's own (`databot.*`). */
export const SERVED_BRIDGE_NAMES = [
  "marshal.bots.state.get",
  "marshal.bots.state.put",
  "marshal.bots.channel.post",
  "marshal.bots.slack.reply",
  "marshal.bots.memory.list",
  "marshal.bots.memory.write",
  "marshal.bots.memory.apply",
  "marshal.bots.playbook.get",
  "agents.airflow.read",
  "agents.bigquery.query",
];

/** The Brain's typed tools a session calls directly (not through runtime_exec). */
export const BRAIN_TOOLS = ["schema", "search", "refine", "feedback", "traverse", "impact", "path"];

const CALL_LINE = 'Call every capability through `runtime_exec` (`targetType: "operation"`, `target: "<name>"`, `input: {...}`).';
const callLine = (tools) =>
  `Call every capability below through \`runtime_exec\` (\`targetType: "operation"\`, \`target: "<name>"\`, \`input: {...}\`), except the Brain's ${tools}, which you call directly.`;

export const ENGINE_REWRITES = {
  "prompts/watcher.md": [
    [CALL_LINE, callLine("`search` tool")],
    [
      'record one `marshal.tool.recordDecision {kind: "gap", text: "Investigation <ids> ended without a diagnosis"}`.',
      'put one decision in your final answer\'s `decision` field: kind "gap", text "Investigation <ids> ended without a diagnosis".',
    ],
    ['Save an episode (`marshal.tool.remember {fact, category: "gotcha", home: "workspace", links}`)', 'Save an episode (`marshal.bots.memory.write {fact, category: "gotcha", links}`)'],
    ['Link it first: `knowledge.search {kinds: ["airflow_dag", "dbt_model", "table"], query}`', 'Link it first: the Brain\'s `search` tool with `{kinds: ["airflow_dag", "dbt_model", "table"], query}`'],
  ],
  "prompts/investigator.md": [
    [CALL_LINE, callLine("`search` and `traverse` tools")],
    [
      "and `INFORMATION_SCHEMA` TABLES, COLUMNS, PARTITIONS, TABLE_STORAGE and SCHEMATA. Anything else is refused.",
      "and that dataset's own `INFORMATION_SCHEMA` views. Anything else is refused.",
    ],
    ["`knowledge.search` and `knowledge.context` for lineage,", "the Brain's `search` and `traverse` tools for lineage,"],
    ['Find what it is about with `knowledge.search {kinds: ["airflow_dag", "dbt_model", "table"], query}`', 'Find what it is about with the Brain\'s `search` tool (`{kinds: ["airflow_dag", "dbt_model", "table"], query}`)'],
    ['`marshal.tool.remember {fact, category: "gotcha", home: "workspace", links}`', '`marshal.bots.memory.write {fact, category: "gotcha", links}`'],
    [
      'call `marshal.tool.askUser {question, answers: [{title: "No action"}, {title: "Do it"}]}` with "No action" as the default. Do not ask for things you can find out. Never ask anyone but the owner: do not set `to`.',
      'put the question in your final answer, with the options "No action" and "Do it" and "No action" as the default. Do not ask for things you can find out. You ask no one but the owner, and only in that answer.',
    ],
  ],
  "prompts/chat.md": [
    [CALL_LINE, callLine("`search` tool")],
    ["(`infra_pipeline_tables.*`, `INFORMATION_SCHEMA`);", "(`infra_pipeline_tables.*`);"],
    ["`knowledge.search` for where a table, DAG or model lives,", "the Brain's `search` tool for where a table, DAG or model lives,"],
    [
      "`marshal.tool.recall` for what you learned before. Your playbook opens your memory block.",
      "`marshal.bots.memory.list` for what you learned before (the Brain's `search` finds the rest). Your playbook opens your memory block.",
    ],
  ],
  "tasks/watcher.md": [],
  "tasks/investigator.md": [],
  "tasks/chat.md": [],
};

/** The engine's text of one source file; throws when a rewrite no longer matches exactly once. */
export function engineText(file, text) {
  const rewrites = ENGINE_REWRITES[file];
  if (!rewrites) throw new Error(`engine-prompts: no rewrite table for ${file}`);
  let out = text;
  for (const [from, to] of rewrites) {
    const parts = out.split(from);
    if (parts.length !== 2) throw new Error(`engine-prompts: ${file} has ${parts.length - 1} matches for: ${from.slice(0, 80)}`);
    out = parts.join(to);
  }
  return out;
}
