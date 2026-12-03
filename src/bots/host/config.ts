import fs from "node:fs";
import path from "node:path";

import { z } from "zod";

import { realPathOf } from "./guards.js";

const absolute = z.string().min(1).refine((value) => path.isAbsolute(value), "must be an absolute path");

/** `bots.json` (DESIGN C1). Unknown keys fail; the token itself is never in config, only the file that holds it. */
export const BotsConfigSchema = z
  .object({
    packages: z.array(absolute).min(1).max(16),
    /** v4: seed folders of charter-only bots (`<dir>/bot.json`, `soul.md`). A seed is the first version of a bot; the store wins after that. Their KPI measures are capabilities of the listed packages. */
    charters: z.array(absolute).max(32).optional(),
    /** v4 M4.5: who may change a bot's `owner` or `senders`, and only through the factory. */
    creators: z.array(z.string().email().max(256)).max(16).optional(),
    /**
     * v4 (DESIGN-v4 §4): what a charter bot may call is built from its profile: `extensions` contribute the surface (their
     * capabilities); `composerCapabilities` names the few the composer may call, each of which must be `low` risk (checked at start).
     */
    profiles: z
      .record(
        z.string().regex(/^[a-z0-9][a-z0-9-]{0,63}$/),
        z.object({ extensions: z.array(z.string().min(1).max(256)).max(64), composerCapabilities: z.array(z.string().min(1).max(256)).max(64).default([]), /** n11: event names a routine of a bot on this profile may name besides the bot's own `bot.<id>.…` events. */ events: z.array(z.string().min(1).max(128)).max(32).optional() }).strict(),
      )
      .optional(),
    workspace: z.object({ name: z.string().min(1).max(128), root: absolute }).strict(),
    stateRoot: absolute,
    outRoot: absolute,
    brain: z
      .object({
        credentialsFile: absolute.optional(),
        packageRoot: absolute.optional(),
      })
      .strict()
      .optional(),
    claude: z
      .object({
        tokenFile: absolute,
        configDir: absolute,
      })
      .strict(),
    link: z.object({ tokenFile: absolute, port: z.number().int().min(0).max(65535).optional(), bind: z.string().min(1).optional() }).strict().optional(),
    /** v3 C8: a Slack-enabled bot's token files (never the tokens), its allow-list and its channel's privacy. */
    slack: z
      .record(
        z.string(),
        z
          .object({
            botTokenFile: absolute,
            appTokenFile: absolute,
            allow: z.array(z.string().email().max(256)).max(64).optional(),
            channel: z.enum(["private", "public"]).optional(),
            /** v4 m12: a charter bot's `slack.reply` length cap (default 700). Only the owner, in this file, raises it. */
            replyMaxChars: z.number().int().min(1).max(3000).optional(),
          })
          .strict(),
      )
      .optional(),
    /** v3 C8: the host-wide nightly consolidation schedule (five-field cron, UTC). */
    consolidate: z.object({ schedule: z.string().regex(/^\S+(\s+\S+){4}$/u, "must be a five-field cron expression") }).strict().optional(),
    /** v3 §2.5 owner controls: `playbook: false` turns a bot's nightly consolidation and its playbook page off. It overrides the bot manifest's `memory.playbook`. */
    memory: z.record(z.string(), z.object({ playbook: z.boolean() }).strict()).optional(),
    /** Test-only knobs; the host logs a warning per key it applies. */
    overrides: z
      .object({
        budgetUsd: z.record(z.string(), z.number().positive().max(100_000)).optional(),
        fixtures: z.record(z.string(), z.object({ snapshot: absolute.optional() }).strict()).optional(),
        /** Start the scheduler with the host (default true). */
        scheduler: z.boolean().optional(),
        /** A bot's owner for this run (r4 N9.2): negative tests run with another address as the owner. */
        owner: z.record(z.string(), z.string().email().max(256)).optional(),
      })
      .strict()
      .optional(),
  })
  .strict();

export type BotsConfig = z.infer<typeof BotsConfigSchema>;

export function readBotsConfig(file: string): BotsConfig {
  let raw: unknown;
  try {
    raw = JSON.parse(fs.readFileSync(file, "utf8")) as unknown;
  } catch (error) {
    throw new Error(`${file}: not readable JSON (${error instanceof Error ? error.message : String(error)})`);
  }
  return parseBotsConfig(raw, file);
}

export function parseBotsConfig(raw: unknown, where = "bots.json"): BotsConfig {
  const parsed = BotsConfigSchema.safeParse(raw);
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    throw new Error(`${where}: ${issue?.path.join(".") || "(root)"}: ${issue?.message ?? "invalid"}`);
  }
  return parsed.data;
}

/** One bot's `slack` entry (v3 C8). */
export type SlackBotConfig = NonNullable<BotsConfig["slack"]>[string];

/**
 * N6 (Fable r4): what the host keeps secret or writes (`stateRoot`, the token files, the Brain credentials) must not sit
 * under a root a bot session's native `Read` can reach. Links are resolved where the path exists. One sentence per problem.
 */
export function configPathProblems(config: BotsConfig, readRoots: readonly string[]): string[] {
  const guarded: [string, string | undefined][] = [
    ["stateRoot", config.stateRoot],
    ["claude.tokenFile", config.claude.tokenFile],
    // Every bot session's transcripts, chat turns of other senders included, and the CLI's own state.
    ["claude.configDir", config.claude.configDir],
    ["link.tokenFile", config.link?.tokenFile],
    ["brain.credentialsFile", config.brain?.credentialsFile],
    ...Object.entries(config.slack ?? {}).flatMap(([bot, slack]): [string, string][] => [
      [`slack.${bot}.botTokenFile`, slack.botTokenFile],
      [`slack.${bot}.appTokenFile`, slack.appTokenFile],
    ]),
  ];
  const problems: string[] = [];
  for (const [label, value] of guarded) {
    if (!value) continue;
    const real = realPathOf(value);
    const root = readRoots.find((candidate) => {
      const relative = path.relative(realPathOf(candidate), real);
      // path.relative also answers for a root of "/" (a prefix test on `${base}/` would not).
      return relative === "" || (!relative.startsWith("..") && !path.isAbsolute(relative));
    });
    if (root) problems.push(`${label} (${value}) is under the read root ${root}; a bot session could read it.`);
  }
  return problems;
}
