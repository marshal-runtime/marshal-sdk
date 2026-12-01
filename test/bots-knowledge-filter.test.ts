import assert from "node:assert/strict";
import { test } from "node:test";

import { filterKnowledgeAnswer, filterKnowledgeResult } from "../src/bots/core/knowledge-filter.js";

const RULES = { workspaceScope: "workspace:zyg", slice: "workspace:zyg/bot=databot", owner: "omer@zyg.com" };
const MINE = ["user:omer@zyg.com"];

const memory = (id: string, scope: string | undefined, access: string[] | undefined = MINE) => ({ id, kind: "memory", name: id, props: { ...(scope ? { scope } : {}), ...(access ? { access } : {}) } });

// Sanity

test("a knowledge answer keeps the team's workspace memories and the bot's own owner-private slice rows, and drops the rest with the edges that name them", () => {
  const answer = {
    node: { id: "zyg:airflow_dag:daily", kind: "airflow_dag" },
    nodes: [
      { id: "zyg:airflow_dag:daily", kind: "airflow_dag" },
      memory("mem_team", "workspace:zyg", ["staff"]),
      memory("mem_own", "workspace:zyg/bot=databot/tier=episode"),
      memory("mem_private", "person:email=omer@zyg.com"),
      memory("mem_other_bot", "workspace:zyg/bot=probe/tier=episode"),
      memory("mem_staff_in_slice", "workspace:zyg/bot=databot/tier=pattern", ["staff"]),
      memory("mem_page", "workspace:zyg/bot=databot/page"),
      memory("mem_no_scope", undefined),
    ],
    edges: [
      { from: "mem_team", to: "zyg:airflow_dag:daily" },
      { from: "mem_private", to: "zyg:airflow_dag:daily" },
      { from: "mem_other_bot", to: "zyg:airflow_dag:daily" },
      { from: "zyg:airflow_dag:daily", to: "zyg:table:orders" },
    ],
  };
  const { value, dropped } = filterKnowledgeAnswer(answer, RULES);
  assert.equal(dropped, 5);
  assert.deepEqual(
    value.nodes.map((node) => node.id),
    ["zyg:airflow_dag:daily", "mem_team", "mem_own"],
  );
  assert.deepEqual(
    value.edges.map((edge) => edge.from),
    ["mem_team", "zyg:airflow_dag:daily"],
  );
  assert.deepEqual(value.node, answer.node);
});

// Error handling

test("a memory whose scope the answer does not carry is not shown, and a wrapper entry goes with its memory", () => {
  const { value, dropped } = filterKnowledgeAnswer({ hits: [{ node: memory("m1", undefined), score: 1 }, { node: memory("m2", "workspace:zyg", ["staff"]), score: 0.5 }], impacted: { node: memory("m3", "person:email=x@y.z") } }, RULES);
  assert.equal(dropped, 2);
  assert.deepEqual(value.hits.map((hit: { node: { id: string } }) => hit.node.id), ["m2"]);
  assert.deepEqual(value.impacted, {});
});

test("outside the slice only team rows stay: the owner's own audience-me rows in the workspace scope go, and a row without access goes", () => {
  const answer = { nodes: [memory("mem_team", "workspace:zyg", ["staff"]), memory("mem_mine", "workspace:zyg"), memory("mem_sub", "workspace:zyg/other", ["staff"]), { id: "mem_bare", kind: "memory", props: { scope: "workspace:zyg" } }, memory("mem_both", "workspace:zyg", [...MINE, "staff"])] };
  const { value, dropped } = filterKnowledgeAnswer(answer, RULES);
  assert.equal(dropped, 3);
  assert.deepEqual(value.nodes.map((node) => node.id), ["mem_team", "mem_both"]);
});

test("an answer without memories comes back unchanged", () => {
  const answer = { nodes: [{ id: "a", kind: "table" }], count: 1 };
  const { value, dropped } = filterKnowledgeAnswer(answer, RULES);
  assert.equal(dropped, 0);
  assert.deepEqual(value, answer);
});

// Edge cases

test("an MCP result is filtered in its structured content and in its JSON text; a refusal text and an error result are left alone", () => {
  const answer = { nodes: [memory("mem_private", "person:email=omer@zyg.com"), { id: "zyg:table:orders", kind: "table" }] };
  const result = { content: [{ type: "text", text: JSON.stringify(answer) }], structuredContent: answer };
  const filtered = filterKnowledgeResult(result, RULES);
  assert.deepEqual(JSON.parse((filtered.content[0] as { text: string }).text).nodes.map((node: { id: string }) => node.id), ["zyg:table:orders"]);
  assert.deepEqual((filtered.structuredContent as typeof answer).nodes.map((node) => node.id), ["zyg:table:orders"]);
  const refusal = { content: [{ type: "text", text: "knowledge.context from a bot session is refused" }], isError: true };
  assert.equal(filterKnowledgeResult(refusal, RULES), refusal);
  const plain = { content: [{ type: "text", text: "not json at all" }] };
  assert.equal(filterKnowledgeResult(plain, RULES), plain);
  const clean = { content: [{ type: "text", text: JSON.stringify({ nodes: [] }) }], structuredContent: { nodes: [] } };
  assert.equal(filterKnowledgeResult(clean, RULES), clean);
});

test("a memory id in the extension's `cloud:` form is recognised without a kind", () => {
  const { dropped } = filterKnowledgeAnswer({ nodes: [{ id: "cloud:mem_abc", props: { scope: "person:email=x@y.z" } }, { id: "cloud:memory:mem-1", props: { scope: "workspace:zyg", access: ["staff"] } }] }, RULES);
  assert.equal(dropped, 1);
});
