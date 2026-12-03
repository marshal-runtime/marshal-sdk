import { CHARTER_ROLE_ASBOT, composerCapabilityProblems, type CapabilityRisk, type ProfileSurface } from "../core/charter-roles.js";
import type { BotsConfig } from "./config.js";

export { CHARTER_ROLE_ASBOT };

const ORDER: readonly CapabilityRisk[] = ["low", "medium", "high"];

/** The worst risk among a capability's permissions; a capability with none listed, or an unknown risk, counts as `high`. */
export function riskOf(permissions: unknown): CapabilityRisk {
  if (!Array.isArray(permissions) || permissions.length === 0) return "high";
  let worst = 0;
  for (const permission of permissions) {
    const risk = String((permission as { risk?: unknown } | null)?.risk ?? "high");
    worst = Math.max(worst, ORDER.includes(risk as CapabilityRisk) ? ORDER.indexOf(risk as CapabilityRisk) : 2);
  }
  return ORDER[worst]!;
}

export interface ProfileHost {
  extensions: readonly { identity: string; capabilities: readonly string[] }[];
  search(query: string, limit?: number, kind?: undefined, options?: { name?: string; detail?: "full" }): Promise<unknown>;
}

/**
 * Resolves `bots.json` `profiles` against the running host: the surface is every capability of the listed extensions with
 * its risk (from the catalog's permissions). A profile that names an extension the host did not load, or a
 * `composerCapabilities` entry that is missing or not `low` risk (n1), fails the start.
 */
export async function resolveProfiles(config: Pick<BotsConfig, "profiles">, host: ProfileHost): Promise<Map<string, ProfileSurface>> {
  const resolved = new Map<string, ProfileSurface>();
  const problems: string[] = [];
  for (const [id, profile] of Object.entries(config.profiles ?? {})) {
    const capabilities = new Map<string, CapabilityRisk>();
    for (const identity of profile.extensions) {
      const extension = host.extensions.find((candidate) => candidate.identity === identity);
      if (!extension) {
        problems.push(`profile ${id}: extension ${identity} is not loaded on this host.`);
        continue;
      }
      for (const name of extension.capabilities) {
        const found = (await host.search(name, 5, undefined, { name, detail: "full" })) as { matches?: { capability?: { name?: string; permissions?: unknown } }[] } | undefined;
        const capability = found?.matches?.find((match) => match.capability?.name === name)?.capability;
        capabilities.set(name, riskOf(capability?.permissions));
      }
    }
    const surface: ProfileSurface = { id, capabilities, composerCapabilities: new Set(profile.composerCapabilities) };
    problems.push(...composerCapabilityProblems({ id, capabilities, composerCapabilities: profile.composerCapabilities }));
    resolved.set(id, surface);
  }
  if (problems.length) throw new Error(`bots.json: ${problems.join(" ")}`);
  return resolved;
}
