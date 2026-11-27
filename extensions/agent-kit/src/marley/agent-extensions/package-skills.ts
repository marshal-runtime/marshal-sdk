// Extract of zygstinct apps/agent-server/src/agent-extensions/package-skills.ts at 854edecba: only packageSkillsSection, readPackageSkills.
import fs from "node:fs";
import path from "node:path";

/**
 * A brand package's own skills, as prompt text for the run that names them. The routine host reads extension skills only from the packages it starts with
 * (the SDK's readExtensionSkills over `extensions`), so a brand's draft or approved package (its `skills/<name>/`, declared `skill:skills/<name>`) was never
 * served: its run's `skill://` read was "not found" and runtime_search found nothing (dry run dry-36df2718 of 2026-11-26, MLY-968). The engine reads
 * them from the package at launch and puts them in the run's prompt: SKILL.md and its text files (a template, a reference). A file or skill left out for a
 * bound is named in the prompt and in `omitted`, never cut and never dropped silently.
 */

const SKILL_PREFIX = "skill:";

const SKILL_FILE = "SKILL.md";

const NAME = /^[a-z0-9][a-z0-9._-]{0,63}$/;

export const PACKAGE_SKILL_SUFFIXES: readonly string[] = [".md", ".markdown", ".txt", ".html"];

const TEXT_SUFFIXES = PACKAGE_SKILL_SUFFIXES;

/** Bounds: per file, files per skill (SKILL.md included; the host's own reader takes 64 references), and all of a run's package skills together. */
export const MAX_SKILL_FILE_BYTES = 64 * 1024;

export const MAX_SKILL_FILES = 32;

export const MAX_PACKAGE_SKILL_BYTES = 160 * 1024;

export type OmittedReason = "over_file_limit" | "over_file_count" | "over_total_limit" | "not_text" | "unreadable";

export interface PackageSkill {
  name: string;
  files: { path: string; text: string }[];
  /** Files of the skill's folder that are not in `files`, with why. */
  omitted: { path: string; reason: OmittedReason }[];
}

/** A package-relative folder that stays inside the package: no absolute path, no `..`, no link on the way. */
function folderIn(root: string, folder: string): string | null {
  if (!folder || folder.startsWith("/") || folder.includes("\\") || folder.split("/").some((part) => !part || part === "." || part === "..")) return null;
  let at = root;
  for (const part of folder.split("/")) {
    at = path.join(at, part);
    const stat = fs.lstatSync(at, { throwIfNoEntry: false });
    if (!stat || stat.isSymbolicLink() || !stat.isDirectory()) return null;
  }
  return at;
}

/** Every regular file under `dir`, relative and sorted; links are not followed (and not listed). */
function filesUnder(dir: string, prefix = ""): string[] {
  const out: string[] = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
    const relative = prefix ? `${prefix}/${entry.name}` : entry.name;
    if (entry.isDirectory()) out.push(...filesUnder(path.join(dir, entry.name), relative));
    else if (entry.isFile()) out.push(relative);
  }
  return out;
}

/** The skill's name as the host names it: SKILL.md frontmatter `name`, else the folder's last segment. */
function skillName(main: string, folder: string): string {
  const head = /^---\r?\n([\s\S]*?)\r?\n---/.exec(main)?.[1] ?? "";
  const named = /^name:\s*["']?([^"'\r\n]+?)["']?\s*$/m.exec(head)?.[1];
  return (named ?? folder.split("/").pop() ?? "").trim();
}

/** The skills of `names` the package itself declares (`contributes.catalog` `skill:<folder>`); a name it does not carry is left to the host. */
export function readPackageSkills(packageRoot: string, names: readonly string[]): PackageSkill[] {
  const wanted = new Set(names.filter((name) => NAME.test(name)));
  if (!wanted.size) return [];
  let catalog: unknown[] = [];
  try {
    const manifest = JSON.parse(fs.readFileSync(path.join(packageRoot, "runtime-extension.json"), "utf8")) as { contributes?: { catalog?: unknown } };
    catalog = Array.isArray(manifest.contributes?.catalog) ? manifest.contributes.catalog : [];
  } catch {
    return [];
  }
  const skills: PackageSkill[] = [];
  for (const folder of catalog.filter((entry): entry is string => typeof entry === "string" && entry.startsWith(SKILL_PREFIX) && !entry.startsWith(`${SKILL_PREFIX}//`)).map((entry) => entry.slice(SKILL_PREFIX.length))) {
    const dir = folderIn(packageRoot, folder);
    const mainStat = dir ? fs.lstatSync(path.join(dir, SKILL_FILE), { throwIfNoEntry: false }) : undefined;
    if (!dir || !mainStat?.isFile()) continue;
    const head = fs.readFileSync(path.join(dir, SKILL_FILE), "utf8");
    const name = skillName(head, folder);
    if (!wanted.has(name) || skills.some((skill) => skill.name === name)) continue;
    const skill: PackageSkill = { name, files: [], omitted: [] };
    for (const relative of [SKILL_FILE, ...filesUnder(dir).filter((file) => file !== SKILL_FILE)]) {
      if (!TEXT_SUFFIXES.some((suffix) => relative.toLowerCase().endsWith(suffix))) { skill.omitted.push({ path: relative, reason: "not_text" }); continue; }
      if (skill.files.length >= MAX_SKILL_FILES) { skill.omitted.push({ path: relative, reason: "over_file_count" }); continue; }
      const file = path.join(dir, ...relative.split("/"));
      const stat = fs.lstatSync(file, { throwIfNoEntry: false });
      if (!stat?.isFile()) { skill.omitted.push({ path: relative, reason: "unreadable" }); continue; }
      if (stat.size > MAX_SKILL_FILE_BYTES) { skill.omitted.push({ path: relative, reason: "over_file_limit" }); continue; }
      skill.files.push({ path: relative, text: fs.readFileSync(file, "utf8") });
    }
    skills.push(skill);
  }
  return skills;
}

const REASON_WORDS: Record<OmittedReason, string> = {
  over_file_limit: `over ${MAX_SKILL_FILE_BYTES / 1024} KiB`,
  over_file_count: `past the ${MAX_SKILL_FILES} files a skill can bring`,
  over_total_limit: `past the ${MAX_PACKAGE_SKILL_BYTES / 1024} KiB of skills a run can bring`,
  not_text: "not a text file",
  unreadable: "not readable",
};

/**
 * The prompt section of a run's package skills, and what it left out. A skill without its SKILL.md, or past the total, is left out whole and named; a file
 * left out is named under its skill. Empty text when there are none.
 */
export function packageSkillsSection(skills: readonly PackageSkill[]): { text: string; omitted: { skill: string; path: string; reason: OmittedReason }[] } {
  const omitted: { skill: string; path: string; reason: OmittedReason }[] = [];
  if (!skills.length) return { text: "", omitted };
  const blocks: string[] = [];
  let used = 0;
  for (const skill of skills) {
    const own = skill.omitted.map((entry) => ({ skill: skill.name, ...entry }));
    if (!skill.files.some((file) => file.path === SKILL_FILE)) { omitted.push(...own); continue; }
    const body = skill.files.map((file) => `<skill_file skill="${skill.name}" path="${file.path}">\n${file.text.replace(/<\/skill_file>/gi, "<\\/skill_file>")}\n</skill_file>`).join("\n\n");
    if (used + body.length > MAX_PACKAGE_SKILL_BYTES) {
      omitted.push({ skill: skill.name, path: SKILL_FILE, reason: "over_total_limit" });
      continue;
    }
    used += body.length;
    omitted.push(...own);
    const missing = own.map((entry) => `- ${entry.path}: ${REASON_WORDS[entry.reason]}, not included`).join("\n");
    blocks.push([`### Skill: ${skill.name}`, "", body, ...(missing ? ["", `Files of ${skill.name} not included here (you do not have them in this run):`, missing] : [])].join("\n"));
  }
  const whole = omitted.filter((entry) => entry.path === SKILL_FILE).map((entry) => `- Skill ${entry.skill}: ${REASON_WORDS[entry.reason]}, not included`);
  const header = [
    "## This routine's own skills",
    "",
    omitted.length
      ? "Your package carries these skills; what is below is their text as written. Anything listed as not included is not available in this run."
      : "Your package carries these skills. They are here in full; you do not need to read them with skill:// or find them with runtime_search.",
  ];
  if (!blocks.length && !whole.length) return { text: "", omitted };
  return { text: [...header, ...blocks.flatMap((block) => ["", block]), ...(whole.length ? ["", ...whole] : [])].join("\n"), omitted };
}
