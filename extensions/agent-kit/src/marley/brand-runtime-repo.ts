// Extract of zygstinct apps/agent-server/src/brand-runtime-repo.ts at 854edecba: only syncRuntimeRepo, verifyRuntimeSource, commitPendingRuntimeSource.
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import path from "node:path";
import type { ExecResult } from "./sandbox/ssh.js";
import { brandPaths, GIT_IDENTITY, shellQuote } from "./sandbox/ssh.js";

const execFileAsync = promisify(execFile);

const SHA = /^[0-9a-f]{40}$/;

const MAX_BUNDLE_BYTES = 64 * 1024 * 1024;

const IMPORT_STAGES = ["open-repo", "open-git", "lock", "stage-bundle", "bundle", "fetch", "symbolic-ref", "status", "rev-parse", "for-each-ref", "rev-list", "log", "update-ref", "reset", "merge", "cleanup"];

const IMPORT_REASONS = ["permission-denied", "not-directory", "symlink", "missing", "filesystem-error", "git-failed", "timeout", "invalid-head", "repo-owner-mismatch", "git-owner-mismatch", "lock-owner-mismatch", "target-not-main", "target-dirty", "bundle-too-large", "bundle-head-mismatch", "target-changed", "git-directory-changed", "target-refs-changed", "target-head-mismatch", "unexpected-failure"];

/** The brand repo's own top-level entries, which a refusal may name; any other top-level entry is counted as `other` (a run chose its name). */
const REPO_LAYOUT: ReadonlySet<string> = new Set(["memory", "files", "activity.log", ".marshal"]);

/**
 * What keeps a brand repo from being clean on main, as a refusal `detail` that names no file: `not_main`, or `dirty:<n>m:<n>u:<top-level parts>`
 * (changed and untracked entries of `git status --porcelain`, and the layout parts they sit in). Null when the repo is clean on main.
 */
export function sourceDirt(code: number | null, stdout: string): string | null {
  const [branch = "", ...entries] = stdout.split("\n").filter((line) => line !== "");
  if (code !== 0 || branch !== "main") return "not_main";
  if (entries.length === 0) return null;
  const untracked = entries.filter((line) => line.startsWith("??")).length;
  const parts = new Set(entries.map((line) => {
    const top = (line.slice(3).split(" -> ").at(-1) ?? "").replace(/^"/, "").split("/")[0] ?? "";
    return REPO_LAYOUT.has(top) ? top : "other";
  }));
  return `dirty:${entries.length - untracked}m:${untracked}u:${[...parts].sort().join(":")}`;
}

export async function verifyRuntimeSource(input: { brandId: string; repo?: string; run(command: string): Promise<Pick<ExecResult, "code" | "stdout">> }): Promise<void> {
  const repo = shellQuote(input.repo ?? brandPaths(input.brandId).repo);
  const state = await input.run(`git -C ${repo} symbolic-ref --short HEAD && git -C ${repo} status --porcelain --untracked-files=all`);
  const detail = sourceDirt(state.code, state.stdout);
  if (detail !== null) throw Object.assign(new Error("source repo must be clean and on main; provider unchanged"), { detail });
}

/**
 * Commits what the brand's runs left in its repo since the last chat turn, before an upgrade checks it. Only a chat turn's end commits the repo
 * (router commitMemory, `git add -A`), while routine runs, free time, composer passes and server lines (activity.log) write it too: a brand with no
 * chat turn stayed dirty and every upgrade was refused for hours (2026-11-24, e0f5bba2: 79 refusals overnight). This is that same commit, run inside
 * the upgrade's hold, so nothing of the brand writes meanwhile. A repo off main is left as it is (the check refuses it). True when it committed.
 */
export async function commitPendingRuntimeSource(input: { brandId: string; repo?: string; run(command: string): Promise<Pick<ExecResult, "code" | "stdout">> }): Promise<boolean> {
  const repo = shellQuote(input.repo ?? brandPaths(input.brandId).repo);
  const git = `git -C ${repo} -c core.hooksPath=/dev/null ${GIT_IDENTITY}`;
  const result = await input.run(`[ "$(git -C ${repo} symbolic-ref --short HEAD 2>/dev/null)" = main ] || { echo off-main; exit 0; }; ${git} add -A && { ${git} diff --cached --quiet && echo clean || { ${git} commit -q -m 'memory: pending work before runtime upgrade' && echo committed; }; }`);
  if (result.code !== 0) throw Object.assign(new Error("the brand repo's pending work could not be committed; provider unchanged"), { detail: "commit_failed" });
  return result.stdout.trim().endsWith("committed");
}

// Like the brand-move import, stdin is the bundle and staging stays private. This variant never runs as root and never merges divergent histories.
export const RUNTIME_REPO_IMPORT = `import os,sys,stat,tempfile,subprocess,fcntl,json
operation='open-repo'
errors={'invalid head':'invalid-head','repo owner mismatch':'repo-owner-mismatch','git owner mismatch':'git-owner-mismatch','lock owner mismatch':'lock-owner-mismatch','target is not on main':'target-not-main','target repo is dirty':'target-dirty','bundle too large':'bundle-too-large','bundle head mismatch':'bundle-head-mismatch','target changed during import':'target-changed','git directory changed during import':'git-directory-changed','target refs changed during import':'target-refs-changed','target head differs from mirror':'target-head-mismatch'}
def failure(kind,value,traceback):
 reason=errors.get(str(value),'unexpected-failure') if isinstance(value,ValueError) else 'unexpected-failure'
 if isinstance(value,OSError): reason={13:'permission-denied',1:'permission-denied',20:'not-directory',40:'symlink',2:'missing'}.get(value.errno,'filesystem-error')
 if isinstance(value,subprocess.TimeoutExpired): reason='timeout'
 if isinstance(value,ValueError) and str(value).startswith('repo import git operation failed: '): reason='git-failed'
 sys.stderr.write('ZS_RUNTIME_IMPORT_ERROR '+json.dumps({'stage':operation,'reason':reason})+'\\n')
sys.excepthook=failure
repo,expected=sys.argv[1:]
if len(expected)!=40 or any(c not in '0123456789abcdef' for c in expected): raise ValueError('invalid head')
fd=os.open('/',os.O_RDONLY|os.O_DIRECTORY)
for component in repo.strip('/').split('/'):
 child=os.open(component,getattr(os,'O_PATH',os.O_RDONLY)|os.O_DIRECTORY|os.O_NOFOLLOW,dir_fd=fd)
 os.close(fd); fd=child
if os.fstat(fd).st_uid!=os.geteuid(): raise ValueError('repo owner mismatch')
os.fchdir(fd)
operation='open-git'
gitfd=os.open('.git',os.O_RDONLY|os.O_DIRECTORY|os.O_NOFOLLOW)
if os.fstat(gitfd).st_uid!=os.geteuid(): raise ValueError('git owner mismatch')
operation='lock'
lockfd=os.open('.runtime-switch.lock',os.O_RDWR|os.O_CREAT|os.O_NOFOLLOW,0o600,dir_fd=gitfd)
if os.fstat(lockfd).st_uid!=os.geteuid(): raise ValueError('lock owner mismatch')
fcntl.flock(lockfd,fcntl.LOCK_EX)
env={'PATH':os.environ.get('PATH','/usr/bin:/bin'),'HOME':os.environ.get('HOME',''),'GIT_CONFIG_NOSYSTEM':'1','GIT_CONFIG_GLOBAL':'/dev/null','GIT_TERMINAL_PROMPT':'0'}
def git(*args):
 global operation
 operation=args[0]
 result=subprocess.run(['git','-c','core.hooksPath=/dev/null','-c','core.fsmonitor=false',*args],env=env,capture_output=True,timeout=90)
 if result.returncode: raise ValueError('repo import git operation failed: '+args[0])
 return result.stdout.decode().strip()
if git('symbolic-ref','--short','HEAD')!='main': raise ValueError('target is not on main')
if git('status','--porcelain'): raise ValueError('target repo is dirty')
initial=git('rev-parse','HEAD')
def only_main(): return git('for-each-ref','--format=%(refname)')=='refs/heads/main'
pristine=git('rev-list','--count','HEAD')=='1' and git('log','-1','--format=%B%x00') in tuple(message+chr(10)+chr(0) for message in ('chore: initialize brand memory repo','chore: initialize brand memory')) and only_main()
operation='stage-bundle'
stage=tempfile.mkdtemp(prefix='.runtime-import-',dir='.git')
try:
 bundle=os.path.join(stage,'repo.bundle')
 with open(bundle,'xb') as target:
  remaining=67108864
  while True:
   data=sys.stdin.buffer.read(min(1048576,remaining+1))
   if not data: break
   remaining-=len(data)
   if remaining<0: raise ValueError('bundle too large')
   target.write(data)
 git('bundle','verify',bundle)
 git('fetch','--no-tags',bundle,'refs/heads/main')
 if git('rev-parse','FETCH_HEAD')!=expected: raise ValueError('bundle head mismatch')
 if git('rev-parse','HEAD')!=initial or git('status','--porcelain'): raise ValueError('target changed during import')
 if os.stat('.git',follow_symlinks=False).st_ino!=os.fstat(gitfd).st_ino: raise ValueError('git directory changed during import')
 if pristine:
  if not only_main(): raise ValueError('target refs changed during import')
  git('update-ref','refs/heads/main',expected,initial)
  git('reset','--hard',expected)
 else: git('merge','--ff-only','--no-edit',expected)
 actual=git('rev-parse','HEAD')
 if actual!=expected: raise ValueError('target head differs from mirror')
 print(json.dumps({'head':actual}))
finally:
 try: os.unlink(os.path.join(stage,'repo.bundle'))
 except FileNotFoundError: pass
 os.rmdir(stage)
`;

function importFailure(stderr: string, code: number | null): string {
  const marker = stderr.match(/^ZS_RUNTIME_IMPORT_ERROR (\{[^\r\n]{1,200}\})$/m)?.[1];
  if (marker) {
    try {
      const { stage, reason } = JSON.parse(marker) as { stage?: unknown; reason?: unknown };
      if (typeof stage === "string" && IMPORT_STAGES.includes(stage) && typeof reason === "string" && IMPORT_REASONS.includes(reason)) return `${stage}: ${reason}`;
    } catch {}
  }
  return code === 127 ? "remote-command-unavailable" : code === 255 ? "ssh-failed" : "unclassified-import-failure";
}

export async function syncRuntimeRepo(input: {
  brandId: string;
  mirrorDir: string;
  run(command: string, options: { stdin: Buffer; timeoutMs: number }): Promise<ExecResult>;
  repo?: string;
}): Promise<{ mirrorHead: string; targetHead: string }> {
  if (!/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/.test(input.brandId)) throw new Error("invalid brand id");
  const mirror = path.join(input.mirrorDir, `${input.brandId}.git`);
  const git = async (args: string[], maxBuffer = 1024 * 1024) => execFileAsync("git", ["--git-dir", mirror, "-c", "core.hooksPath=/dev/null", ...args], {
    encoding: "buffer", maxBuffer, timeout: 120_000,
    env: { PATH: process.env.PATH, HOME: process.env.HOME, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null", GIT_TERMINAL_PROMPT: "0" },
  });
  const mirrorHead = (await git(["rev-parse", "--verify", "refs/heads/main"])).stdout.toString().trim();
  if (!SHA.test(mirrorHead)) throw new Error("mirror has no main head");
  const bundle = (await git(["bundle", "create", "-", "refs/heads/main"], MAX_BUNDLE_BYTES)).stdout;
  const repo = input.repo ?? brandPaths(input.brandId).repo;
  const result = await input.run(`python3 -I -c ${shellQuote(RUNTIME_REPO_IMPORT)} ${shellQuote(repo)} ${mirrorHead}`, { stdin: bundle, timeoutMs: 240_000 });
  if (result.code !== 0) throw new Error(`target repo import refused (${importFailure(result.stderr, result.code)}); provider unchanged`);
  const targetHead = (JSON.parse(result.stdout.trim()) as { head?: unknown }).head;
  if (targetHead !== mirrorHead) throw new Error("target repo head differs from mirror");
  return { mirrorHead, targetHead: mirrorHead };
}
