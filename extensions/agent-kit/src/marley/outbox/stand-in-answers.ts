/**
 * What a stand-in model answers to the outbox's composer runs, shared by the simulator's stub model and the local stack's scripted model (which
 * may not import from src/simulator). Every reply goes through the outbox, so a stand-in that leaves these unanswered sends nothing at all.
 */

/** The line head of a "YOURS TO ANSWER" piece (composer.ts composeInput): the person's own message, which nobody answered yet. */
const ASK_HEAD = "YOURS TO ANSWER";

/**
 * A composer run (a structured answer under the compose schema). A piece marked YOURS TO ANSWER (the person's message itself, put by the composer's
 * entry) is handed to the person's chat turn with `check`, as the composer does with work it cannot answer from what it holds; that turn's own words
 * come back as material of a later moment. Every other piece is passed on as one message, voice when every piece is a voice note, else text, naming
 * all of them as used. It reads the material block of the composer prompt (outbox/composer.ts), so a run shows what the turn wrote, as the unit tests'
 * pass-through composer does (R102.3: every word reaches the person through a composed moment). `used_material` is always written: the provider's
 * schema requires it (COMPOSE_JSON_SCHEMA), and Claude Code retries a structured answer without it until the run fails with no output.
 */
export function stubComposerAnswer(prompt: string): Record<string, unknown> {
  const block = /<material>\n([\s\S]*?)\n<\/material>/.exec(prompt)?.[1];
  const pieces: { id: string; kind: string; text: string; ask: boolean }[] = [];
  for (const line of block && block !== "(none)" ? block.split("\n") : []) {
    const head = /^- \[([^\]]+)\] (.*?)\((text|voice)\): (.*)$/.exec(line);
    if (head) pieces.push({ id: head[1]!, kind: head[3]!, text: head[4]!, ask: head[2]!.startsWith(ASK_HEAD) });
    else if (pieces.length > 0) pieces[pieces.length - 1]!.text += `\n${line}`;
  }
  const ask = pieces.find((piece) => piece.ask);
  const check = ask ? { check: { material: ask.id, brief: ask.text.slice(0, 1500) } } : {};
  const said = pieces.filter((piece) => !piece.ask);
  if (said.length === 0) return { action: "nothing", used_material: [], ...check, reason: ask ? "stub hands their message to the chat turn" : "no material" };
  const words = said.map((piece) => piece.text).join("\n\n");
  const body = said.every((piece) => piece.kind === "voice") ? { voice: words } : { text: words };
  return { action: "send", ...body, used_material: said.map((piece) => piece.id), ...check, reason: "stub pass-through" };
}
