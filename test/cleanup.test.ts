import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { cleanRuns } from "../src/cleanup.js";
import { saveState } from "../src/state.js";
import type { RunState, RunStatus } from "../src/types.js";

const git = (cwd: string, ...args: string[]) =>
  execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function makeRepo(): string {
  const repo = realpathSync(mkdtempSync(join(tmpdir(), "factory-clean-")));
  dirs.push(repo);
  git(repo, "init", "-q", "-b", "main");
  git(repo, "config", "user.email", "t@example.com");
  git(repo, "config", "user.name", "Test");
  git(repo, "config", "commit.gpgsign", "false");
  writeFileSync(join(repo, ".gitignore"), ".factory/runs/\n.factory/worktrees/\n");
  git(repo, "add", ".");
  git(repo, "commit", "-q", "-m", "init");
  return repo;
}

interface RunOpts {
  ahead?: boolean | number;
  dirty?: boolean;
  worktree?: boolean;
  branch?: boolean;
  taskLeftover?: boolean;
}

function makeRun(repo: string, id: string, status: RunStatus, opts: RunOpts = {}): RunState {
  const { ahead, dirty, worktree = true, branch = true, taskLeftover } = opts;
  const wt = join(repo, ".factory", "worktrees", id);
  const br = `factory/${id}`;
  const baseRef = git(repo, "rev-parse", "main");
  git(repo, "worktree", "add", "-q", "-b", br, wt, "HEAD");
  const commits = ahead === true ? 1 : ahead || 0;
  for (let i = 0; i < commits; i++) {
    writeFileSync(join(wt, `work-${id}-${i}.txt`), `x${i}`);
    git(wt, "add", ".");
    git(wt, "commit", "-q", "-m", `work ${i}`);
  }
  if (dirty) writeFileSync(join(wt, "dirty.txt"), "wip");
  if (taskLeftover) {
    git(
      repo,
      "worktree",
      "add",
      "-q",
      "-b",
      `${br}-t2`,
      join(repo, ".factory", "worktrees", `${id}-t2`),
      "HEAD",
    );
  }
  if (worktree === false || branch === false) {
    git(repo, "worktree", "remove", "--force", wt);
    if (branch === false) git(repo, "branch", "-D", br);
  }
  const state: RunState = {
    id,
    workflow: "feature",
    requirement: "r",
    status,
    createdAt: new Date().toISOString(),
    repoRoot: repo,
    worktree: wt,
    branch: br,
    baseRef,
    phaseIndex: 0,
    sessions: {},
    artifacts: {},
    costUsd: 0,
    commands: {},
    gateDetails: {},
  };
  saveState(state);
  return state;
}

const merge = (repo: string, id: string) =>
  git(repo, "merge", "--no-ff", "--no-edit", `factory/${id}`);

const branchExists = (repo: string, b: string) => {
  try {
    git(repo, "rev-parse", "--verify", `refs/heads/${b}`);
    return true;
  } catch {
    return false;
  }
};
const worktreeListed = (repo: string, path: string) =>
  git(repo, "worktree", "list", "--porcelain").includes(path);
const recordExists = (repo: string, id: string) => existsSync(join(repo, ".factory", "runs", id));

function untouched(repo: string, s: RunState) {
  expect(existsSync(s.worktree)).toBe(true);
  expect(worktreeListed(repo, s.worktree)).toBe(true);
  expect(branchExists(repo, s.branch)).toBe(true);
  expect(recordExists(repo, s.id)).toBe(true);
}

function fakeConfirm(answer: boolean) {
  const questions: string[] = [];
  return {
    questions,
    confirm: async (q: string) => {
      questions.push(q);
      return answer;
    },
  };
}

describe("cleanRuns", () => {
  it("resolves to [] on a repo with no runs", async () => {
    const repo = makeRepo();
    expect(await cleanRuns(repo, {})).toEqual([]);
  });

  it("AC-6: removes a failed run with no commits ahead and a clean worktree", async () => {
    const repo = makeRepo();
    const s = makeRun(repo, "aaa111", "failed");
    const res = await cleanRuns(repo, {});
    expect(res).toHaveLength(1);
    expect(res[0]).toMatchObject({ id: "aaa111", action: "removed" });
    const parts = (res[0] as { parts: string[] }).parts;
    expect(parts).toEqual(expect.arrayContaining(["worktree", "branch", "record"]));
    expect(existsSync(s.worktree)).toBe(false);
    expect(worktreeListed(repo, s.worktree)).toBe(false);
    expect(branchExists(repo, s.branch)).toBe(false);
    expect(recordExists(repo, s.id)).toBe(false);
  });

  it("AC-7: removes a done run merged into main (worktree present)", async () => {
    const repo = makeRepo();
    const s = makeRun(repo, "bbb222", "done", { ahead: true });
    merge(repo, "bbb222");
    const res = await cleanRuns(repo, {});
    expect(res[0]).toMatchObject({ id: "bbb222", action: "removed" });
    expect(existsSync(s.worktree)).toBe(false);
    expect(branchExists(repo, s.branch)).toBe(false);
    expect(recordExists(repo, s.id)).toBe(false);
  });

  it("AC-7: removes a failed merged run whose worktree was already removed", async () => {
    const repo = makeRepo();
    const s = makeRun(repo, "bbb333", "failed", { ahead: true });
    merge(repo, "bbb333");
    git(repo, "worktree", "remove", "--force", s.worktree);
    const res = await cleanRuns(repo, {});
    expect(res[0]).toMatchObject({ id: "bbb333", action: "removed" });
    expect(branchExists(repo, s.branch)).toBe(false);
    expect(recordExists(repo, s.id)).toBe(false);
  });

  it("AC-8: keeps a done run with commits ahead (not merged), even with yes", async () => {
    const repo = makeRepo();
    const s = makeRun(repo, "ccc111", "done", { ahead: true });
    const res = await cleanRuns(repo, {});
    expect(res).toEqual([
      expect.objectContaining({ id: "ccc111", action: "skipped", reason: "not merged" }),
    ]);
    untouched(repo, s);
    const res2 = await cleanRuns(repo, { yes: true });
    expect(res2).toEqual([
      expect.objectContaining({ id: "ccc111", action: "skipped", reason: "not merged" }),
    ]);
    untouched(repo, s);
  });

  it("AC-9: keeps paused and running runs without --all, even when merged", async () => {
    const repo = makeRepo();
    const p = makeRun(repo, "ddd111", "paused", { ahead: true });
    merge(repo, "ddd111");
    const r = makeRun(repo, "ddd222", "running", { ahead: true });
    merge(repo, "ddd222");
    const res = await cleanRuns(repo, {});
    expect(res).toHaveLength(2);
    for (const x of res) expect(x).toMatchObject({ action: "skipped", reason: "use --all" });
    untouched(repo, p);
    untouched(repo, r);
  });

  it("AC-10: with --all removes a merged paused run", async () => {
    const repo = makeRepo();
    const s = makeRun(repo, "eee111", "paused", { ahead: true });
    merge(repo, "eee111");
    const res = await cleanRuns(repo, { all: true });
    expect(res[0]).toMatchObject({ id: "eee111", action: "removed" });
    expect(branchExists(repo, s.branch)).toBe(false);
    expect(recordExists(repo, s.id)).toBe(false);
  });

  it("AC-10: with --all skips a running run with commits ahead as unmerged", async () => {
    const repo = makeRepo();
    const s = makeRun(repo, "eee222", "running", { ahead: true });
    const res = await cleanRuns(repo, { all: true });
    expect(res).toEqual([
      expect.objectContaining({ id: "eee222", action: "skipped", reason: "unmerged" }),
    ]);
    untouched(repo, s);
  });

  it("AC-11: skips a failed run with commits ahead when there is no confirm", async () => {
    const repo = makeRepo();
    const s = makeRun(repo, "fff111", "failed", { ahead: 2 });
    const res = await cleanRuns(repo, {});
    expect(res).toEqual([
      expect.objectContaining({
        id: "fff111",
        action: "skipped",
        reason: "unmerged",
        ahead: 2,
      }),
    ]);
    untouched(repo, s);
  });

  it("AC-12: asks before deleting unmerged work; declined keeps it, accepted removes it", async () => {
    const repo = makeRepo();
    const s = makeRun(repo, "111aaa", "failed", { ahead: 2 });
    const no = fakeConfirm(false);
    const res = await cleanRuns(repo, { confirm: no.confirm });
    expect(res[0]).toMatchObject({ id: "111aaa", action: "skipped", reason: "declined" });
    untouched(repo, s);
    expect(no.questions).toHaveLength(1);
    expect(no.questions[0]).toContain("factory/111aaa");
    expect(no.questions[0]).toContain("2 unmerged commit");

    const yes = fakeConfirm(true);
    const res2 = await cleanRuns(repo, { confirm: yes.confirm });
    expect(res2[0]).toMatchObject({ id: "111aaa", action: "removed" });
    expect(yes.questions[0]).toContain("factory/111aaa");
    expect(yes.questions[0]).toContain("2 unmerged commit");
    expect(branchExists(repo, s.branch)).toBe(false);
    expect(existsSync(s.worktree)).toBe(false);
    expect(recordExists(repo, s.id)).toBe(false);
  });

  it("AC-13: yes removes a failed run with commits ahead without asking", async () => {
    const repo = makeRepo();
    const s = makeRun(repo, "222bbb", "failed", { ahead: true });
    const c = fakeConfirm(false);
    const res = await cleanRuns(repo, { yes: true, confirm: c.confirm });
    expect(res[0]).toMatchObject({ id: "222bbb", action: "removed" });
    expect(c.questions).toEqual([]);
    expect(branchExists(repo, s.branch)).toBe(false);
    expect(recordExists(repo, s.id)).toBe(false);
  });

  it("AC-14: a dirty worktree with no commits ahead counts as unmerged work", async () => {
    const repo = makeRepo();
    const s = makeRun(repo, "333ccc", "failed", { dirty: true });
    const res = await cleanRuns(repo, {});
    expect(res[0]).toMatchObject({ id: "333ccc", action: "skipped", reason: "unmerged" });
    untouched(repo, s);

    const c = fakeConfirm(false);
    await cleanRuns(repo, { confirm: c.confirm });
    expect(c.questions).toHaveLength(1);
    expect(c.questions[0]).toContain("uncommitted changes");
    untouched(repo, s);

    const res3 = await cleanRuns(repo, { yes: true });
    expect(res3[0]).toMatchObject({ id: "333ccc", action: "removed" });
    expect(existsSync(s.worktree)).toBe(false);
    expect(branchExists(repo, s.branch)).toBe(false);
    expect(recordExists(repo, s.id)).toBe(false);
  });

  it("AC-15: an explicit id (unmerged done run) cleans only that run, and asks/needs yes", async () => {
    const repo = makeRepo();
    const a = makeRun(repo, "444aaa", "done", { ahead: true });
    const b = makeRun(repo, "444bbb", "failed");
    const res = await cleanRuns(repo, { id: "444aaa" });
    expect(res).toEqual([
      expect.objectContaining({ id: "444aaa", action: "skipped", reason: "unmerged" }),
    ]);
    untouched(repo, a);
    untouched(repo, b);

    const res2 = await cleanRuns(repo, { id: "444aaa", yes: true });
    expect(res2).toHaveLength(1);
    expect(res2[0]).toMatchObject({ id: "444aaa", action: "removed" });
    expect(branchExists(repo, a.branch)).toBe(false);
    expect(recordExists(repo, a.id)).toBe(false);
    untouched(repo, b);
  });

  it("AC-16: a paused id without --all rejects mentioning --all; with all it proceeds", async () => {
    const repo = makeRepo();
    const s = makeRun(repo, "555aaa", "paused");
    await expect(cleanRuns(repo, { id: "555aaa" })).rejects.toThrow(/--all/);
    untouched(repo, s);
    const res = await cleanRuns(repo, { id: "555aaa", all: true });
    expect(res[0]).toMatchObject({ id: "555aaa", action: "removed" });
    expect(recordExists(repo, s.id)).toBe(false);
  });

  it("AC-17: an unknown id rejects", async () => {
    const repo = makeRepo();
    makeRun(repo, "666aaa", "failed");
    await expect(cleanRuns(repo, { id: "ffffff" })).rejects.toThrow();
  });

  it("AC-18: removes task leftover worktrees and branches", async () => {
    const repo = makeRepo();
    const s = makeRun(repo, "777aaa", "failed", { taskLeftover: true });
    const t2 = join(repo, ".factory", "worktrees", "777aaa-t2");
    expect(existsSync(t2)).toBe(true);
    const res = await cleanRuns(repo, {});
    expect(res[0]).toMatchObject({ id: "777aaa", action: "removed" });
    expect((res[0] as { parts: string[] }).parts).toContain("task leftovers");
    expect(existsSync(t2)).toBe(false);
    expect(worktreeListed(repo, t2)).toBe(false);
    expect(branchExists(repo, "factory/777aaa-t2")).toBe(false);
    expect(branchExists(repo, s.branch)).toBe(false);
    expect(recordExists(repo, s.id)).toBe(false);
  });

  it("AC-18: a failed run whose worktree and branch are already gone only loses its record", async () => {
    const repo = makeRepo();
    const s = makeRun(repo, "888aaa", "failed", { worktree: false, branch: false });
    const res = await cleanRuns(repo, {});
    expect(res).toEqual([{ id: "888aaa", status: "failed", action: "removed", parts: ["record"] }]);
    expect(recordExists(repo, s.id)).toBe(false);
  });

  it("leaves unrelated branches and other runs' branches untouched", async () => {
    const repo = makeRepo();
    git(repo, "branch", "feature/x");
    const keep = makeRun(repo, "999aaa", "paused");
    const gone = makeRun(repo, "999bbb", "failed");
    const res = await cleanRuns(repo, { id: "999bbb" });
    expect(res).toHaveLength(1);
    expect(res[0]).toMatchObject({ id: "999bbb", action: "removed" });
    expect(branchExists(repo, gone.branch)).toBe(false);
    expect(branchExists(repo, "feature/x")).toBe(true);
    untouched(repo, keep);
  });
});
