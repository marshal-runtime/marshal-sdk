import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

import type { InvocationContext } from "@marshal/runtime";

import type { AgentSummary, ClaudeAgentPort } from "../src/agent-port.js";
import { createAgentProvider } from "../src/agent-provider.js";
import { HostSessions } from "../src/org-host-sessions.js";

// Prompt-cache writes are billed apart from plain input; every summary a caller sums tokens or cost from must carry them.
const usage = { inputTokens: 10, outputTokens: 5, cachedInputTokens: 100, cacheWriteTokens: 7, costUsd: 0.01 };
const agent = { id: "a-1", name: "hero", state: "idle", createdAt: "2026-12-12T00:00:00.000Z", updatedAt: "2026-12-12T00:00:01.000Z", usage } as AgentSummary;

test("marshal.agent.* summaries carry the port's prompt-cache writes", async () => {
  const port = { hostId: "h", list: () => [agent], get: (id: string) => (id === agent.id ? agent : undefined) } as unknown as ClaudeAgentPort;
  const provider = createAgentProvider(port, () => false);
  const listed = (await provider.invoke("marshal.agent.list", {}, {} as InvocationContext)) as { output: { agents: { usage: Record<string, unknown> }[] } };
  assert.equal(listed.output.agents[0]!.usage.cacheWriteTokens, 7);
  assert.equal(listed.output.agents[0]!.usage.cachedInputTokens, 100);
});

test("an org host's session records keep the prompt-cache writes marshal.agent.list reports", async () => {
  const call = async (name: string) => {
    if (name === "marshal.agent.list") return { agents: [agent] };
    if (name === "marshal.agent.transcript") return { messageCount: 0, messages: [] };
    throw new Error(`unexpected ${name}`);
  };
  const sessions = new HostSessions({ call, root: fs.mkdtempSync(path.join(os.tmpdir(), "host-usage-")), host: { id: "h", kind: "container" } });
  await sessions.refresh();
  const [record] = sessions.list();
  assert.equal(record!.usage.cacheWriteTokens, 7);
  assert.equal(record!.usage.cacheReadTokens, 100);
});
