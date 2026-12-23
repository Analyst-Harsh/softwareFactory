import { execFileSync, spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

const REPO = resolve(import.meta.dirname, "..");
const TSX = join(REPO, "node_modules/tsx/dist/cli.mjs");
const CLI = join(REPO, "src/cli.ts");
const TIMEOUT = 30_000;

type Tokens = {
  inputTokens: number;
  outputTokens: number;
  cacheCreationTokens: number;
  cacheReadTokens: number;
};

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function setup(
  id: string,
  opts: {
    tokens?: Tokens;
    events?: string[];
    costUsd?: number;
    status?: string;
    worktreeRemoved?: boolean;
  } = {},
): { tmp: string; runDir: string } {
  const tmp = mkdtempSync(join(tmpdir(), "factory-cli-"));
  dirs.push(tmp);
  execFileSync("git", ["init", "-q"], { cwd: tmp });
  execFileSync(
    "git",
    ["-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "--allow-empty", "-m", "init"],
    {
      cwd: tmp,
    },
  );
  const runDir = join(tmp, ".factory", "runs", id);
  mkdirSync(runDir, { recursive: true });
  const state: Record<string, unknown> = {
    id,
    workflow: "feature",
    requirement: "req",
    status: opts.status ?? "done",
    createdAt: new Date().toISOString(),
    repoRoot: tmp,
    worktree: join(tmp, ".factory", "worktrees", id),
    branch: `factory/${id}`,
    baseRef: "HEAD",
    phaseIndex: 0,
    sessions: {},
    artifacts: {},
    costUsd: opts.costUsd ?? 2.5,
    commands: {},
    gateDetails: {},
  };
  if (opts.worktreeRemoved !== undefined) state.worktreeRemoved = opts.worktreeRemoved;
  if (opts.tokens) state.tokens = opts.tokens;
  writeFileSync(join(runDir, "state.json"), JSON.stringify(state, null, 2));
  if (opts.events) writeFileSync(join(runDir, "events.jsonl"), `${opts.events.join("\n")}\n`);
  return { tmp, runDir };
}

const GIT_ID = ["-c", "user.name=t", "-c", "user.email=t@t"];

/** Create branch factory/<id>: at HEAD, or `ahead` commits ahead of HEAD (without touching HEAD). */
function makeBranch(tmp: string, id: string, ahead = 0) {
  const git = (...a: string[]) => execFileSync("git", a, { cwd: tmp, encoding: "utf8" }).trim();
  let tip = git("rev-parse", "HEAD");
  const tree = git("rev-parse", "HEAD^{tree}");
  for (let i = 0; i < ahead; i++)
    tip = git(...GIT_ID, "commit-tree", tree, "-p", tip, "-m", `c${i}`);
  git("branch", `factory/${id}`, tip);
}

const branchExists = (tmp: string, id: string) =>
  spawnSync("git", ["rev-parse", "--verify", "-q", `refs/heads/factory/${id}`], { cwd: tmp })
    .status === 0;
const recordExists = (tmp: string, id: string) => existsSync(join(tmp, ".factory", "runs", id));

function cli(tmp: string, sub: string, ...args: string[]) {
  const r = spawnSync(process.execPath, [TSX, CLI, sub, ...args], {
    cwd: tmp,
    encoding: "utf8",
  });
  return { stdout: r.stdout, stderr: r.stderr, status: r.status };
}

const rows = (out: string) => out.split("\n").map((l) => l.trim().split(/\s+/).filter(Boolean));
const line = (id: string, type: string, agent: string | undefined, data: Record<string, unknown>) =>
  JSON.stringify({ ts: new Date().toISOString(), runId: id, phase: "p", agent, type, data });
const tk = (i: number, o: number): Tokens => ({
  inputTokens: i,
  outputTokens: o,
  cacheCreationTokens: 0,
  cacheReadTokens: 0,
});
const end = (id: string, agent: string, t: Tokens | undefined, cost: number) =>
  line(id, "agent_end", agent, { ok: true, costUsd: cost, ...(t ? { tokens: t } : {}) });

describe("factory status CLI", () => {
  it(
    "AC-8: listing has tokens column after cost, compact total, no breakdown",
    () => {
      const id = "r1";
      const { tmp } = setup(id, { tokens: tk(1_000_000, 234_567) });
      const r = cli(tmp, "status");
      expect(r.status).toBe(0);
      const all = rows(r.stdout);
      const header = all.find((c) => c[0] === "id");
      expect(header).toBeDefined();
      const ci = (header as string[]).indexOf("cost");
      expect(ci).toBeGreaterThan(-1);
      expect((header as string[])[ci + 1]).toBe("tokens");
      expect((header as string[])[ci + 2]).toBe("note");
      const row = all.find((c) => c[0] === id);
      expect(row).toContain("1.2M");
      expect(r.stdout).not.toMatch(/tokens in/);
      expect(r.stdout).not.toMatch(/No agent events/);
    },
    TIMEOUT,
  );

  it(
    "AC-9: status <id> prints run row then per-agent breakdown with total",
    () => {
      const id = "r2";
      const { tmp } = setup(id, {
        tokens: tk(600, 150),
        events: [
          line(id, "run_start", undefined, {}),
          line(id, "phase_start", undefined, {}),
          end(id, "planner", tk(100, 50), 0.5),
          end(id, "builder", tk(200, 80), 1.25),
          end(id, "builder", tk(300, 20), 0.75),
        ],
      });
      const r = cli(tmp, "status", id);
      expect(r.status).toBe(0);
      expect(r.stderr).not.toMatch(/warning/);
      const all = rows(r.stdout);
      const iRun = all.findIndex((c) => c[0] === id);
      const iHead = all.findIndex(
        (c) => c.join(" ") === "agent model runs tokens in tokens out cost",
      );
      const iPlanner = all.findIndex((c) => c.join(" ") === "planner — 1 100 50 $0.50");
      const iBuilder = all.findIndex((c) => c.join(" ") === "builder — 2 500 100 $2.00");
      const iTotal = all.findIndex((c) => c.join(" ") === "total 3 600 150 $2.50");
      expect(iRun).toBeGreaterThan(-1);
      expect(iHead).toBeGreaterThan(iRun);
      expect(iPlanner).toBeGreaterThan(iHead);
      expect(iBuilder).toBeGreaterThan(iPlanner);
      expect(iTotal).toBeGreaterThan(iBuilder);
    },
    TIMEOUT,
  );

  it(
    "AC-11: legacy run without tokens shows — and zero-token breakdown row",
    () => {
      const id = "r3";
      const { tmp } = setup(id, { events: [end(id, "planner", undefined, 0.4)] });
      const listing = cli(tmp, "status");
      expect(listing.status).toBe(0);
      expect(rows(listing.stdout).find((c) => c[0] === id)).toContain("—");
      const r = cli(tmp, "status", id);
      expect(r.status).toBe(0);
      expect(rows(r.stdout).some((c) => c.join(" ") === "planner — 1 0 0 $0.40")).toBe(true);
    },
    TIMEOUT,
  );

  it(
    "AC-12: malformed lines and agent_end without agent are skipped with a warning",
    () => {
      const id = "r4";
      const { tmp } = setup(id, {
        events: [
          line(id, "run_start", undefined, {}),
          end(id, "planner", tk(100, 50), 0.5),
          "{not json",
          line(id, "agent_end", undefined, { ok: true, costUsd: 1, tokens: tk(5, 5) }),
          end(id, "builder", tk(200, 80), 1.25),
        ],
      });
      const r = cli(tmp, "status", id);
      expect(r.status).toBe(0);
      expect(r.stderr).toContain("skipped 2");
      const all = rows(r.stdout).map((c) => c.join(" "));
      expect(all).toContain("planner — 1 100 50 $0.50");
      expect(all).toContain("builder — 1 200 80 $1.25");
      expect(all).toContain("total 2 300 130 $1.75");
    },
    TIMEOUT,
  );

  it(
    "AC-12: missing events.jsonl prints run row then the no-events message",
    () => {
      const id = "r5";
      const { tmp } = setup(id);
      const r = cli(tmp, "status", id);
      expect(r.status).toBe(0);
      const iRun = r.stdout.indexOf(id);
      const iMsg = r.stdout.indexOf(`No agent events recorded for run ${id}.`);
      expect(iRun).toBeGreaterThan(-1);
      expect(iMsg).toBeGreaterThan(iRun);
    },
    TIMEOUT,
  );

  it(
    "AC-12: events.jsonl with only non-agent_end events prints the no-events message",
    () => {
      const id = "r6";
      const { tmp } = setup(id, {
        events: [line(id, "run_start", undefined, {}), line(id, "phase_start", "planner", {})],
      });
      const r = cli(tmp, "status", id);
      expect(r.status).toBe(0);
      expect(r.stdout).toContain(`No agent events recorded for run ${id}.`);
    },
    TIMEOUT,
  );

  it(
    "NFR: status <id> is read-only",
    () => {
      const id = "r7";
      const { tmp, runDir } = setup(id, {
        tokens: tk(600, 150),
        events: [end(id, "planner", tk(100, 50), 0.5), "garbage"],
      });
      const snap = () => ({
        files: readdirSync(runDir, { recursive: true }).map(String).sort(),
        state: readFileSync(join(runDir, "state.json"), "utf8"),
        events: readFileSync(join(runDir, "events.jsonl"), "utf8"),
      });
      const before = snap();
      const r = cli(tmp, "status", id);
      expect(r.status).toBe(0);
      expect(snap()).toEqual(before);
    },
    TIMEOUT,
  );
});

describe("factory status worktree column", () => {
  it(
    "AC-5: worktreeRemoved run shows (removed) and not the worktree path",
    () => {
      const id = "w1";
      const { tmp } = setup(id, { worktreeRemoved: true });
      const r = cli(tmp, "status");
      expect(r.status).toBe(0);
      const row = r.stdout.split("\n").find((l) => l.includes(id));
      expect(row).toBeDefined();
      expect(row).toContain("(removed)");
      expect(r.stdout).not.toContain(join(".factory", "worktrees", id));
    },
    TIMEOUT,
  );
});

describe("factory clean CLI", () => {
  const lineWith = (out: string, ...words: string[]) =>
    out.split("\n").find((l) => words.every((w) => l.includes(w)));

  it(
    "AC-19a: no runs prints Nothing to clean. and exits 0",
    () => {
      const { tmp } = setup("x1");
      rmSync(join(tmp, ".factory", "runs"), { recursive: true, force: true });
      const r = cli(tmp, "clean");
      expect(r.status).toBe(0);
      expect(r.stdout).toContain("Nothing to clean.");
    },
    TIMEOUT,
  );

  it(
    "AC-19b: merged failed run has branch and record removed",
    () => {
      const id = "c1";
      const { tmp } = setup(id, { status: "failed" });
      makeBranch(tmp, id);
      const r = cli(tmp, "clean");
      expect(r.status).toBe(0);
      expect(lineWith(r.stdout, id, "removed", "branch", "record")).toBeDefined();
      expect(branchExists(tmp, id)).toBe(false);
      expect(recordExists(tmp, id)).toBe(false);
    },
    TIMEOUT,
  );

  it(
    "AC-11: unmerged failed run is skipped without a TTY and kept",
    () => {
      const id = "c2";
      const { tmp } = setup(id, { status: "failed" });
      makeBranch(tmp, id, 1);
      const r = cli(tmp, "clean");
      expect(r.status).toBe(0);
      expect(lineWith(r.stdout, id, "skipped", "unmerged")).toBeDefined();
      expect(branchExists(tmp, id)).toBe(true);
      expect(recordExists(tmp, id)).toBe(true);
    },
    TIMEOUT,
  );

  it(
    "AC-13: clean --yes removes an unmerged failed run",
    () => {
      const id = "c3";
      const { tmp } = setup(id, { status: "failed" });
      makeBranch(tmp, id, 1);
      const r = cli(tmp, "clean", "--yes");
      expect(r.status).toBe(0);
      expect(branchExists(tmp, id)).toBe(false);
      expect(recordExists(tmp, id)).toBe(false);
    },
    TIMEOUT,
  );

  it(
    "AC-16: clean <id> on a paused run fails and mentions --all",
    () => {
      const id = "c4";
      const { tmp } = setup(id, { status: "paused" });
      makeBranch(tmp, id);
      const r = cli(tmp, "clean", id);
      expect(r.status).not.toBe(0);
      expect(r.stderr).toContain("--all");
      expect(recordExists(tmp, id)).toBe(true);
    },
    TIMEOUT,
  );

  it(
    "AC-17: clean with an unknown id fails with an error on stderr",
    () => {
      const { tmp } = setup("c5", { status: "failed" });
      const r = cli(tmp, "clean", "ffffff");
      expect(r.status).not.toBe(0);
      expect(r.stderr).toContain("ffffff");
    },
    TIMEOUT,
  );

  it(
    "AC-9: clean without id skips a paused run with a use --all hint and keeps it",
    () => {
      const id = "c6";
      const { tmp } = setup(id, { status: "paused" });
      makeBranch(tmp, id);
      const r = cli(tmp, "clean");
      expect(r.status).toBe(0);
      expect(lineWith(r.stdout, id, "skipped", "use --all")).toBeDefined();
      expect(recordExists(tmp, id)).toBe(true);
      expect(branchExists(tmp, id)).toBe(true);
    },
    TIMEOUT,
  );
});
