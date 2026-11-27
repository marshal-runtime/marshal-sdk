// Extract of zygstinct apps/agent-server/src/sandbox/runtime-pipe.ts at 854edecba: only RUNTIME_PIPE_MARK, RUNTIME_PIPE_SOURCE.
/**
 * The agent server's side of a chat runtime connection (SshRunner.runtimeConnection): a fixed program run as `node -e RUNTIME_PIPE_SOURCE -- zs-runtime-pipe
 * ssh …`. It writes the launcher's frame as the ssh stream's first line, then passes the MCP stream through both ways unchanged, and it is the one place that
 * can tell the host when the VM side is gone, since the host's MCP client ignores the process's stderr:
 * - ssh ends (the launcher refused, the runtime exited at start-up, the connection dropped): every request still open is answered at once with a JSON-RPC
 *   error naming how it ended and the last of its stderr, then the pipe exits. Before this a `sh` pipeline kept the process alive in `cat`, so each connect
 *   waited out the MCP client's 60 s initialize timeout (push 9 dev run: every composer VM operation, 60 s each).
 * - initialize unanswered after RUNTIME_CONNECT_MS: answered as a timeout, and the ssh child is stopped.
 * - a tools/call carrying `arguments.timeoutMs` (runtime_exec's own field) is answered as a timeout once that long has passed after the runtime was ready
 *   (plus RUNTIME_CALL_GRACE_MS for the transport), and the runtime is told to cancel it; a late answer from the runtime is dropped.
 * The ssh side's stderr is also passed on to the pipe's own (the host ignores it; a test or an operator running the command sees it).
 * Plain JavaScript, Node built-ins only: it runs from this string under tsx, from dist and in tests alike.
 */
export const RUNTIME_PIPE_MARK = "zs-runtime-pipe";

/** How long the VM runtime may take to answer initialize (ssh, the launcher and the runtime's start; about 16 s seen on dev). */
export const RUNTIME_CONNECT_MS = 30_000;

/** What a tools/call gets beyond its own timeoutMs for the transport. */
export const RUNTIME_CALL_GRACE_MS = 2_000;

/** The most of the ssh side's stderr an error answer carries. */
export const RUNTIME_STDERR_CHARS = 300;

export const RUNTIME_PIPE_SOURCE = `"use strict";
const { spawn } = require("node:child_process");
const CONNECT_MS = ${RUNTIME_CONNECT_MS};
const GRACE_MS = ${RUNTIME_CALL_GRACE_MS};
const STDERR_CHARS = ${RUNTIME_STDERR_CHARS};
const at = process.argv.indexOf(${JSON.stringify(RUNTIME_PIPE_MARK)});
const command = at < 0 ? undefined : process.argv.slice(at + 1);
if (!command || command.length === 0) { process.stderr.write("zs-runtime-pipe: no command\\n"); process.exit(64); }
const frame = process.env.ZS_RUNTIME_FRAME || "";
const env = Object.assign({}, process.env);
delete env.ZS_RUNTIME_FRAME;
const child = spawn(command[0], command.slice(1), { env, stdio: ["pipe", "pipe", "pipe"] });
let tail = "";
// The raw tail is masked only when read (said), and is cut at whitespace, so a kept tail never starts inside a key that lost its prefix.
child.stderr.on("data", (chunk) => {
  tail += chunk.toString("utf8");
  if (tail.length > 16384) { tail = tail.slice(-16384); const space = tail.search(/\\s/); tail = space >= 0 ? tail.slice(space + 1) : ""; }
  process.stderr.write(chunk);
});
process.stderr.on("error", () => undefined);
child.stdin.on("error", () => undefined);
process.stdout.on("error", () => process.exit(1));
const keyOf = (id) => JSON.stringify(id);
const pending = new Map();
const answered = new Set();
let initializeKey = null;
let ready = false;
let ended = false;
// The frame carries the session's proxy key, and a launcher or runtime failing at start-up may print its frame or environment. First every exact value of a
// secret-named frame variable is masked, whatever its shape; then both key shapes the proxy mints (proxy.ts open: sk-ant-zs-…, zs-vtx-…) as a second layer.
const secrets = (() => {
  try {
    const parsed = JSON.parse(frame);
    const values = parsed && typeof parsed.env === "object" && parsed.env ? Object.entries(parsed.env) : [];
    return values.filter(([name, value]) => /KEY|TOKEN|SECRET|PASSWORD|CREDENTIAL/i.test(name) && typeof value === "string" && value.length >= 8).map(([, value]) => value);
  } catch { return []; }
})();
const said = () => {
  let text = tail;
  for (const value of secrets) text = text.split(value).join("[key]");
  return text.replace(/(sk|zs-vtx)-[A-Za-z0-9_-]+/g, "$1-…").replace(/\\s+/g, " ").trim().slice(-STDERR_CHARS);
};
const send = (message) => process.stdout.write(JSON.stringify(message) + "\\n");
const answer = (key, text) => {
  const entry = pending.get(key);
  if (!entry) return;
  clearTimeout(entry.timer);
  pending.delete(key);
  answered.add(key);
  send({ jsonrpc: "2.0", id: entry.id, error: { code: -32001, message: text } });
};
const arm = (key) => {
  const entry = pending.get(key);
  if (!entry || entry.callMs === undefined || entry.timer) return;
  entry.timer = setTimeout(() => {
    answer(key, "runtime_exec did not answer within its timeoutMs (" + entry.callMs + " ms)");
    if (!child.stdin.destroyed) child.stdin.write(JSON.stringify({ jsonrpc: "2.0", method: "notifications/cancelled", params: { requestId: entry.id, reason: "timeoutMs passed" } }) + "\\n");
  }, entry.callMs + GRACE_MS);
};
const fromClient = (line) => {
  let message;
  try { message = JSON.parse(line); } catch { return; }
  if (!message || typeof message.method !== "string" || message.id === undefined || message.id === null) return;
  const key = keyOf(message.id);
  const entry = { id: message.id, timer: null };
  pending.set(key, entry);
  if (message.method === "initialize") {
    initializeKey = key;
    entry.timer = setTimeout(() => {
      answer(key, "the VM runtime did not answer initialize within " + CONNECT_MS / 1000 + " s" + (said() ? ": " + said() : ""));
      child.kill("SIGTERM");
    }, CONNECT_MS);
  } else if (message.method === "tools/call") {
    const ms = message.params && message.params.arguments ? message.params.arguments.timeoutMs : undefined;
    if (typeof ms === "number" && Number.isFinite(ms) && ms > 0) {
      entry.callMs = ms;
      if (ready) arm(key);
    }
  }
};
const fromRuntime = (line) => {
  let message;
  try { message = JSON.parse(line); } catch { return true; }
  if (!message || message.method !== undefined || message.id === undefined || message.id === null) return true;
  const key = keyOf(message.id);
  if (answered.has(key)) { answered.delete(key); return false; }
  const entry = pending.get(key);
  if (entry) { clearTimeout(entry.timer); pending.delete(key); }
  if (key === initializeKey && !ready) {
    ready = true;
    for (const open of pending.keys()) arm(open);
  }
  return true;
};
const lines = (stream, each) => {
  let buffer = "";
  stream.on("data", (chunk) => {
    buffer += chunk.toString("utf8");
    let at;
    while ((at = buffer.indexOf("\\n")) >= 0) {
      const line = buffer.slice(0, at);
      buffer = buffer.slice(at + 1);
      each(line);
    }
  });
  return () => { const rest = buffer; buffer = ""; if (rest) each(rest); };
};
child.stdin.write(frame + "\\n");
const restIn = lines(process.stdin, (line) => { fromClient(line); if (!child.stdin.destroyed) child.stdin.write(line + "\\n"); });
process.stdin.on("end", () => { restIn(); child.stdin.end(); });
const restOut = lines(child.stdout, (line) => { if (fromRuntime(line)) process.stdout.write(line + "\\n"); });
const end = (code, signal) => {
  if (ended) return;
  ended = true;
  restOut();
  const how = signal ? "signal " + signal : "exit " + code;
  for (const key of [...pending.keys()]) answer(key, "the VM runtime connection ended (" + how + ") before it answered" + (said() ? ": " + said() : ""));
  process.stdout.write("", () => process.exit(typeof code === "number" && code !== 0 ? code : signal ? 1 : 0));
};
child.on("close", end);
child.on("error", (error) => { tail += " " + String(error && error.message || error); end(127, null); });
process.on("SIGTERM", () => child.kill("SIGTERM"));
process.on("SIGINT", () => child.kill("SIGTERM"));
`;
