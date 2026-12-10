import { spawnSync } from "node:child_process";
import { appendFileSync, copyFileSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";

const MAX_BUFFER = 64 * 1024 * 1024;

/** bash -lc, stdout+stderr combined, never throws. `env` defaults to this process's env. */
export function sh(
  cmd: string,
  cwd: string,
  opts: { timeoutMs?: number; env?: Record<string, string> } = {},
): { code: number; out: string } {
  const r = spawnSync("bash", ["-lc", cmd], {
    cwd,
    env: opts.env,
    encoding: "utf8",
    timeout: opts.timeoutMs,
    maxBuffer: MAX_BUFFER,
  });
  const out = `${r.stdout ?? ""}${r.stderr ?? ""}${r.error ? `\n${r.error.message}` : ""}`;
  return { code: r.status ?? 1, out };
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

/** True if `ref` is reachable from `of`; false on any error. */
export function isAncestor(root: string, ref: string, of = "HEAD"): boolean {
  return run(["merge-base", "--is-ancestor", ref, of], root).status === 0;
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

export function resetHard(cwd: string, ref: string): void {
  git(["reset", "--hard", ref], cwd);
  git(["clean", "-fd"], cwd);
}

export function diff(cwd: string, from: string, to = "HEAD"): string {
  return git(["diff", `${from}...${to}`], cwd);
}

export function mergeBranch(cwd: string, branch: string): boolean {
  if (run(["merge", "--no-ff", "--no-edit", branch], cwd).status === 0) return true;
  run(["merge", "--abort"], cwd);
  return false;
}
