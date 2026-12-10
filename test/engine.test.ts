import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { AgentResult, RunAgent, RunAgentOptions } from "../src/agent.js";
import { resumeRun, startRun, topoSort } from "../src/engine.js";
import { loadState, readArtifact, saveState } from "../src/state.js";
import type {
  FactoryEvent,
  GateDecision,
  GateRequest,
  HumanIO,
  PlanOutput,
  Task,
  Verdict,
} from "../src/types.js";
import { headerStats, initialState, reduce } from "../src/ui/model.js";

const AGENTS = [
  "requirements",
  "architect",
  "planner",
  "reviewer-a",
  "reviewer-b",
  "test-builder",
  "backend-builder",
  "code-reviewer",
];

const WORKFLOWS: Record<string, string> = {
  feature: `
budgetUsd: 100
commands: { build: "true", test: "true" }
phases:
  - { id: clarify, type: agent, agent: requirements, output: requirements.md, interactive: true }
  - { id: overview, type: agent, agent: architect, output: overview.md, inputs: [requirements.md] }
  - { id: approve-overview, type: gate, show: overview.md }
  - { id: plan, type: egm, elephant: planner, goldfish: [reviewer-a, reviewer-b], maxRounds: 3 }
  - { id: approve-plan, type: gate, show: plan.md }
  - { id: build, type: implement, builders: [test-builder, backend-builder], reviewers: [code-reviewer], maxRetries: 2 }
`,
  plan: `
phases:
  - { id: plan, type: egm, elephant: planner, goldfish: [reviewer-a, reviewer-b], maxRounds: 3 }
  - { id: approve-plan, type: gate, show: plan.md }
`,
  overview: `
phases:
  - { id: overview, type: agent, agent: architect, output: overview.md }
  - { id: approve-overview, type: gate, show: overview.md }
`,
  twoagents: `
phases:
  - { id: reqs, type: agent, agent: requirements, output: requirements.md }
  - { id: overview, type: agent, agent: architect, output: overview.md }
`,
  build: `
phases:
  - { id: plan, type: egm, elephant: planner, goldfish: [reviewer-a] }
  - { id: build, type: implement, builders: [test-builder, backend-builder], maxRetries: 2 }
`,
  parallel: `
phases:
  - { id: plan, type: egm, elephant: planner, goldfish: [reviewer-a] }
  - { id: build, type: implement, builders: [test-builder, backend-builder], parallel: true }
`,
};

const TASKS: Task[] = [
  {
    id: "t1",
    title: "acceptance tests",
    agent: "test-builder",
    deps: [],
    files: ["test/app.test.js"],
    description: "",
    acceptance: [],
  },
  {
    id: "t2",
    title: "app",
    agent: "backend-builder",
    deps: ["t1"],
    files: ["src/app.js"],
    description: "",
    acceptance: [],
  },
  {
    id: "t3",
    title: "util",
    agent: "backend-builder",
    deps: ["t2"],
    files: ["src/util.js"],
    description: "",
    acceptance: [],
  },
];

const tmps: string[] = [];
afterEach(() => {
  for (const d of tmps.splice(0)) rmSync(d, { recursive: true, force: true });
});

const sh = (cwd: string, ...args: string[]) =>
  execFileSync("git", args, { cwd, encoding: "utf8", stdio: "pipe" }).trim();

function makeRepo(): string {
  const dir = mkdtempSync(join(tmpdir(), "factory-engine-"));
  tmps.push(dir);
  sh(dir, "init", "-q", "-b", "main");
  sh(dir, "config", "user.email", "t@example.com");
  sh(dir, "config", "user.name", "Test");
  sh(dir, "config", "commit.gpgsign", "false");
  mkdirSync(join(dir, ".claude", "agents"), { recursive: true });
  mkdirSync(join(dir, ".factory", "workflows"), { recursive: true });
  for (const a of AGENTS)
    writeFileSync(
      join(dir, ".claude", "agents", `${a}.md`),
      `---\nname: ${a}\ntools: Read, Write\n---\nYou are ${a}.\n`,
    );
  for (const [n, y] of Object.entries(WORKFLOWS))
    writeFileSync(join(dir, ".factory", "workflows", `${n}.yaml`), y);
  writeFileSync(join(dir, ".gitignore"), ".factory/runs/\n.factory/worktrees/\n");
  writeFileSync(join(dir, "README.md"), "hello\n");
  sh(dir, "add", "-A");
  sh(dir, "commit", "-q", "-m", "init");
  return dir;
}

function write(cwd: string, rel: string, content: string) {
  mkdirSync(dirname(join(cwd, rel)), { recursive: true });
  writeFileSync(join(cwd, rel), content);
}

type Handler = (o: RunAgentOptions, n: number) => Partial<AgentResult> | undefined;

/** Scripted fake: per-agent handler; default handlers produce valid outputs. */
function fakeAgent(overrides: Record<string, Handler> = {}) {
  const calls: (RunAgentOptions & { n: number })[] = [];
  const counts: Record<string, number> = {};
  const pass: Verdict = { verdict: "pass", findings: [] };
  const plan: PlanOutput = {
    summary: "plan summary",
    body: "PLAN-BODY",
    tasks: TASKS,
    declined: [],
  };
  const defaults: Record<string, Handler> = {
    requirements: () => ({ output: { summary: "reqs", body: "# Requirements" } }),
    architect: (_o, n) => ({ output: { summary: `overview ${n}`, body: `# Overview v${n}` } }),
    planner: () => ({ output: plan }),
    "reviewer-a": () => ({ output: pass }),
    "reviewer-b": () => ({ output: pass }),
    "code-reviewer": () => ({ output: pass }),
    "test-builder": (o) => {
      write(o.cwd, "test/app.test.js", "// acceptance\n");
      return undefined;
    },
    "backend-builder": (o) => {
      const task = o.prompt.match(/"id": "(t\d)"/)?.[1];
      if (task === "t2") write(o.cwd, "src/app.js", "export {};\n");
      if (task === "t3") write(o.cwd, "src/util.js", "export {};\n");
    },
  };
  const runAgent = (async (o: RunAgentOptions) => {
    const name = o.agent.name;
    counts[name] = (counts[name] ?? 0) + 1;
    const n = counts[name];
    calls.push({ ...o, n });
    const r = (overrides[name] ?? defaults[name])?.(o, n) ?? {};
    return { ok: true, text: "done", costUsd: 0.01, sessionId: `sess-${name}-${n}`, ...r };
  }) as RunAgent;
  return { runAgent, calls, of: (name: string) => calls.filter((c) => c.agent.name === name) };
}

function fakeIO(opts: { gates?: GateDecision[]; confirm?: boolean; pause?: () => boolean } = {}) {
  const gates: GateRequest[] = [];
  const decisions = [...(opts.gates ?? [])];
  const io: HumanIO = {
    ask: async () => ({}),
    gate: async (req) => {
      gates.push(req);
      return decisions.shift() ?? { action: "approve" };
    },
    confirm: async () => opts.confirm ?? true,
    notify: () => {},
    pauseRequested: () => opts.pause?.() ?? false,
    close: () => {},
  };
  return { io, gates };
}

const finding = (issue: string): Verdict => ({
  verdict: "changes",
  findings: [{ severity: "P1", issue, file: "plan.md" }],
});

describe("engine", () => {
  it("runs the full feature workflow on factory/<id>", async () => {
    const repo = makeRepo();
    const mainHead = sh(repo, "rev-parse", "main");
    const fake = fakeAgent();
    const { io, gates } = fakeIO();
    const s = await startRun(
      { cwd: repo, requirement: "todo cli", workflow: "feature" },
      { runAgent: fake.runAgent, io },
    );

    expect(s.note).toBeUndefined();
    expect(s.status).toBe("done");
    expect(s.artifacts).toMatchObject({
      "requirements.md": 1,
      "overview.md": 1,
      "plan.md": 1,
      "tasks.json": 1,
    });
    expect(gates.map((g) => g.revision)).toEqual([1, 1]);
    expect(gates[1].details?.some((l) => l.includes("reviewer-a: pass"))).toBe(true);
    const log = sh(repo, "log", "--format=%s", s.branch);
    expect(log).toContain("factory(t1): acceptance tests");
    expect(log).toContain("factory(t3): util");
    expect(sh(repo, "rev-parse", "main")).toBe(mainHead);
    expect(existsSync(join(repo, "src", "app.js"))).toBe(false);
    expect(s.build?.baselineTestsPass).toBe(true);
    expect(s.costUsd).toBeGreaterThan(0);
    // goldfish task card: no full plan body, has the locked-test rule
    const card = fake.of("backend-builder")[0].prompt;
    expect(card).toContain("plan summary");
    expect(card).not.toContain("PLAN-BODY");
    expect(card).toContain("Do not modify locked test paths");
    expect(readFileSync(join(repo, ".factory", "runs", s.id, "events.jsonl"), "utf8")).toContain(
      '"run_end"',
    );
  });

  it("EGM: goldfish blocks round 1, passes round 2 → plan.v2", async () => {
    const repo = makeRepo();
    const fake = fakeAgent({
      "reviewer-a": (_o, n) => ({
        output: n === 1 ? finding("Missing auth") : { verdict: "pass", findings: [] },
      }),
    });
    const { io, gates } = fakeIO();
    const s = await startRun(
      { cwd: repo, requirement: "x", workflow: "plan" },
      { runAgent: fake.runAgent, io },
    );
    expect(s.status).toBe("done");
    expect(s.artifacts["plan.md"]).toBe(2);
    const planner = fake.of("planner");
    expect(planner).toHaveLength(2);
    expect(planner[1].resume).toBe("sess-planner-1");
    expect(planner[1].prompt).toContain("Missing auth");
    expect(fake.of("reviewer-a").every((c) => c.resume === undefined)).toBe(true);
    expect(gates[0].revision).toBe(2);
    expect(gates[0].details?.some((l) => l.startsWith("Open findings"))).toBe(false);
  });

  it("EGM: a repeated finding stops early and shows open findings at the gate", async () => {
    const repo = makeRepo();
    const fake = fakeAgent({ "reviewer-a": () => ({ output: finding("Missing   AUTH") }) });
    const { io, gates } = fakeIO();
    const s = await startRun(
      { cwd: repo, requirement: "x", workflow: "plan" },
      { runAgent: fake.runAgent, io },
    );
    expect(s.status).toBe("done");
    expect(fake.of("reviewer-a")).toHaveLength(2); // stopped in round 2, not maxRounds 3
    expect(s.artifacts["plan.md"]).toBe(2);
    expect(gates[0].details).toContain("Open findings:");
    expect(gates[0].details).toContain("P1 reviewer-a: Missing   AUTH (plan.md)");
    expect(s.gateDetails["plan.md"].some((l) => l.includes("finding repeated"))).toBe(true);
  });

  it("gate changes → producing agent resumed with notes → revision 2 shown", async () => {
    const repo = makeRepo();
    const fake = fakeAgent();
    const { io, gates } = fakeIO({
      gates: [{ action: "changes", notes: "add caching" }, { action: "approve" }],
    });
    const s = await startRun(
      { cwd: repo, requirement: "x", workflow: "overview" },
      { runAgent: fake.runAgent, io },
    );
    expect(s.status).toBe("done");
    const arch = fake.of("architect");
    expect(arch).toHaveLength(2);
    expect(arch[1].resume).toBe("sess-architect-1");
    expect(arch[1].prompt).toContain("add caching");
    expect(gates.map((g) => g.revision)).toEqual([1, 2]);
    expect(gates[1].prevPath).toMatch(/overview\.v1\.md$/);
    expect(gates[1].summary).toBe("overview 2");
    expect(readFileSync(gates[1].path, "utf8")).toBe("# Overview v2");
  });

  it("gate quit → paused at the gate; resume shows the same gate", async () => {
    const repo = makeRepo();
    const fake = fakeAgent();
    const first = fakeIO({ gates: [{ action: "quit" }] });
    const s = await startRun(
      { cwd: repo, requirement: "x", workflow: "overview" },
      { runAgent: fake.runAgent, io: first.io },
    );
    expect(s.status).toBe("paused");
    expect(s.note).toBe("waiting at gate approve-overview");
    expect(s.phaseIndex).toBe(1);

    const second = fakeIO();
    const r = await resumeRun(loadState(repo, s.id), { runAgent: fake.runAgent, io: second.io });
    expect(r.status).toBe("done");
    expect(second.gates).toHaveLength(1);
    expect(second.gates[0].path).toBe(first.gates[0].path);
    expect(second.gates[0].summary).toBe("overview 1");
    expect(fake.of("architect")).toHaveLength(1);
  });

  it("builder editing a locked test file is reverted and retried", async () => {
    const repo = makeRepo();
    const fake = fakeAgent({
      "backend-builder": (o, n) => {
        const task = o.prompt.match(/"id": "(t\d)"/)?.[1];
        if (n === 1) {
          write(o.cwd, "src/app.js", "export {};\n");
          write(o.cwd, "test/app.test.js", "// weakened\n");
          write(o.cwd, "test/new.test.js", "// sneaky\n");
        } else if (task === "t3") write(o.cwd, "src/util.js", "export {};\n");
      },
    });
    const { io } = fakeIO();
    const s = await startRun(
      { cwd: repo, requirement: "x", workflow: "build" },
      { runAgent: fake.runAgent, io },
    );
    expect(s.status).toBe("done");
    const bb = fake.of("backend-builder");
    expect(bb).toHaveLength(3); // t2, t2 retry, t3
    expect(bb[0].lockedPaths).toContain("test/");
    expect(bb[1].resume).toBe("sess-backend-builder-1");
    expect(bb[1].prompt).toContain("locked test files");
    expect(sh(repo, "show", `${s.branch}:test/app.test.js`)).toBe("// acceptance");
    expect(() => sh(repo, "cat-file", "-e", `${s.branch}:test/new.test.js`)).toThrow();
    expect(sh(repo, "show", `${s.branch}:src/app.js`)).toBe("export {};");
  });

  it("pause before task 2 → resume resets to lastTaskCommit and finishes", async () => {
    const repo = makeRepo();
    let pause = false;
    const fake = fakeAgent({
      "test-builder": (o) => {
        write(o.cwd, "test/app.test.js", "// acceptance\n");
        pause = true;
      },
    });
    const s = await startRun(
      { cwd: repo, requirement: "x", workflow: "build" },
      { runAgent: fake.runAgent, io: fakeIO({ pause: () => pause }).io },
    );
    expect(s.status).toBe("paused");
    expect(s.build?.taskIndex).toBe(1);
    expect(sh(s.worktree, "rev-parse", "HEAD")).toBe(s.build?.lastTaskCommit);

    write(s.worktree, "src/half-done.js", "// crashed mid-task\n");
    pause = false;
    const r = await resumeRun(loadState(repo, s.id), { runAgent: fake.runAgent, io: fakeIO().io });
    expect(r.status).toBe("done");
    expect(existsSync(join(r.worktree, "src", "half-done.js"))).toBe(false);
    expect(fake.of("test-builder")).toHaveLength(1);
    expect(sh(repo, "log", "--format=%s", r.branch)).toContain("factory(t3): util");
    expect(readArtifact(r, "tasks.json")).toContain('"t2"');
  });

  it("parallel: independent tasks run in their own worktrees and merge back", async () => {
    const repo = makeRepo();
    const tasks = TASKS.map((t) => (t.id === "t3" ? { ...t, deps: ["t1"] } : t));
    const fake = fakeAgent({
      planner: () => ({ output: { summary: "s", body: "b", tasks, declined: [] } }),
    });
    const s = await startRun(
      { cwd: repo, requirement: "x", workflow: "parallel" },
      { runAgent: fake.runAgent, io: fakeIO().io },
    );
    expect(s.note).toBeUndefined();
    expect(s.status).toBe("done");
    const cwds = fake.of("backend-builder").map((c) => c.cwd);
    expect(cwds.every((c) => c !== s.worktree && /-t[23]$/.test(c))).toBe(true);
    expect(sh(repo, "show", `${s.branch}:src/app.js`)).toBe("export {};");
    expect(sh(repo, "show", `${s.branch}:src/util.js`)).toBe("export {};");
    expect(sh(repo, "branch", "--list", `factory/${s.id}-*`)).toBe("");
    expect(s.build?.taskIndex).toBe(3);
  });

  it("topoSort is stable and tolerates cycles", () => {
    const t = (id: string, deps: string[]) => ({ ...TASKS[0], id, deps });
    expect(topoSort([t("b", ["a"]), t("a", []), t("c", [])]).map((x) => x.id)).toEqual([
      "a",
      "b",
      "c",
    ]);
    expect(topoSort([t("x", ["y"]), t("y", ["x"]), t("z", [])]).map((x) => x.id)).toEqual([
      "z",
      "x",
      "y",
    ]);
  });
});

describe("engine token totals", () => {
  type Tok = {
    inputTokens: number;
    outputTokens: number;
    cacheCreationTokens: number;
    cacheReadTokens: number;
  };
  const tok = (i: number, o: number, cc: number, cr: number): Tok => ({
    inputTokens: i,
    outputTokens: o,
    cacheCreationTokens: cc,
    cacheReadTokens: cr,
  });
  // `tokens` is not on AgentResult until the feature lands, so state is read loosely.
  type WithTokens = { tokens?: Tok; costUsd: number };

  /** Wraps fakeAgent: per-agent tokens/cost in the result, and an agent_end event like the real runAgent. */
  function tokenAgent(per: Record<string, { tokens: Tok; costUsd?: number }>) {
    const fake = fakeAgent();
    const runAgent = (async (o: RunAgentOptions) => {
      const r = await fake.runAgent(o);
      const extra = per[o.agent.name];
      if (!extra) return r;
      const costUsd = extra.costUsd ?? r.costUsd;
      o.emit({
        type: "agent_end",
        agent: o.agent.name,
        phase: o.phase,
        data: { ok: true, costUsd, tokens: extra.tokens },
      });
      return { ...r, costUsd, tokens: extra.tokens };
    }) as RunAgent;
    return { runAgent, fake };
  }

  it("AC-3: totals from two agent invocations are persisted in state.json", async () => {
    const repo = makeRepo();
    const { runAgent } = tokenAgent({
      requirements: { tokens: tok(100, 50, 20, 30) },
      architect: { tokens: tok(10, 5, 0, 0) },
    });
    const s = await startRun(
      { cwd: repo, requirement: "x", workflow: "twoagents" },
      { runAgent, io: fakeIO().io },
    );
    expect(s.status).toBe("done");
    expect(loadState(repo, s.id).tokens).toEqual(tok(110, 55, 20, 30));
  });

  it("a new run has tokens defined (zeros when no agent reports usage)", async () => {
    const repo = makeRepo();
    const fake = fakeAgent();
    const s = await startRun(
      { cwd: repo, requirement: "x", workflow: "overview" },
      { runAgent: fake.runAgent, io: fakeIO({ gates: [{ action: "quit" }] }).io },
    );
    expect(s.status).toBe("paused");
    expect(loadState(repo, s.id).tokens).toEqual(tok(0, 0, 0, 0));
  });

  /** Pause at the overview gate with the given persisted totals. */
  async function pausedRun(patch: (st: Record<string, unknown>) => void) {
    const repo = makeRepo();
    const first = await startRun(
      { cwd: repo, requirement: "x", workflow: "overview" },
      { runAgent: fakeAgent().runAgent, io: fakeIO({ gates: [{ action: "quit" }] }).io },
    );
    expect(first.status).toBe("paused");
    const st = loadState(repo, first.id);
    patch(st as unknown as Record<string, unknown>);
    saveState(st);
    return { repo, id: first.id };
  }

  it("AC-4: resume continues from persisted cost/tokens and the dashboard header matches", async () => {
    const { repo, id } = await pausedRun((st) => {
      st.costUsd = 1;
      st.tokens = tok(800, 200, 0, 0);
    });
    const { runAgent } = tokenAgent({ architect: { tokens: tok(400, 100, 0, 0), costUsd: 0.5 } });
    const events: FactoryEvent[] = [];
    const { io } = fakeIO({ gates: [{ action: "changes", notes: "more" }, { action: "approve" }] });
    io.notify = (e) => events.push(e);

    const r = await resumeRun(loadState(repo, id), { runAgent, io });
    expect(r.status).toBe("done");
    // dynamic import: keeps the pre-existing tests loadable until src/usage.ts exists
    const { tokensTotal } = await import("../src/usage.js");
    const persisted = loadState(repo, id) as unknown as WithTokens;
    expect(persisted.costUsd).toBeCloseTo(1.5, 6);
    expect(persisted.tokens && tokensTotal(persisted.tokens)).toBe(1500);

    const start = events.find((e) => e.type === "run_start");
    expect(start?.data?.costUsd).toBe(1);
    expect(start?.data?.tokens).toEqual(tok(800, 200, 0, 0));

    let s = initialState({ title: "t", phases: [] });
    for (const ev of events) s = reduce(s, ev);
    expect(headerStats(s)).toEqual({ cost: "$1.50", tokens: "1.5k tok" });
  });

  it("FR-13: resuming an old state without tokens works and counts only new usage", async () => {
    const { repo, id } = await pausedRun((st) => {
      delete st.tokens;
    });
    expect((loadState(repo, id) as unknown as WithTokens).tokens).toBeUndefined();
    const { runAgent } = tokenAgent({ architect: { tokens: tok(400, 100, 0, 0), costUsd: 0.5 } });
    const { io } = fakeIO({ gates: [{ action: "changes", notes: "more" }, { action: "approve" }] });

    const r = await resumeRun(loadState(repo, id), { runAgent, io });
    expect(r.status).toBe("done");
    expect((loadState(repo, id) as unknown as WithTokens).tokens).toEqual(tok(400, 100, 0, 0));
  });
});
