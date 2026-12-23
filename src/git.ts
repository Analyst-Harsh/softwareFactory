import { spawn, spawnSync } from "node:child_process";
import { appendFileSync, copyFileSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";

const MAX_BUFFER = 64 * 1024 * 1024;

// Each command runs in its own process group, so a hard exit (second Ctrl-C) can kill it with all its children.
const live = new Set<number>();
process.on("exit", () => {
  for (const pid of live) {
    try {
      process.kill(-pid, "SIGTERM");
    } catch {}
  }
});

/** bash -lc, stdout+stderr combined (last MAX_BUFFER chars), never rejects. `env` defaults to this process's env. */
export function sh(
  cmd: string,
  cwd: string,
  opts: { env?: Record<string, string> } = {},
): Promise<{ code: number; out: string }> {
  return new Promise((resolvePromise) => {
    let out = "";
    let done = false;
    let pid: number | undefined;
    const finish = (code: number, extra = "") => {
      if (done) return;
      done = true;
      if (pid) live.delete(pid);
      resolvePromise({ code, out: out + extra });
    };
    const append = (chunk: string) => {
      out += chunk;
      if (out.length > MAX_BUFFER) out = out.slice(-MAX_BUFFER);
    };
    try {
      const child = spawn("bash", ["-lc", cmd], { cwd, env: opts.env, detached: true });
      pid = child.pid;
      if (pid) live.add(pid);
      for (const s of [child.stdout, child.stderr]) {
        s?.setEncoding("utf8");
        s?.on("data", append);
      }
      child.on("error", (e) => finish(1, `\n${e.message}`));
      child.on("close", (code) => finish(code ?? 1));
    } catch (e) {
      finish(1, `\n${(e as Error).message}`);
    }
  });
}

function run(args: string[], cwd: string) {
  return spawnSync("git", args, { cwd, encoding: "utf8", maxBuffer: MAX_BUFFER });
}

/** Trimmed stdout; throws Error(stderr) on failure. */
export function git(args: string[], cwd: string): string {
  const r = run(args, cwd);
  if (r.status !== 0)
    throw new Error((r.stderr || r.error?.message || `git ${args.join(" ")} failed`).trim());
  return r.stdout.trim();
}

export function repoRootOf(cwd: string): string | undefined {
  const r = run(["rev-parse", "--show-toplevel"], cwd);
  return r.status === 0 ? r.stdout.trim() : undefined;
}

export function hasCommits(cwd: string): boolean {
  return run(["rev-parse", "--verify", "HEAD"], cwd).status === 0;
}

export function isDirty(cwd: string): boolean {
  return (
    git(["status", "--porcelain", "--", ".", ":!.factory/runs", ":!.factory/worktrees"], cwd) !== ""
  );
}

export function head(cwd: string): string {
  return git(["rev-parse", "HEAD"], cwd);
}

/** Ignore paths in this clone only (git's info/exclude, shared by all worktrees); .gitignore is untouched. */
export function excludeLocally(root: string, paths: string[]): void {
  const file = resolve(root, git(["rev-parse", "--git-path", "info/exclude"], root));
  const have = existsSync(file) ? readFileSync(file, "utf8").split(/\r?\n/) : [];
  const missing = paths.filter((p) => !have.includes(p));
  if (!missing.length) return;
  mkdirSync(dirname(file), { recursive: true });
  const prefix = have.length && have[have.length - 1] !== "" ? "\n" : "";
  appendFileSync(file, `${prefix}${missing.join("\n")}\n`);
}

export function addWorktree(repoRoot: string, path: string, branch: string, ref: string): void {
  git(["worktree", "add", "-b", branch, path, ref], repoRoot);
  copyWorktreeIncludes(repoRoot, path);
}

/**
 * Copy gitignored local files (.env, local config) listed in .worktreeinclude (gitignore syntax) into
 * a new worktree. Same rule as Claude Code: a file must match the list AND be gitignored.
 */
export function copyWorktreeIncludes(from: string, to: string): string[] {
  if (!existsSync(join(from, ".worktreeinclude"))) return [];
  const listed = git(
    ["ls-files", "--others", "--ignored", "--exclude-from=.worktreeinclude"],
    from,
  );
  if (!listed) return [];
  const r = spawnSync("git", ["check-ignore", "--stdin"], {
    cwd: from,
    input: listed,
    encoding: "utf8",
  });
  const files = r.stdout.split("\n").filter(Boolean);
  for (const f of files) {
    mkdirSync(dirname(join(to, f)), { recursive: true });
    copyFileSync(join(from, f), join(to, f));
  }
  return files;
}

export function removeWorktree(repoRoot: string, path: string): void {
  git(["worktree", "remove", "--force", path], repoRoot);
}

export function branchExists(root: string, branch: string): boolean {
  return run(["rev-parse", "--verify", "--quiet", `refs/heads/${branch}`], root).status === 0;
}

/** Is this branch name free, both locally and on origin (as last fetched)? */
export const branchFree = (root: string, branch: string): boolean =>
  !branchExists(root, branch) &&
  run(["rev-parse", "--verify", "--quiet", `refs/remotes/origin/${branch}`], root).status !== 0;

/** True if `ref` is reachable from `of`; false on any error. */
export function isAncestor(root: string, ref: string, of = "HEAD"): boolean {
  return run(["merge-base", "--is-ancestor", ref, of], root).status === 0;
}

/** Where HEAD is, and how many commits it has that the repo's main branch does not. */
export function startPoint(root: string): { branch: string; main?: string; ahead: number } {
  const branch = git(["branch", "--show-current"], root) || "a detached commit";
  const remote = run(["symbolic-ref", "--short", "refs/remotes/origin/HEAD"], root).stdout.trim();
  const main = [remote.replace(/^origin\//, ""), "main", "master"].find(
    (b) => b && branchExists(root, b),
  );
  if (!main || branch === main) return { branch, main, ahead: 0 };
  return { branch, main, ahead: Number(git(["rev-list", "--count", `${main}..HEAD`], root)) };
}

/** Commits on `branch` that HEAD doesn't have; 0 if the branch is missing or on error. */
export function commitsAhead(root: string, branch: string): number {
  const r = run(["rev-list", "--count", `HEAD..${branch}`], root);
  const n = r.status === 0 ? Number.parseInt(r.stdout.trim(), 10) : 0;
  return Number.isNaN(n) ? 0 : n;
}

/** Force-deletes a local branch; throws on failure. */
export function deleteBranch(root: string, branch: string): void {
  git(["branch", "-D", branch], root);
}

/** Local branches factory/<id>-* of a run (e.g. its task branches). */
export function factoryBranches(root: string, id: string): string[] {
  const r = run(["for-each-ref", "--format=%(refname:short)", `refs/heads/factory/${id}-*`], root);
  return r.status === 0 ? r.stdout.split("\n").filter(Boolean) : [];
}

/** Worktree paths of a run (<root>/.factory/worktrees/<id>-*). */
export function factoryWorktrees(root: string, id: string): string[] {
  const r = run(["worktree", "list", "--porcelain"], root);
  if (r.status !== 0) return [];
  const prefix = join(root, ".factory", "worktrees", `${id}-`);
  return r.stdout
    .split("\n")
    .filter((l) => l.startsWith("worktree "))
    .map((l) => l.slice("worktree ".length))
    .filter((p) => p.startsWith(prefix));
}

export function changedFiles(cwd: string, since: string): string[] {
  const tracked = git(["diff", "--name-only", since], cwd);
  const untracked = git(["ls-files", "--others", "--exclude-standard"], cwd);
  return [...new Set(`${tracked}\n${untracked}`.split("\n").filter(Boolean))];
}

export function commitAll(cwd: string, message: string): string {
  git(["add", "-A"], cwd);
  if (run(["diff", "--cached", "--quiet"], cwd).status !== 0) git(["commit", "-m", message], cwd);
  return head(cwd);
}

/** Fingerprint of everything in the working tree that git would commit. Stages it, as commitAll does. */
export function snapshot(cwd: string): string {
  git(["add", "-A"], cwd);
  return git(["write-tree"], cwd);
}

export function resetHard(cwd: string, ref: string): void {
  git(["reset", "--hard", ref], cwd);
  git(["clean", "-fd"], cwd);
}

/** The diff from..HEAD, without the files in `leaveOut` (exact paths). */
export function diff(cwd: string, from: string, leaveOut: string[] = []): string {
  const paths = leaveOut.map((f) => `:(top,exclude,literal)${f}`);
  return git(["diff", `${from}...HEAD`, ...(paths.length ? ["--", ":/", ...paths] : [])], cwd);
}

/** Files changed from..HEAD. A rename counts as both names; -z keeps unusual names as they are. */
export function committedFiles(cwd: string, from: string): string[] {
  const out = git(["diff", "--no-renames", "--name-only", "-z", `${from}...HEAD`], cwd);
  return out.split("\0").filter(Boolean);
}

export function mergeBranch(cwd: string, branch: string): boolean {
  if (run(["merge", "--no-ff", "--no-edit", branch], cwd).status === 0) return true;
  run(["merge", "--abort"], cwd);
  return false;
}
