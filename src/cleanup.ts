import { existsSync, rmSync } from "node:fs";
import { join, resolve, sep } from "node:path";
import {
  branchExists,
  commitsAhead,
  deleteBranch,
  factoryBranches,
  factoryWorktrees,
  git,
  isAncestor,
  isDirty,
  removeWorktree,
} from "./git.js";
import { listRuns, loadState, runDir } from "./state.js";
import type { RunState, RunStatus } from "./types.js";

export type Part = "worktree" | "branch" | "task leftovers" | "record";
export type CleanResult =
  | { id: string; status: RunStatus; action: "removed"; parts: Part[] }
  | {
      id: string;
      status: RunStatus;
      action: "skipped";
      reason: "use --all" | "not merged" | "unmerged" | "declined";
      ahead?: number;
      dirty?: boolean;
    }
  | { id: string; status: RunStatus; action: "failed"; parts: Part[]; error: string };

const message = (e: unknown) => (e instanceof Error ? e.message : String(e));

/** Removes a finished run's worktree (keeps the branch). Never throws, never saves state. */
export function releaseWorktree(state: RunState): void {
  try {
    if (!existsSync(state.worktree)) {
      state.worktreeRemoved = true;
      return;
    }
    if (isDirty(state.worktree)) {
      state.note = "worktree kept: it has uncommitted changes";
      return;
    }
    removeWorktree(state.repoRoot, state.worktree);
    state.worktreeRemoved = true;
  } catch (e) {
    state.note = `worktree kept: ${message(e)}`;
  }
}

function pruneQuietly(root: string): void {
  try {
    git(["worktree", "prune"], root);
  } catch {
    // best effort
  }
}

function isRegistered(root: string, path: string): boolean {
  try {
    return git(["worktree", "list", "--porcelain"], root).split("\n").includes(`worktree ${path}`);
  } catch {
    return false;
  }
}

function removeRun(root: string, s: RunState): CleanResult {
  const parts: Part[] = [];
  let error: string | undefined;
  const step = (fn: () => void) => {
    try {
      fn();
    } catch (e) {
      error ??= message(e);
    }
  };

  step(() => {
    let any = false;
    for (const p of factoryWorktrees(root, s.id)) {
      removeWorktree(root, p);
      any = true;
    }
    for (const b of factoryBranches(root, s.id)) {
      deleteBranch(root, b);
      any = true;
    }
    if (any) parts.push("task leftovers");
  });

  step(() => {
    const existed = existsSync(s.worktree) || isRegistered(root, s.worktree);
    if (!existed) return;
    try {
      removeWorktree(root, s.worktree);
    } catch {
      pruneQuietly(root);
    }
    const inside = resolve(s.worktree).startsWith(join(root, ".factory", "worktrees") + sep);
    if (existsSync(s.worktree) && inside) rmSync(s.worktree, { recursive: true, force: true });
    parts.push("worktree");
  });

  step(() => {
    if (!branchExists(root, s.branch)) return;
    deleteBranch(root, s.branch);
    parts.push("branch");
  });

  step(() => {
    const dir = runDir(root, s.id);
    if (!existsSync(dir)) return;
    rmSync(dir, { recursive: true, force: true });
    parts.push("record");
  });

  pruneQuietly(root);
  return error === undefined
    ? { id: s.id, status: s.status, action: "removed", parts }
    : { id: s.id, status: s.status, action: "failed", parts, error };
}

export async function cleanRuns(
  root: string,
  opts: {
    id?: string;
    all?: boolean;
    yes?: boolean;
    confirm?: (question: string) => Promise<boolean>;
  },
): Promise<CleanResult[]> {
  const merged = (s: RunState) => !branchExists(root, s.branch) || isAncestor(root, s.branch);
  const live = (s: RunState) => s.status === "paused" || s.status === "running";

  const picked: RunState[] = [];
  const results = new Map<string, CleanResult>();
  let runs: RunState[];

  if (opts.id) {
    let s: RunState;
    try {
      s = loadState(root, opts.id);
    } catch {
      throw new Error(`No run ${opts.id}.`);
    }
    if (live(s) && !opts.all) throw new Error(`Run ${s.id} is ${s.status}: use --all to clean it.`);
    runs = [s];
    picked.push(s);
  } else {
    runs = listRuns(root);
    for (const s of runs) {
      if (live(s) && !opts.all) {
        results.set(s.id, { id: s.id, status: s.status, action: "skipped", reason: "use --all" });
      } else if (s.status === "failed" || live(s)) {
        picked.push(s);
      } else if (merged(s)) {
        picked.push(s);
      } else {
        results.set(s.id, { id: s.id, status: s.status, action: "skipped", reason: "not merged" });
      }
    }
  }

  for (const s of picked) {
    const ahead = [s.branch, ...factoryBranches(root, s.id)]
      .filter((b) => branchExists(root, b))
      .reduce((n, b) => n + commitsAhead(root, b), 0);
    let dirty: boolean;
    try {
      dirty = [s.worktree, ...factoryWorktrees(root, s.id)].some(
        (w) => existsSync(w) && isDirty(w),
      );
    } catch {
      dirty = true;
    }
    if (ahead > 0 || dirty) {
      if (!opts.yes) {
        if (!opts.confirm) {
          results.set(s.id, {
            id: s.id,
            status: s.status,
            action: "skipped",
            reason: "unmerged",
            ahead,
            dirty,
          });
          continue;
        }
        const q = `Delete ${s.branch} (${ahead} unmerged commit(s)${dirty ? ", uncommitted changes" : ""})? [y/N]`;
        if (!(await opts.confirm(q))) {
          results.set(s.id, {
            id: s.id,
            status: s.status,
            action: "skipped",
            reason: "declined",
            ahead,
            dirty,
          });
          continue;
        }
      }
    }
    results.set(s.id, removeRun(root, s));
  }

  return runs.map((s) => results.get(s.id) as CleanResult);
}
