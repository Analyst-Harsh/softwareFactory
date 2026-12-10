import { spawnSync } from "node:child_process";

const MAX_BUFFER = 64 * 1024 * 1024;

/** bash -lc, stdout+stderr combined, never throws. */
export function sh(cmd: string, cwd: string, timeoutMs?: number): { code: number; out: string } {
  const r = spawnSync("bash", ["-lc", cmd], {
    cwd,
    encoding: "utf8",
    timeout: timeoutMs,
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

export function addWorktree(repoRoot: string, path: string, branch: string, ref: string): void {
  git(["worktree", "add", "-b", branch, path, ref], repoRoot);
}

export function removeWorktree(repoRoot: string, path: string): void {
  git(["worktree", "remove", "--force", path], repoRoot);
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
