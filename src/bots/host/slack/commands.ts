/** The ports the `/bot` commands use: the host's own data, never a model. */
export interface SlackCommandPorts {
  /** One line each: owner, paused, month-to-date spend against budget, accountable KPI. */
  status(bot: string): Promise<string>;
  /** The latest KPI values (a short markdown table). */
  kpis(bot: string): Promise<string>;
  /** Id and state of each incident the bot's extension keeps in run state. */
  incidents(bot: string): Promise<string>;
  pause(bot: string, by: string): Promise<void>;
  resume(bot: string, by: string): Promise<void>;
}

export type ParsedCommand = { kind: "status" | "kpis" | "incidents" | "pause" | "resume" | "help" } | { kind: "ask"; text: string };

/** The grammar of `/<bot> <word> [text]`. A command grammar is syntax (a fixed word list), not a guess at meaning. */
export function parseCommand(text: string): ParsedCommand {
  const trimmed = text.trim();
  const [word = "", ...rest] = trimmed.split(/\s+/);
  const lower = word.toLowerCase();
  if (lower === "status" || lower === "kpis" || lower === "incidents" || lower === "pause" || lower === "resume") return { kind: lower };
  if (lower === "ask") {
    const body = trimmed.slice(word.length).trim();
    return body ? { kind: "ask", text: body } : { kind: "help" };
  }
  void rest;
  return { kind: "help" };
}

export function helpText(handle: string): string {
  return [
    `/${handle} status — spend, pause state and the accountable KPI`,
    `/${handle} kpis — the latest KPI values`,
    `/${handle} incidents — the incident list`,
    `/${handle} ask <question> — ask the bot (starts a session)`,
    `/${handle} pause | resume — owner only`,
  ].join("\n");
}

export type CommandResult = { text: string } | { ask: string } | { refused: string };

/** Runs one parsed command that needs no model. `ask` is returned for the front to start a session. */
export async function runCommand(
  command: ParsedCommand,
  context: { bot: string; handle: string; senderEmail: string; isOwner: boolean },
  ports: SlackCommandPorts,
): Promise<CommandResult> {
  switch (command.kind) {
    case "status":
      return { text: await ports.status(context.bot) };
    case "kpis":
      return { text: await ports.kpis(context.bot) };
    case "incidents":
      return { text: await ports.incidents(context.bot) };
    case "pause":
    case "resume":
      if (!context.isOwner) return { refused: `Only the owner can ${command.kind} ${context.handle}.` };
      await (command.kind === "pause" ? ports.pause(context.bot, context.senderEmail) : ports.resume(context.bot, context.senderEmail));
      return { text: command.kind === "pause" ? `${context.handle} is paused.` : `${context.handle} is resumed.` };
    case "ask":
      return { ask: command.text };
    default:
      return { text: helpText(context.handle) };
  }
}
