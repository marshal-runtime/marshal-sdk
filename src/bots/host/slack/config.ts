import path from "node:path";

import { z } from "zod";

const absolute = z.string().min(1).refine((value) => path.isAbsolute(value), "must be an absolute path");

/** `bots.json` `slack.<bot>` (v3 C8): token files and who may talk to the bot. Phase B puts this schema into `BotsConfigSchema`. */
export const SlackBotConfigSchema = z
  .object({
    botTokenFile: absolute,
    appTokenFile: absolute,
    /** Emails besides the owner who may start a session (Q5); empty by default. */
    allow: z.array(z.string().email()).max(50).default([]),
    /** `private` (default, Q12) or `public`. */
    channel: z.enum(["private", "public"]).default("private"),
  })
  .strict();

export type SlackBotConfig = z.infer<typeof SlackBotConfigSchema>;

/**
 * N6 (Fable r4): paths the host keeps secret or writes (`stateRoot`, token files) must not sit under a root a bot
 * session's native `Read` can reach. Returns one sentence per problem.
 */
export function pathsUnderReadRoots(paths: Record<string, string | undefined>, readRoots: readonly string[], resolve: (file: string) => string = (file) => file): string[] {
  const problems: string[] = [];
  for (const [label, value] of Object.entries(paths)) {
    if (!value) continue;
    const real = resolve(value);
    for (const root of readRoots) {
      const rootReal = resolve(root);
      const relative = path.relative(rootReal, real);
      if (relative === "" || (!relative.startsWith("..") && !path.isAbsolute(relative))) {
        problems.push(`${label} (${value}) is under the read root ${root}; a bot session could read it.`);
        break;
      }
    }
  }
  return problems;
}
