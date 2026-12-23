import { execFileSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { AgentResult, RunAgent, RunAgentOptions } from "../src/agent.js";
import { builderFor, ownerOf, resumeRun, startRun, topoSort } from "../src/engine.js";
import { problemText } from "../src/problem.js";
import { PLAN_SECTIONS } from "../src/prompts.js";
import { loadState, readArtifact, saveState } from "../src/state.js";
import type {
  FactoryEvent,
  GateDecision,
  GateRequest,
  HumanIO,
  PlanEdit,
  PlanOutput,
  Problem,
  ProblemAction,
  ProblemAnswer,
  Task,
  Verdict,
} from "../src/types.js";
import { headerStats, initialState, reduce } from "../src/ui/model.js";
import { summaryLines } from "../src/usage.js";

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
  onereview: `
phases:
  - { id: plan, type: egm, elephant: planner, goldfish: [reviewer-a], inputs: [], maxRounds: 1, note: KEEP-IT-SMALL }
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
  - { id: build, type: implement, builders: [test-builder, backend-builder] } # parallel is the default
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

const PLAN_SKELETON = `${PLAN_SECTIONS.map((s) => `## ${s}`).join("\n")}\n\`\`\`mermaid\n\`\`\``;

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
  writeFileSync(
    join(dir, ".factory", "config.yaml"),
    'commands: { build: "true", test: "true" }\n',
  );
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
    o.emit({ type: "agent_start", phase: o.phase, agent: name });
    const r = (overrides[name] ?? defaults[name])?.(o, n) ?? {};
    const out = r.output as PlanOutput | undefined;
    if (name === "planner" && out?.body && !fake.rawPlans)
      r.output = { ...out, body: `${out.body}\n${PLAN_SKELETON}` };
    return { ok: true, text: "done", costUsd: 0.01, sessionId: `sess-${name}-${n}`, ...r };
  }) as RunAgent;
  const fake = {
    runAgent,
    calls,
    of: (name: string) => calls.filter((c) => c.agent.name === name),
    rawPlans: false, // true = plans are passed on without the fixed sections
  };
  return fake;
}

function fakeIO(
  opts: {
    gates?: GateDecision[];
    confirm?: boolean;
    pause?: () => boolean;
    onGate?: (req: GateRequest, i: number) => void;
  } = {},
) {
  const gates: GateRequest[] = [];
  const decisions = [...(opts.gates ?? [])];
  const io: HumanIO = {
    ask: async () => ({}),
    gate: async (req) => {
      gates.push(req);
      opts.onGate?.(req, gates.length - 1);
      return decisions.shift() ?? { action: "approve" };
    },
    confirm: async () => opts.confirm ?? true,
    // Like the answers file: yes takes what is offered, no means p.no.
    problem: async (p) => {
      if (!(await io.confirm(problemText(p)))) return { action: p.no };
      const has = (a: string) => p.choices.some((c) => c.action === a);
      return { action: (["check", "tests", "accept"] as const).find(has) ?? "pause" };
    },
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

const withChecks = (checks: Record<string, string>): Task[] =>
  TASKS.map((t) => (checks[t.id] ? { ...t, check: checks[t.id] } : t));
const plannerOf =
  (tasks: Task[]): Handler =>
  () => ({
    output: { summary: "s", body: "B", tasks, declined: [] },
  });
const setConfig = (repo: string, yaml: string) => {
  write(repo, ".factory/config.yaml", yaml);
  sh(repo, "add", "-A");
  sh(repo, "commit", "-q", "-m", "config");
};
const eventsOf = (repo: string, id: string) =>
  readFileSync(join(repo, ".factory", "runs", id, "events.jsonl"), "utf8");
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
    expect(s.build?.outOfScope).toBeUndefined(); // builders stayed inside their tasks
    expect(s.costUsd).toBeGreaterThan(0);
    // goldfish task card: no full plan body, has the locked-test rule
    const card = fake.of("backend-builder")[0].prompt;
    expect(card).toContain("plan summary");
    expect(card).not.toContain("PLAN-BODY");
    expect(card).toContain("Do not modify locked test paths");
    const evs = readFileSync(join(repo, ".factory", "runs", s.id, "events.jsonl"), "utf8")
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l));
    expect(evs.some((e) => e.type === "run_end")).toBe(true);
    // dashboard role follows the phase, not the agent's name anywhere in the workflow
    const starts = evs.filter((e) => e.type === "agent_start");
    const roleIn = (phase: string) =>
      new Set(starts.filter((e) => e.phase === phase).map((e) => e.data?.role));
    expect(roleIn("clarify")).toEqual(new Set([undefined]));
    expect(roleIn("build")).toEqual(new Set(["goldfish"]));
    expect(roleIn("plan")).toEqual(new Set(["elephant", "goldfish"]));
    // the plan phase is announced before the planner's first (longest) call
    const planStart = evs.findIndex((e) => e.type === "phase_start" && e.phase === "plan");
    const plannerStart = evs.findIndex((e) => e.type === "agent_start" && e.agent === "planner");
    expect(planStart).toBeGreaterThanOrEqual(0);
    expect(planStart).toBeLessThan(plannerStart);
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
    expect(gates[0].details?.some((l) => l.startsWith("The planner answered"))).toBe(false);
  });

  it("EGM: a reviewer that passed is not run again, and the planner also gets the smaller findings", async () => {
    const minor = { severity: "P2" as const, issue: "MINOR-SEED" };
    const major = { severity: "P1" as const, issue: "MAJOR" };
    const fake = fakeAgent({
      "reviewer-a": (_o, n) => ({
        output:
          n === 1 ? { verdict: "changes", findings: [major] } : { verdict: "pass", findings: [] },
      }),
      "reviewer-b": () => ({ output: { verdict: "pass", findings: [minor] } }),
    });
    const { io, gates } = fakeIO();
    await startRun(
      { cwd: makeRepo(), requirement: "x", workflow: "feature" },
      { runAgent: fake.runAgent, io },
    );
    expect(fake.of("reviewer-a")).toHaveLength(2);
    expect(fake.of("reviewer-b")).toHaveLength(1);
    expect(fake.of("planner")[1].prompt).toMatch(/MAJOR[\s\S]*MINOR-SEED/);
    const details = gates.at(-1)?.details?.join("\n");
    expect(details).toContain("reviewer-a: pass");
    expect(details).toContain("reviewer-b: pass");
  });

  it("the project's checks reach the planner and reviewers, who also hear what passed", async () => {
    const repo = makeRepo();
    write(
      repo,
      ".factory/config.yaml",
      'commands: { build: "true", test: "true" }\nchecks:\n  api: { paths: api/, types: "TYPES-API {files}" }\n  web: { paths: web/, lint: "LINT-WEB {files}" }\n',
    );
    sh(repo, "commit", "-qam", "config");
    const fake = fakeAgent();
    await startRun(
      { cwd: repo, requirement: "x", workflow: "feature" },
      { runAgent: fake.runAgent, io: fakeIO().io },
    );
    for (const name of ["planner", "code-reviewer"]) {
      const { prompt } = fake.of(name)[0];
      expect(prompt).toContain("api (api/)");
      expect(prompt).toContain("TYPES-API {files}");
      expect(prompt).toContain("LINT-WEB {files}");
    }
    expect(fake.of("code-reviewer")[0].prompt).toMatch(/already passed[^\n]*\n- build: `true`/);
  });

  it("EGM: smaller findings are settled in the presented plan, with a chance to ask the user", async () => {
    const plan = (body: string, declined: PlanOutput["declined"] = []) => ({
      output: { summary: body, body, tasks: TASKS, declined },
    });
    const fake = fakeAgent({
      planner: (_o, n) =>
        n === 1 ? plan("FIRST") : plan("SETTLED", [{ issue: "MINOR-B", reason: "NOT-NEEDED" }]),
      "reviewer-a": () => ({
        output: { verdict: "pass", findings: [{ severity: "P2", issue: "MINOR-A" }] },
      }),
    });
    const { io, gates } = fakeIO();
    await startRun(
      { cwd: makeRepo(), requirement: "x", workflow: "plan" },
      { runAgent: fake.runAgent, io },
    );
    expect(fake.of("planner")).toHaveLength(2);
    expect(fake.of("planner")[1]).toMatchObject({ interactive: true });
    expect(fake.of("planner")[1].prompt).toContain("MINOR-A");
    expect(fake.of("reviewer-a")).toHaveLength(1); // no extra review round
    expect(gates[0].summary).toContain("SETTLED");
    expect(gates[0].details?.join("\n")).toMatch(/MINOR-B[^\n]*NOT-NEEDED/);
  });

  it("EGM: with one round the planner gets the workflow's note and settles the only review", async () => {
    const fake = fakeAgent({ "reviewer-a": () => ({ output: finding("Missing auth") }) });
    const { io, gates } = fakeIO();
    await startRun(
      { cwd: makeRepo(), requirement: "x", workflow: "onereview" },
      { runAgent: fake.runAgent, io },
    );
    expect(fake.of("planner")[0].prompt).toContain("KEEP-IT-SMALL");
    expect(fake.of("planner")).toHaveLength(2);
    expect(fake.of("reviewer-a")).toHaveLength(1);
    expect(gates).toHaveLength(1);
  });

  it("EGM: a plan without findings costs no extra planner call", async () => {
    const fake = fakeAgent();
    await startRun(
      { cwd: makeRepo(), requirement: "x", workflow: "plan" },
      { runAgent: fake.runAgent, io: fakeIO().io },
    );
    expect(fake.of("planner")).toHaveLength(1);
  });

  it("EGM: a repeated finding stops early and is shown at the gate as not rechecked", async () => {
    const repo = makeRepo();
    const fake = fakeAgent({ "reviewer-a": () => ({ output: finding("Missing   AUTH") }) });
    const { io, gates } = fakeIO();
    const s = await startRun(
      { cwd: repo, requirement: "x", workflow: "plan" },
      { runAgent: fake.runAgent, io },
    );
    expect(s.status).toBe("done");
    expect(fake.of("reviewer-a")).toHaveLength(2); // stopped in round 2, not maxRounds 3
    expect(s.artifacts["plan.md"]).toBe(3); // the last one settles what is left
    expect(gates[0].details).toContain(
      "The planner answered these last, and no reviewer has checked the answer:",
    );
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
    expect(existsSync(r.worktree)).toBe(false); // removed on success
    expect(() => sh(repo, "cat-file", "-e", `${r.branch}:src/half-done.js`)).toThrow();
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
    // wave sessions lived in deleted worktrees: dropped so review fixes start fresh instead of failing a resume
    expect(s.sessions["task:t2"]).toBeUndefined();
    expect(s.sessions["task:t1"]).toBeDefined(); // t1 ran alone in the main worktree
    const events = readFileSync(join(repo, ".factory", "runs", s.id, "events.jsonl"), "utf8");
    expect(events).toMatch(/"agent":"backend-builder"[^\n]*"taskId":"t3"/); // dashboard row per task
  });

  const flagged: Verdict = {
    verdict: "changes",
    findings: [
      { severity: "P1", issue: "weak assertion", file: "test/app.test.js" },
      { severity: "P0", issue: "missing readme", file: "README.md" },
    ],
  };
  const reviewOnce = (_o: RunAgentOptions, n: number) => ({
    output: n === 1 ? flagged : ({ verdict: "pass", findings: [] } as Verdict),
  });
  const isFix = (c: RunAgentOptions) => c.prompt.startsWith("Code reviewers raised");

  it("review findings go to the owning task's builder, resuming that task's session", async () => {
    const repo = makeRepo();
    const fake = fakeAgent({ "code-reviewer": reviewOnce });
    const s = await startRun(
      { cwd: repo, requirement: "todo cli", workflow: "feature" },
      { runAgent: fake.runAgent, io: fakeIO().io },
    );
    expect(s.status).toBe("done");
    const fixes = (name: string) => fake.of(name).filter(isFix);
    // test file → owner t1 (test-builder), unlocked, resumes t1's session
    expect(fixes("test-builder")).toHaveLength(1);
    expect(fixes("test-builder")[0].prompt).toContain("weak assertion");
    expect(fixes("test-builder")[0].prompt).not.toContain("missing readme");
    expect(fixes("test-builder")[0].lockedPaths).toEqual([]);
    expect(fixes("test-builder")[0].resume).toBe("sess-test-builder-1");
    expect(s.sessions["task:t1"]).toBe("sess-test-builder-2"); // the fix session is kept for next time
    // unowned file → default fixer, fresh session
    expect(fixes("backend-builder")).toHaveLength(1);
    expect(fixes("backend-builder")[0].prompt).toContain("missing readme");
    expect(fixes("backend-builder")[0].resume).toBeUndefined();
  });

  it("a fix whose session can't be resumed retries in a fresh session", async () => {
    const repo = makeRepo();
    const fake = fakeAgent({
      "code-reviewer": reviewOnce,
      "test-builder": (o) => {
        if (isFix(o) && o.resume) return { ok: false, error: "no such session" };
        write(o.cwd, "test/app.test.js", "// acceptance\n");
      },
    });
    const s = await startRun(
      { cwd: repo, requirement: "todo cli", workflow: "feature" },
      { runAgent: fake.runAgent, io: fakeIO().io },
    );
    expect(s.status).toBe("done");
    const fixes = fake.of("test-builder").filter(isFix);
    expect(fixes.map((c) => c.resume)).toEqual(["sess-test-builder-1", undefined]);
  });

  it("ownerOf matches exact paths and directories, latest task wins", () => {
    const t = (agent: string, files: string[]) =>
      ({ id: agent, title: "", agent, deps: [], files, description: "", acceptance: [] }) as Task;
    const tasks = [t("backend-builder", ["src/"]), t("uiux-builder", ["src/ui/Button.tsx"])];
    expect(ownerOf("src/ui/Button.tsx", tasks)?.agent).toBe("uiux-builder");
    expect(ownerOf("./src/api.ts", tasks)?.agent).toBe("backend-builder");
    const exact = [{ ...TASKS[1], files: ["a/b.ts"] }];
    expect(ownerOf("a/b.ts:48", exact)).toBe(exact[0]); // reviewers add line numbers
    expect(ownerOf("a/b.ts:48:7", exact)).toBe(exact[0]);
    expect(ownerOf("a/b.ts:12-20", exact)).toBe(exact[0]);
    expect(ownerOf("docs/x.md", tasks)).toBeUndefined();
    expect(ownerOf(undefined, tasks)).toBeUndefined();
  });

  it("canEditTests in the agent file decides who may edit tests", async () => {
    const repo = makeRepo();
    // backend-builder is granted tests; test-builder is explicitly denied (agent file wins over testBuilder)
    write(
      repo,
      ".claude/agents/backend-builder.md",
      "---\ntools: Read\ncanEditTests: true\n---\nB.\n",
    );
    write(
      repo,
      ".claude/agents/test-builder.md",
      "---\ntools: Read\ncanEditTests: false\n---\nT.\n",
    );
    sh(repo, "commit", "-qam", "agents");
    const fake = fakeAgent({
      "backend-builder": (o) => {
        if (o.prompt.includes('"id": "t2"')) write(o.cwd, "test/extra.test.js", "// by backend\n");
        write(
          o.cwd,
          o.prompt.includes('"id": "t2"') ? "src/app.js" : "src/util.js",
          "export {};\n",
        );
      },
    });
    const s = await startRun(
      { cwd: repo, requirement: "x", workflow: "build" },
      { runAgent: fake.runAgent, io: fakeIO().io },
    );
    expect(s.status).toBe("done");
    expect(fake.of("backend-builder")[0].lockedPaths).toEqual([]);
    expect(fake.of("test-builder")[0].lockedPaths).not.toEqual([]);
    expect(sh(repo, "show", `${s.branch}:test/extra.test.js`)).toBe("// by backend");
  });

  it("edits outside a task's files are warned about, not blocked", async () => {
    const repo = makeRepo();
    const fake = fakeAgent({
      "backend-builder": (o) => {
        const t2 = o.prompt.includes('"id": "t2"');
        write(o.cwd, t2 ? "src/app.js" : "src/util.js", "export {};\n");
        if (t2) write(o.cwd, "docs/notes.md", "drift\n");
      },
    });
    const s = await startRun(
      { cwd: repo, requirement: "x", workflow: "build" },
      { runAgent: fake.runAgent, io: fakeIO().io },
    );
    expect(s.status).toBe("done");
    expect(s.build?.outOfScope).toEqual({ t2: ["docs/notes.md"] });
    expect(sh(repo, "show", `${s.branch}:docs/notes.md`)).toBe("drift"); // kept, just flagged
    const events = readFileSync(join(repo, ".factory", "runs", s.id, "events.jsonl"), "utf8");
    expect(events).toContain("t2 backend-builder also changed (not in its task): docs/notes.md");
  });

  it("planner commands fill what config.yaml doesn't pin; blocked ones are dropped; shown at the gate", async () => {
    const repo = makeRepo();
    write(repo, ".factory/config.yaml", 'commands: { test: "true" }\n');
    sh(repo, "add", "-A");
    sh(repo, "commit", "-q", "-m", "pin test");
    const planned = { install: "true", build: "true", lint: "aws s3 ls", test: "npm test" };
    const fake = fakeAgent({
      planner: () => ({
        output: { summary: "s", body: "B", tasks: [], declined: [], commands: planned },
      }),
    });
    const { io, gates } = fakeIO();
    const s = await startRun(
      { cwd: repo, requirement: "x", workflow: "plan" },
      { runAgent: fake.runAgent, io },
    );
    expect(s.commands).toEqual({ install: "true", build: "true", test: "true" }); // test pinned, lint blocked
    expect(gates[0].details?.join("\n")).toContain(
      "Commands: install=true · build=true · test=true",
    );
  });

  it("run in an empty folder sets up git itself, ignoring runtime folders locally", async () => {
    const dir = mkdtempSync(join(tmpdir(), "factory-empty-"));
    tmps.push(dir);
    const id = {
      GIT_AUTHOR_NAME: "T",
      GIT_AUTHOR_EMAIL: "t@e",
      GIT_COMMITTER_NAME: "T",
      GIT_COMMITTER_EMAIL: "t@e",
    };
    Object.assign(process.env, id);
    try {
      const s = await startRun(
        { cwd: dir, requirement: "x", workflow: "feature" }, // built-in workflow and agents
        { runAgent: fakeAgent().runAgent, io: fakeIO({ pause: () => true }).io },
      );
      expect(s.status).toBe("paused");
    } finally {
      for (const k of Object.keys(id)) delete process.env[k];
    }
    expect(sh(dir, "log", "--format=%s")).toBe("chore: initial commit");
    expect(readFileSync(join(dir, ".git", "info", "exclude"), "utf8")).toContain(".factory/runs/");
    expect(existsSync(join(dir, ".gitignore"))).toBe(false);
  });

  it("a folder with files but no history: asks first and stops on no", async () => {
    const dir = mkdtempSync(join(tmpdir(), "factory-nohist-"));
    tmps.push(dir);
    mkdirSync(join(dir, ".claude", "agents"), { recursive: true });
    for (const a of AGENTS)
      writeFileSync(join(dir, ".claude", "agents", `${a}.md`), `---\ntools: Read\n---\n${a}\n`);
    mkdirSync(join(dir, ".factory", "workflows"), { recursive: true });
    writeFileSync(join(dir, ".factory", "workflows", "plan.yaml"), WORKFLOWS.plan);
    await expect(
      startRun(
        { cwd: dir, requirement: "x", workflow: "plan" },
        { runAgent: fakeAgent().runAgent, io: fakeIO({ confirm: false }).io },
      ),
    ).rejects.toThrow(/needs a git repository/);
    expect(existsSync(join(dir, ".git"))).toBe(false);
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

describe("cleanup on success", () => {
  it("AC-1: a done run removes its worktree but keeps the branch and records it", async () => {
    const repo = makeRepo();
    const fake = fakeAgent();
    const { io } = fakeIO();
    const s = await startRun(
      { cwd: repo, requirement: "x", workflow: "build" },
      { runAgent: fake.runAgent, io },
    );
    expect(s.status).toBe("done");
    expect(existsSync(s.worktree)).toBe(false);
    expect(sh(repo, "worktree", "list", "--porcelain")).not.toContain(s.worktree);
    expect(sh(repo, "rev-parse", s.branch)).toBe(s.build?.lastTaskCommit);
    expect(loadState(repo, s.id).worktreeRemoved).toBe(true);
    const events = readFileSync(join(repo, ".factory", "runs", s.id, "events.jsonl"), "utf8");
    const end = events.split("\n").find((l) => l.includes('"run_end"')) ?? "";
    expect(end).toContain('"worktreeRemoved":true');
  });

  it("AC-2: a done run with uncommitted changes keeps its worktree and says why", async () => {
    const repo = makeRepo();
    const fake = fakeAgent({
      architect: (o, n) => {
        write(o.cwd, "scratch.txt", "x");
        return { output: { summary: `overview ${n}`, body: `# Overview v${n}` } };
      },
    });
    const { io } = fakeIO();
    const s = await startRun(
      { cwd: repo, requirement: "x", workflow: "overview" },
      { runAgent: fake.runAgent, io },
    );
    expect(s.status).toBe("done");
    expect(existsSync(s.worktree)).toBe(true);
    expect(s.worktreeRemoved).toBeFalsy();
    expect(s.note).toMatch(/uncommitted changes/);
    const text = summaryLines(s).join("\n");
    expect(text).toMatch(/uncommitted changes/);
    expect(text).toContain(s.worktree);
  });

  it("AC-3: a paused run keeps its worktree and branch", async () => {
    const repo = makeRepo();
    const { io } = fakeIO({ gates: [{ action: "quit" }] });
    const s = await startRun(
      { cwd: repo, requirement: "x", workflow: "overview" },
      { runAgent: fakeAgent().runAgent, io },
    );
    expect(s.status).toBe("paused");
    expect(existsSync(s.worktree)).toBe(true);
    expect(() => sh(repo, "rev-parse", "--verify", `refs/heads/${s.branch}`)).not.toThrow();
  });

  it("AC-3: a failed run keeps its worktree and branch", async () => {
    const repo = makeRepo();
    const fake = fakeAgent({
      architect: () => {
        throw new Error("boom");
      },
    });
    const { io } = fakeIO();
    const s = await startRun(
      { cwd: repo, requirement: "x", workflow: "overview" },
      { runAgent: fake.runAgent, io },
    );
    expect(s.status).toBe("failed");
    expect(existsSync(s.worktree)).toBe(true);
    expect(() => sh(repo, "rev-parse", "--verify", `refs/heads/${s.branch}`)).not.toThrow();
  });
});

describe("engine: per-task checks and final commands", () => {
  const taskIdOf = (o: RunAgentOptions) => o.prompt.match(/"id": "(\w+)"/)?.[1];

  it("new project: no install before the scaffold, one install once the manifest exists", async () => {
    const repo = makeRepo();
    const installs = join(repo, "..", `${repo.split("/").pop()}-installs.log`);
    tmps.push(installs);
    // Empty base commit; the factory's own files stay on disk but untracked (and ignored).
    writeFileSync(join(repo, ".git", "info", "exclude"), "*\n");
    sh(repo, "rm", "-r", "--cached", "-q", ".");
    sh(repo, "commit", "--amend", "-q", "--allow-empty", "-m", "init");
    write(
      repo,
      ".factory/config.yaml",
      `commands: { install: "test -f package.json && echo i >> '${installs}'", test: "test -s '${installs}'" }\n`,
    );
    const scaffold: Task = {
      id: "t1",
      title: "scaffold",
      agent: "backend-builder",
      deps: [],
      files: ["package.json"],
      description: "",
      acceptance: [],
    };
    const fake = fakeAgent({
      planner: plannerOf([scaffold]),
      "backend-builder": (o) => {
        write(o.cwd, "package.json", "{}\n");
      },
    });
    const s = await startRun(
      { cwd: repo, requirement: "x", workflow: "build" },
      { runAgent: fake.runAgent, io: fakeIO().io },
    );
    expect(s.status).toBe("done");
    expect(eventsOf(repo, s.id)).not.toContain("install failed");
    expect(readFileSync(installs, "utf8")).toBe("i\n"); // installed once, before the final commands
  });

  it("AC-1/AC-6: a passing task check is kept in tasks.json and costs no extra builder call", async () => {
    const repo = makeRepo();
    const fake = fakeAgent({ planner: plannerOf(withChecks({ t2: "test -f src/app.js" })) });
    const s = await startRun(
      { cwd: repo, requirement: "x", workflow: "build" },
      { runAgent: fake.runAgent, io: fakeIO().io },
    );
    expect(s.status).toBe("done");
    const tasks = JSON.parse(readArtifact(s, "tasks.json") ?? "[]") as Task[];
    expect(tasks.find((t) => t.id === "t2")?.check).toBe("test -f src/app.js");
    expect(sh(repo, "log", "--format=%s", s.branch)).toContain("factory(t2)");
    expect(fake.of("backend-builder")).toHaveLength(2); // t2, t3: no retry
  });

  it("AC-7: a failing check resumes the same builder session with the command and its output", async () => {
    const repo = makeRepo();
    const fake = fakeAgent({
      planner: plannerOf(withChecks({ t2: "echo CHECK-OUT; test -f src/ok.js" })),
      "backend-builder": (o, n) => {
        const id = taskIdOf(o);
        if (id === "t2") write(o.cwd, n === 1 ? "src/app.js" : "src/ok.js", "export {};\n");
        if (id === "t3") write(o.cwd, "src/util.js", "export {};\n");
      },
    });
    const s = await startRun(
      { cwd: repo, requirement: "x", workflow: "build" },
      { runAgent: fake.runAgent, io: fakeIO().io },
    );
    expect(s.status).toBe("done");
    const second = fake.of("backend-builder")[1];
    expect(second.resume).toBe("sess-backend-builder-1");
    expect(second.prompt).toContain("test -f src/ok.js");
    expect(second.prompt).toContain("CHECK-OUT");
    expect(sh(repo, "ls-tree", "-r", "--name-only", s.branch)).toContain("src/ok.js");
  });

  it("AC-8: a check that never passes pauses the run after 1 + maxRetries builder calls", async () => {
    const repo = makeRepo();
    const fake = fakeAgent({
      planner: plannerOf(withChecks({ t2: "false" })),
      "backend-builder": (o, n) => write(o.cwd, "src/app.js", `// try ${n}\n`) as undefined,
    });
    const s = await startRun(
      { cwd: repo, requirement: "x", workflow: "build" },
      { runAgent: fake.runAgent, io: fakeIO({ confirm: false }).io },
    );
    expect(s.status).toBe("paused");
    const t2Calls = fake.of("backend-builder").filter((c) => taskIdOf(c) === "t2");
    expect(t2Calls).toHaveLength(3);
  });

  /** A pre-commit hook that refuses files containing BAD, like a repo's lint hook would. */
  const refuseBad = (repo: string) =>
    writeFileSync(
      join(repo, ".git", "hooks", "pre-commit"),
      "#!/bin/sh\n! git grep -q --cached BAD || { echo HOOK-OUT; exit 1; }\n",
      { mode: 0o755 },
    );

  it("a commit refused by a git hook goes back to the same builder with the hook's output", async () => {
    const repo = makeRepo();
    refuseBad(repo);
    const fake = fakeAgent({
      "backend-builder": (o, n) => {
        const id = taskIdOf(o);
        if (id === "t2") write(o.cwd, "src/app.js", n === 1 ? "BAD\n" : "export {};\n");
        if (id === "t3") write(o.cwd, "src/util.js", "export {};\n");
      },
    });
    const s = await startRun(
      { cwd: repo, requirement: "x", workflow: "build" },
      { runAgent: fake.runAgent, io: fakeIO().io },
    );
    expect(s.status).toBe("done");
    const second = fake.of("backend-builder")[1];
    expect(second.resume).toBe("sess-backend-builder-1");
    expect(second.prompt).toContain("HOOK-OUT");
    expect(sh(repo, "show", `${s.branch}:src/app.js`)).toBe("export {};");
  });

  it.each([
    ["on its own", {}],
    ["after the user keeps a task whose check fails", { t2: "false" }],
  ])("a commit that is always refused pauses the run: %s", async (_name, checks) => {
    const repo = makeRepo();
    refuseBad(repo);
    const fake = fakeAgent({
      planner: plannerOf(withChecks(checks as Record<string, string>)),
      "backend-builder": (o, n) => write(o.cwd, "src/app.js", `BAD ${n}\n`) as undefined,
    });
    const s = await startRun(
      { cwd: repo, requirement: "x", workflow: "build" },
      { runAgent: fake.runAgent, io: fakeIO({ confirm: true }).io },
    );
    expect(s.status).toBe("paused");
    expect(fake.of("backend-builder")).toHaveLength(3); // 1 + maxRetries
  });

  it("a refused fix commit goes back to the fixer", async () => {
    const repo = makeRepo();
    setConfig(repo, 'commands: { build: "test -f fixed.txt", test: "true" }\n');
    refuseBad(repo);
    const fake = fakeAgent({
      "backend-builder": (o) => {
        const id = taskIdOf(o);
        if (id) write(o.cwd, `src/${id}.js`, "export {};\n");
        else write(o.cwd, "fixed.txt", o.prompt.includes("HOOK-OUT") ? "ok\n" : "BAD\n");
      },
    });
    const s = await startRun(
      { cwd: repo, requirement: "x", workflow: "build" },
      { runAgent: fake.runAgent, io: fakeIO().io },
    );
    expect(s.status).toBe("done");
    expect(sh(repo, "show", `${s.branch}:fixed.txt`)).toBe("ok");
  });

  it("a check whose command is missing asks at once instead of retrying the builder", async () => {
    const run = async (confirm: boolean) => {
      const repo = makeRepo();
      const fake = fakeAgent({ planner: plannerOf(withChecks({ t2: "no-such-tool-xyz check" })) });
      const asked: string[] = [];
      const { io } = fakeIO({ confirm });
      io.confirm = async (m) => {
        asked.push(m);
        return confirm;
      };
      const s = await startRun(
        { cwd: repo, requirement: "x", workflow: "build" },
        { runAgent: fake.runAgent, io },
      );
      const t2Calls = fake.of("backend-builder").filter((c) => taskIdOf(c) === "t2");
      return { s, t2Calls, asked };
    };
    const yes = await run(true); // skip the check → task kept, run finishes
    expect(yes.s.status).toBe("done");
    expect(yes.t2Calls).toHaveLength(1);
    expect(yes.asked.some((m) => m.includes("command not found"))).toBe(true);
    const no = await run(false); // don't skip → paused, still no builder retry
    expect(no.s.status).toBe("paused");
    expect(no.t2Calls).toHaveLength(1);
  });

  it("AC-2/AC-9: tasks without a check get no check key and exactly one builder call", async () => {
    const repo = makeRepo();
    const fake = fakeAgent();
    const s = await startRun(
      { cwd: repo, requirement: "x", workflow: "build" },
      { runAgent: fake.runAgent, io: fakeIO().io },
    );
    expect(s.status).toBe("done");
    const tasks = JSON.parse(readArtifact(s, "tasks.json") ?? "[]") as Record<string, unknown>[];
    expect(tasks).toHaveLength(3);
    for (const t of tasks) expect("check" in t).toBe(false);
    expect(fake.of("test-builder")).toHaveLength(1);
    expect(fake.of("backend-builder")).toHaveLength(2);
  });

  it("AC-4: a blocked check is dropped from the task and logged", async () => {
    const repo = makeRepo();
    const fake = fakeAgent({ planner: plannerOf(withChecks({ t2: "aws s3 ls" })) });
    const s = await startRun(
      { cwd: repo, requirement: "x", workflow: "plan" },
      { runAgent: fake.runAgent, io: fakeIO().io },
    );
    const tasks = JSON.parse(readArtifact(s, "tasks.json") ?? "[]") as Record<string, unknown>[];
    const t2 = tasks.find((t) => t.id === "t2");
    expect(t2).toBeDefined();
    expect(t2 && "check" in t2).toBe(false);
    const events = eventsOf(repo, s.id);
    expect(events).toContain("dropped check for task t2");
    expect(events).toContain("aws s3 ls");
  });

  it("AC-5: the plan gate lists each task's check right after the Commands line", async () => {
    const repo = makeRepo();
    const fake = fakeAgent({ planner: plannerOf(withChecks({ t1: "true" })) });
    const { io, gates } = fakeIO();
    await startRun(
      { cwd: repo, requirement: "x", workflow: "plan" },
      { runAgent: fake.runAgent, io },
    );
    const details = gates[0].details ?? [];
    const cmd = details.findIndex((l) => l.startsWith("Commands:"));
    expect(cmd).toBeGreaterThanOrEqual(0);
    expect(details[cmd + 1]).toBe("Checks:");
    expect(details).toContain("  t1: true");
    expect(details).toContain("  t2: (no check)");
  });

  it("AC-10/AC-11: build and lint run once each at the end, never per task", async () => {
    const repo = makeRepo();
    const dir = mkdtempSync(join(tmpdir(), "factory-marker-"));
    tmps.push(dir);
    const M = join(dir, "m");
    setConfig(
      repo,
      `commands: { build: "echo build >> ${M}", lint: "echo lint >> ${M}", test: "true" }\n`,
    );
    const seen: string[] = [];
    const record = (o: RunAgentOptions) => {
      seen.push(existsSync(M) ? readFileSync(M, "utf8") : "");
      const id = taskIdOf(o);
      if (id === "t2") write(o.cwd, "src/app.js", "export {};\n");
      if (id === "t3") write(o.cwd, "src/util.js", "export {};\n");
    };
    const fake = fakeAgent({
      "test-builder": (o) => {
        record(o);
        write(o.cwd, "test/app.test.js", "// acceptance\n");
      },
      "backend-builder": (o) => {
        record(o);
      },
    });
    const s = await startRun(
      { cwd: repo, requirement: "x", workflow: "build" },
      { runAgent: fake.runAgent, io: fakeIO().io },
    );
    expect(s.status).toBe("done");
    expect(seen.length).toBeGreaterThan(0);
    expect(seen.every((v) => v === "")).toBe(true);
    expect(readFileSync(M, "utf8")).toBe("build\nlint\n");
    const events = eventsOf(repo, s.id);
    expect(events).toContain("final build pass");
    expect(events).toContain("final lint pass");
  });

  it("AC-12: a failing final command calls the fixer, then reruns only that command", async () => {
    const repo = makeRepo();
    setConfig(
      repo,
      'commands: { build: "test -f fixed.txt || (echo BOOM; exit 1)", test: "true" }\n',
    );
    const fake = fakeAgent({
      "backend-builder": (o) => {
        if (o.prompt.includes("fails on this branch"))
          return void write(o.cwd, "fixed.txt", "ok\n");
        const id = taskIdOf(o);
        if (id === "t2") write(o.cwd, "src/app.js", "export {};\n");
        if (id === "t3") write(o.cwd, "src/util.js", "export {};\n");
      },
    });
    const s = await startRun(
      { cwd: repo, requirement: "x", workflow: "build" },
      { runAgent: fake.runAgent, io: fakeIO().io },
    );
    const fixes = fake
      .of("backend-builder")
      .filter((c) => c.prompt.includes("fails on this branch"));
    expect(fixes).toHaveLength(1);
    expect(fixes[0].prompt).toContain("build");
    expect(fixes[0].prompt).toContain("BOOM");
    expect(s.status).toBe("done");
    expect(sh(repo, "log", "--format=%s", s.branch)).toContain("factory: fix build (attempt 1)");
  });

  it("AC-12: a final command that never passes pauses after maxRetries fixer calls", async () => {
    const repo = makeRepo();
    setConfig(repo, 'commands: { build: "false", test: "true" }\n');
    const fake = fakeAgent();
    const s = await startRun(
      { cwd: repo, requirement: "x", workflow: "build" },
      { runAgent: fake.runAgent, io: fakeIO({ confirm: false }).io },
    );
    expect(s.status).toBe("paused");
    const fixes = fake
      .of("backend-builder")
      .filter((c) => c.prompt.includes("fails on this branch"));
    expect(fixes).toHaveLength(2);
  });

  /** t2's check fails while the locked test holds WRONG; only the test builder may fix it. */
  const wrongTest = (fixes: boolean, check = true) =>
    fakeAgent({
      planner: plannerOf(
        withChecks(
          check
            ? {
                t2: "! grep -q WRONG test/app.test.js || { echo HIT-$((1+1)) app.test.js; exit 1; }",
              }
            : {},
        ),
      ),
      "test-builder": (o) =>
        write(
          o.cwd,
          "test/app.test.js",
          fixes && o.prompt.includes("HIT-2") ? "// ok\n" : "// WRONG\n",
        ) as undefined,
    });

  it("a builder blocked by a wrong locked test: the test builder fixes it if the user agrees", async () => {
    const repo = makeRepo();
    const fake = wrongTest(true);
    const asked: string[] = [];
    const { io } = fakeIO();
    io.confirm = async (m) => asked.push(m) > 0;
    const s = await startRun(
      { cwd: repo, requirement: "x", workflow: "build" },
      { runAgent: fake.runAgent, io },
    );
    expect(s.status).toBe("done");
    expect(asked).toHaveLength(1);
    expect(asked[0]).toContain("test/app.test.js");
    expect(fake.of("test-builder")).toHaveLength(2);
    expect(fake.of("test-builder")[1].prompt).toContain("Do not weaken");
    expect(sh(repo, "show", `${s.branch}:test/app.test.js`)).toBe("// ok");
  });

  it("the test builder is offered once, and never without the user's yes", async () => {
    for (const confirm of [true, false]) {
      const fake = wrongTest(false);
      const { io } = fakeIO();
      const asked: string[] = [];
      io.confirm = async (m) => asked.push(m) === 1 && confirm;
      const s = await startRun(
        { cwd: makeRepo(), requirement: "x", workflow: "build" },
        { runAgent: fake.runAgent, io },
      );
      expect(s.status).toBe("paused");
      expect(asked).toHaveLength(confirm ? 2 : 1); // offered once; "no" pauses
      expect(fake.of("test-builder")).toHaveLength(confirm ? 2 : 1);
    }
  });

  describe("typeCheck of a test task", () => {
    const typed = (typeCheck: string, agents: Record<string, Handler> = {}) =>
      fakeAgent({
        planner: plannerOf(TASKS.map((t) => (t.id === "t1" ? { ...t, typeCheck } : t))),
        ...agents,
      });
    const run = async (fake: ReturnType<typeof fakeAgent>, confirm = true) => {
      const repo = makeRepo();
      const asked: string[] = [];
      const { io } = fakeIO();
      io.confirm = async (m) => asked.push(m) > 0 && confirm;
      const s = await startRun(
        { cwd: repo, requirement: "x", workflow: "build" },
        { runAgent: fake.runAgent, io },
      );
      return { s, repo, asked };
    };
    const NO_WRONG = "! grep -q WRONG test/app.test.js || { echo TYPE-$((1+1)); exit 1; }";

    it("runs once the code exists, and the test builder fixes its test without a question", async () => {
      const fake = typed(`test -f src/app.js && ${NO_WRONG}`, {
        "test-builder": (o) =>
          write(
            o.cwd,
            "test/app.test.js",
            o.prompt.includes("TYPE-2") ? "// ok\n" : "// WRONG\n",
          ) as undefined,
      });
      const { s, repo, asked } = await run(fake);
      expect(s.status).toBe("done");
      expect(asked).toEqual([]);
      expect(fake.of("test-builder")).toHaveLength(2);
      expect(fake.of("test-builder")[1].prompt).toContain("test/app.test.js");
      expect(fake.of("backend-builder")).toHaveLength(2); // t2 and t3 only: no fixer
      expect(sh(repo, "show", `${s.branch}:test/app.test.js`)).toBe("// ok");
    });

    it("goes to the fixer if the test builder changes nothing, then to the user", async () => {
      for (const fixable of [true, false]) {
        const fake = typed("test -f src/typed.js || { echo TYPE-$((1+1)); exit 1; }", {
          "backend-builder": (o) => {
            if (!o.prompt.includes("TYPE-2"))
              return write(o.cwd, `src/${taskIdOf(o)}.js`, "1\n") as undefined;
            if (fixable) write(o.cwd, "src/typed.js", "1\n");
          },
        });
        const { s, asked } = await run(fake, false);
        expect(s.status).toBe(fixable ? "done" : "paused");
        expect(asked).toHaveLength(fixable ? 0 : 1);
      }
    });

    it("is dropped if the guardrails block it", async () => {
      const { s } = await run(typed("terraform apply"));
      expect(s.status).toBe("done");
      const tasks = JSON.parse(readArtifact(s, "tasks.json") ?? "[]") as Task[];
      expect(tasks.every((t) => !t.typeCheck)).toBe(true);
    });
  });

  it("a final command blocked by a wrong locked test gets the same offer", async () => {
    const repo = makeRepo();
    setConfig(
      repo,
      'commands: { test: "! grep -q WRONG test/app.test.js || { echo HIT-$((1+1)) app.test.js; exit 1; }" }\n',
    );
    const fake = wrongTest(true, false);
    const s = await startRun(
      { cwd: repo, requirement: "x", workflow: "build" },
      { runAgent: fake.runAgent, io: fakeIO().io },
    );
    expect(s.status).toBe("done");
    expect(sh(repo, "show", `${s.branch}:test/app.test.js`)).toBe("// ok");
  });

  describe("branch name", () => {
    const run = async (branch: string, repo = makeRepo()) => {
      const fake = fakeAgent({
        planner: () => ({
          output: { summary: "s", body: "B", tasks: TASKS, declined: [], branch },
        }),
      });
      const { io, gates } = fakeIO();
      const s = await startRun(
        { cwd: repo, requirement: "x", workflow: "feature" },
        { runAgent: fake.runAgent, io },
      );
      expect(s.status).toBe("done");
      expect(sh(repo, "log", "--format=%s", s.branch)).toContain("factory(t3)");
      return { s, repo, gates };
    };

    it("the planner's name is shown at the plan gate and used for the branch", async () => {
      const { s, repo, gates } = await run("feat/todo-list");
      expect(s.branch).toBe("feat/todo-list");
      expect(gates[1].details).toContain("Branch: feat/todo-list");
      expect(sh(repo, "branch", "--list", "factory/*")).toBe("");
      expect(loadState(repo, s.id).branch).toBe("feat/todo-list");
    });

    it("a name that is taken gets the run id added; the other branch is untouched", async () => {
      const repo = makeRepo();
      sh(repo, "branch", "feat/todo-list");
      const before = sh(repo, "rev-parse", "feat/todo-list");
      const { s } = await run("feat/todo-list", repo);
      expect(s.branch).toBe(`feat/todo-list-${s.id}`);
      expect(sh(repo, "rev-parse", "feat/todo-list")).toBe(before);
    });

    it.each(["main", "Feat/Todo", "feat/a b", "feat/../x", "-D/x", "factory/x", ""])(
      "an unusable name %j keeps factory/<id>",
      async (name) => {
        const { s } = await run(name);
        expect(s.branch).toBe(`factory/${s.id}`);
      },
    );

    it("a name git cannot create keeps factory/<id> and the run goes on", async () => {
      const repo = makeRepo();
      sh(repo, "branch", "feat"); // git can't have both feat and feat/x
      const { s } = await run("feat/todo-list", repo);
      expect(s.branch).toBe(`factory/${s.id}`);
    });

    it("resuming after a crash right after the rename finds the renamed branch", async () => {
      const repo = makeRepo();
      let calls = 0;
      const fake = fakeAgent({
        planner: () => ({
          output: { summary: "s", body: "B", tasks: TASKS, declined: [], branch: "fix/todo" },
        }),
      });
      const opts = { runAgent: fake.runAgent };
      const s = await startRun(
        { cwd: repo, requirement: "x", workflow: "build" },
        {
          ...opts,
          io: fakeIO({ pause: () => fake.of("test-builder").length > 0 && calls++ < 1 }).io,
        },
      );
      expect(s.status).toBe("paused");
      saveState({ ...s, branch: `factory/${s.id}` }); // as if the rename was never saved
      const r = await resumeRun(loadState(repo, s.id), { ...opts, io: fakeIO().io });
      expect(r.status).toBe("done");
      expect(r.branch).toBe("fix/todo");
    });
  });

  it("the planner may ask while drafting and while fixing findings, before the user sees the plan", async () => {
    const order: string[] = [];
    const fake = fakeAgent({
      planner: (o) => {
        order.push(`plan${o.interactive ? "+ask" : ""}`);
        return { output: { summary: "s", body: "B", tasks: TASKS, declined: [] } };
      },
      "reviewer-a": (_o, n) => {
        order.push("review");
        return { output: n === 1 ? finding("gap") : { verdict: "pass", findings: [] } };
      },
    });
    const { io } = fakeIO({
      gates: [{ action: "changes", notes: "smaller" }, { action: "approve" }],
      onGate: () => order.push("gate"),
    });
    await startRun(
      { cwd: makeRepo(), requirement: "x", workflow: "plan" },
      { runAgent: fake.runAgent, io },
    );
    expect(order).toEqual([
      "plan+ask",
      "review",
      "plan+ask",
      "review",
      "gate",
      "plan+ask",
      "review",
      "gate",
    ]);
  });

  describe("a check that is itself wrong", () => {
    const start = async (says: string, answers: boolean[]) => {
      const repo = makeRepo();
      const fake = fakeAgent({
        planner: plannerOf(withChecks({ t2: "echo OLD-RULE; false" })),
        "backend-builder": (o) => {
          const task = o.prompt.match(/"id": "(t\d)"/)?.[1];
          write(o.cwd, task === "t3" ? "src/util.js" : "src/app.js", "export {};\n");
          return { text: says };
        },
      });
      const asked: string[] = [];
      const { io } = fakeIO();
      io.confirm = async (m) => answers[asked.push(m) - 1] ?? false;
      const s = await startRun(
        { cwd: repo, requirement: "x", workflow: "build" },
        { runAgent: fake.runAgent, io },
      );
      const t2 = fake.of("backend-builder").filter((c) => c.prompt.includes('"id": "t2"'));
      return { s, asked, t2 };
    };

    it("the builder's corrected check runs if the user agrees, without a retry", async () => {
      const { s, asked, t2 } = await start("Tests are fine.\nCHECK: test -f src/app.js", [true]);
      expect(s.status).toBe("done");
      expect(asked).toHaveLength(1);
      for (const part of ["echo OLD-RULE; false", "test -f src/app.js", "OLD-RULE\n"])
        expect(asked[0]).toContain(part);
      expect(t2).toHaveLength(1);
    });

    it("a refused or blocked correction is not run", async () => {
      const no = await start("CHECK: test -f src/app.js", [false, false]);
      expect(no.s.status).toBe("paused");
      const blocked = await start("CHECK: kubectl delete pod x", [false]);
      expect(blocked.asked).toHaveLength(1);
      expect(blocked.asked[0]).not.toContain("[c]");
    });

    it("a retry that changes nothing ends the retries, and the question says why", async () => {
      const { s, asked, t2 } = await start("NOTHING-TO-FIX", [true]);
      expect(s.status).toBe("done");
      expect(t2).toHaveLength(2); // first try and one retry; maxRetries is 2
      expect(asked[0]).toContain("OLD-RULE");
      expect(asked[0]).toContain("NOTHING-TO-FIX");
    });
  });

  it("an overview that is too long is sent back once to be shortened", async () => {
    const repo = makeRepo();
    const fake = fakeAgent({
      architect: (_o, n) => ({
        output: { summary: "s", body: n === 1 ? "line\n".repeat(200) : "# Short" },
      }),
    });
    const s = await startRun(
      { cwd: repo, requirement: "x", workflow: "overview" },
      { runAgent: fake.runAgent, io: fakeIO().io },
    );
    expect(fake.of("architect")).toHaveLength(2);
    expect(fake.of("architect")[1].prompt).toContain("too long");
    expect(fake.of("architect")[1].resume).toBe("sess-architect-1");
    expect(readArtifact(s, "overview.md")).toBe("# Short");
  });

  describe("where a run starts", () => {
    const start = async (repo: string, confirm = true) => {
      const asked: string[] = [];
      const { io } = fakeIO();
      io.confirm = async (m) => asked.push(m) > 0 && confirm;
      const run = startRun(
        { cwd: repo, requirement: "x", workflow: "plan" },
        { runAgent: fakeAgent().runAgent, io },
      );
      return { run, asked };
    };
    const onBranch = (commits: number) => {
      const repo = makeRepo();
      sh(repo, "switch", "-q", "-c", "old-work");
      for (let i = 0; i < commits; i++) sh(repo, "commit", "-q", "--allow-empty", "-m", `c${i}`);
      return repo;
    };

    it("asks first when the branch has commits that main does not", async () => {
      const yes = await start(onBranch(2));
      expect((await yes.run).status).toBe("done");
      expect(yes.asked[0]).toMatch(/old-work.*2 commit.*main/);
      const no = await start(onBranch(2), false);
      await expect(no.run).rejects.toThrow("aborted");
    });

    it("says where it starts and asks nothing on main or a branch level with it", async () => {
      for (const repo of [makeRepo(), onBranch(0)]) {
        const { run, asked } = await start(repo);
        const s = await run;
        expect(asked).toEqual([]);
        expect(eventsOf(repo, s.id)).toMatch(/starting from (main|old-work)/);
      }
    });
  });

  describe("after a review fix", () => {
    const p1 = (issue: string): Verdict => ({
      verdict: "changes",
      findings: [
        { severity: "P1", issue, file: "src/app.js" },
        { severity: "P3", issue: `minor-${issue}`, file: "src/app.js" },
      ],
    });
    const start = async (
      onFix: (o: RunAgentOptions, n: number) => void,
      verdict: (n: number) => Verdict,
      confirm = true,
      test = "! grep -q BROKEN src/app.js",
    ) => {
      const repo = makeRepo();
      setConfig(repo, `commands: { test: "${test}" }\n`);
      let fixes = 0;
      const fake = fakeAgent({
        "code-reviewer": (_o, n) => ({ output: verdict(n) }),
        "backend-builder": (o) => {
          const task = o.prompt.match(/"id": "(t\d)"/)?.[1];
          if (task) write(o.cwd, task === "t2" ? "src/app.js" : "src/util.js", "export {};\n");
          else onFix(o, ++fixes);
          return { text: "FIXER-SAYS" };
        },
      });
      const asked: string[] = [];
      const { io } = fakeIO();
      io.confirm = async (m) => asked.push(m) > 0 && confirm;
      const s = await startRun(
        { cwd: repo, requirement: "x", workflow: "feature" },
        { runAgent: fake.runAgent, io },
      );
      return { s, repo, fake, asked };
    };

    it("the project commands run again, so a fix can't leave the branch broken", async () => {
      const { s, repo, fake } = await start(
        (o, n) => write(o.cwd, "src/app.js", n === 1 ? "BROKEN\n" : "// ok\n"),
        (n) => (n === 1 ? p1("wrong") : { verdict: "pass", findings: [] }),
      );
      expect(s.status).toBe("done");
      expect(sh(repo, "show", `${s.branch}:src/app.js`)).toBe("// ok");
      expect(fake.of("backend-builder").at(-1)?.prompt).toContain("fails on this branch");
      expect(fake.of("code-reviewer")).toHaveLength(2); // the second review saw the repaired code
    });

    it("a fix that changes nothing goes to the user, not to another review", async () => {
      const yes = await start(
        () => {},
        () => p1("wrong"),
      );
      expect(yes.s.status).toBe("done");
      expect(yes.fake.of("code-reviewer")).toHaveLength(1);
      expect(yes.asked).toHaveLength(1);
      expect(yes.asked[0]).toContain("FIXER-SAYS");
      const no = await start(
        () => {},
        () => p1("wrong"),
        false,
      );
      expect(no.s.status).toBe("paused");
    });

    it("a failing command the user accepted is not asked about or fixed again", async () => {
      const { s, asked, fake } = await start(
        (o, n) => write(o.cwd, "src/app.js", `// v${n}\n`),
        (n) => (n === 1 ? p1("wrong") : { verdict: "pass", findings: [] }),
        true,
        "test ! -e src/app.js",
      );
      expect(s.status).toBe("done");
      expect(asked).toHaveLength(1);
      expect(
        fake.of("backend-builder").filter((c) => c.prompt.includes("fails on this branch")),
      ).toHaveLength(2);
    });

    it("the summary lists findings still open after the last review", async () => {
      const { s } = await start(
        (o, n) => write(o.cwd, "src/app.js", `// v${n}\n`),
        (n) =>
          n === 1
            ? p1("first")
            : { verdict: "pass", findings: [{ severity: "P2", issue: "LEFT-OVER" }] },
      );
      const text = summaryLines(s).join("\n");
      expect(text).toContain("P2 code-reviewer: LEFT-OVER");
      expect(text).not.toContain("minor-first");
    });
  });

  it("builderFor: file owner, else a neighbour in the same part of the repo, else the fixer", () => {
    const task = (agent: string, ...files: string[]) => ({ ...TASKS[0], agent, files });
    const tasks = [
      task("test-builder", "api/tests/test_a.py", "web/src/cart.test.ts"),
      task("uiux-builder", "web/src/cart.ts"),
      task("backend-builder", "api/a.py"),
    ];
    const changed = tasks.flatMap((t) => t.files);
    const phase = { fixer: "infra-builder", testBuilder: "test-builder" };
    const who = (out: string) => builderFor(out, changed, tasks, phase);
    expect(who("web/src/cart.ts:3:1 error")).toBe("uiux-builder");
    expect(who("\u001b[31m./src/cart.ts\u001b[0m(3,1): error")).toBe("uiux-builder"); // printed from web/
    expect(who("web/src/cart.test.ts: not assignable")).toBe("uiux-builder");
    expect(who("api/tests/test_a.py:9: error")).toBe("backend-builder");
    expect(who("out of memory")).toBe("infra-builder");
  });

  it("a final failure goes to the builder whose file it names", async () => {
    const repo = makeRepo();
    setConfig(
      repo,
      "commands: { build: \"test -f src/ok.js || { echo 'app.js:3 broken'; exit 1; }\" }\n",
    );
    const wf = join(repo, ".factory", "workflows", "build.yaml");
    writeFileSync(
      wf,
      readFileSync(wf, "utf8").replace("backend-builder]", "backend-builder, architect]"),
    );
    sh(repo, "commit", "-qam", "workflow");
    const fake = fakeAgent({
      planner: plannerOf(TASKS.map((t) => (t.id === "t2" ? { ...t, agent: "architect" } : t))),
      architect: (o) =>
        write(
          o.cwd,
          o.prompt.includes("fails on this branch") ? "src/ok.js" : "src/app.js",
          "1\n",
        ) as undefined,
    });
    const s = await startRun(
      { cwd: repo, requirement: "x", workflow: "build" },
      { runAgent: fake.runAgent, io: fakeIO().io },
    );
    expect(s.status).toBe("done");
    expect(fake.of("architect")).toHaveLength(2);
    expect(fake.of("backend-builder")).toHaveLength(1); // only its own task
  });

  it("a final failure naming a locked test is offered to the test builder before the fixer runs", async () => {
    const repo = makeRepo();
    setConfig(
      repo,
      'commands: { test: "! grep -q WRONG test/app.test.js || { echo HIT-$((1+1)) app.test.js; exit 1; }" }\n',
    );
    const fake = wrongTest(true, false);
    await startRun(
      { cwd: repo, requirement: "x", workflow: "build" },
      { runAgent: fake.runAgent, io: fakeIO().io },
    );
    expect(
      fake.of("backend-builder").filter((c) => c.prompt.includes("fails on this branch")),
    ).toHaveLength(0);
  });

  it("yes/no questions and their answers are recorded", async () => {
    const repo = makeRepo();
    setConfig(repo, 'commands: { build: "false" }\n');
    const s = await startRun(
      { cwd: repo, requirement: "x", workflow: "build" },
      { runAgent: fakeAgent().runAgent, io: fakeIO({ confirm: false }).io },
    );
    expect(eventsOf(repo, s.id)).toMatch(
      /"status":"answered","title":"[^"]*still fails","action":"pause"/,
    );
  });

  it("errors.log says which step failed and keeps the failing command's output", async () => {
    const repo = makeRepo();
    setConfig(repo, 'commands: { build: "echo BUILD-OUT; false", test: "true" }\n');
    const errorsOf = (id: string) =>
      readFileSync(join(repo, ".factory", "runs", id, "errors.log"), "utf8");
    const s = await startRun(
      { cwd: repo, requirement: "x", workflow: "build" },
      { runAgent: fakeAgent().runAgent, io: fakeIO({ confirm: false }).io },
    );
    expect(errorsOf(s.id)).toMatch(/phase build.*final build.*BUILD-OUT/s);

    const crash = fakeAgent({ planner: () => ({ ok: false, error: "PLANNER-DOWN" }) });
    const f = await startRun(
      { cwd: repo, requirement: "x", workflow: "build" },
      { runAgent: crash.runAgent, io: fakeIO().io },
    );
    expect(f.status).toBe("paused"); // the user was asked, and it can be resumed
    expect(errorsOf(f.id)).toMatch(/phase plan.*PLANNER-DOWN/s);
  });

  it("a plan that misses the fixed format goes back to the planner once", async () => {
    const repo = makeRepo();
    const fake = fakeAgent({
      planner: () => ({ output: { summary: "s", body: "no format", tasks: TASKS, declined: [] } }),
    });
    fake.rawPlans = true;
    const s = await startRun(
      { cwd: repo, requirement: "x", workflow: "build" },
      { runAgent: fake.runAgent, io: fakeIO().io },
    );
    expect(s.status).toBe("done"); // never blocks the run
    expect(fake.of("planner")).toHaveLength(2);
    expect(fake.of("planner")[1].prompt).toContain('missing section "In short"');
    expect(fake.of("planner")[1].resume).toBe("sess-planner-1");
    // Another answer format would throw away the session's prompt cache.
    expect(fake.of("planner")[1].schema).toBe(fake.of("planner")[0].schema);
  });

  it("a plan sent back for its format keeps its tasks", async () => {
    const fake = fakeAgent({
      planner: (_o, n) => ({
        output:
          n === 1
            ? { summary: "s", body: "no format", tasks: TASKS, declined: [] }
            : { summary: "s2", body: "SHORTER", tasks: [], declined: [], commands: {}, branch: "" },
      }),
    });
    fake.rawPlans = true;
    const s = await startRun(
      { cwd: makeRepo(), requirement: "x", workflow: "plan" },
      { runAgent: fake.runAgent, io: fakeIO().io },
    );
    expect(readArtifact(s, "plan.md")).toBe("SHORTER");
    expect(JSON.parse(readArtifact(s, "tasks.json") ?? "")).toHaveLength(TASKS.length);
  });

  const LIMIT = "You've hit your 5-hour limit · resets 2:50am";
  const limited = { ok: false, error: "x", limit: LIMIT };

  it("a usage limit pauses the run at once, and resume finishes it", async () => {
    const repo = makeRepo();
    const fake = fakeAgent({
      "test-builder": (o, n) => {
        if (n === 1) return limited;
        write(o.cwd, "test/app.test.js", "// acceptance\n");
      },
    });
    const asked: string[] = [];
    const { io } = fakeIO();
    io.confirm = async (m) => asked.push(m) > 0;
    const deps = { runAgent: fake.runAgent, io };
    const s = await startRun({ cwd: repo, requirement: "x", workflow: "build" }, deps);
    expect(s.status).toBe("paused");
    expect(s.note).toContain(LIMIT);
    expect(fake.of("test-builder")).toHaveLength(1); // no retries
    expect(asked).toEqual([]);
    const again = await resumeRun(loadState(repo, s.id), deps);
    expect(again.status).toBe("done");
    expect(sh(repo, "show", `${again.branch}:test/app.test.js`)).toBe("// acceptance");
  });

  it("a usage limit during parallel tasks keeps the ones that finished", async () => {
    const repo = makeRepo();
    const tasks = TASKS.map((t) => (t.id === "t3" ? { ...t, deps: ["t1"] } : t));
    let hit = false;
    const built: string[] = [];
    const fake = fakeAgent({
      planner: () => ({ output: { summary: "s", body: "b", tasks, declined: [] } }),
      "backend-builder": (o) => {
        const id = o.prompt.match(/"id": "(t\d)"/)?.[1] ?? "";
        if (id === "t3" && !hit) {
          hit = true;
          return limited;
        }
        built.push(id);
        write(o.cwd, id === "t2" ? "src/app.js" : "src/util.js", "export {};\n");
      },
    });
    const deps = { runAgent: fake.runAgent, io: fakeIO().io };
    const s = await startRun({ cwd: repo, requirement: "x", workflow: "parallel" }, deps);
    expect(s.status).toBe("paused");
    const again = await resumeRun(loadState(repo, s.id), deps);
    expect(again.status).toBe("done");
    expect(built).toEqual(["t2", "t3"]); // t2 is not paid for twice
    expect(sh(repo, "show", `${again.branch}:src/app.js`)).toBe("export {};");
    expect(sh(repo, "show", `${again.branch}:src/util.js`)).toBe("export {};");
  });

  it("a task that wrote nothing says so, names who needs it, and stays listed as unfinished", async () => {
    const repo = makeRepo();
    const fake = fakeAgent({ "test-builder": () => ({ ok: false, error: "boom" }) });
    const asked: string[] = [];
    const { io } = fakeIO();
    io.confirm = async (m) => asked.push(m) > 0;
    const s = await startRun(
      { cwd: repo, requirement: "x", workflow: "build" },
      { runAgent: fake.runAgent, io },
    );
    expect(asked[0]).toContain("Task t1 wrote no files");
    expect(s.build?.unfinished).toEqual({ t1: "wrote no files" });
    expect(summaryLines(s).join("\n")).toMatch(/left failing.*t1: wrote no files/s);
  });

  it("AC-13: a failing baseline test is not auto-fixed", async () => {
    const repo = makeRepo();
    setConfig(repo, 'commands: { build: "true", test: "false" }\n');
    const fake = fakeAgent();
    const s = await startRun(
      { cwd: repo, requirement: "x", workflow: "build" },
      { runAgent: fake.runAgent, io: fakeIO().io },
    );
    expect(s.build?.baselineTestsPass).toBe(false);
    expect(fake.of("backend-builder").some((c) => c.prompt.includes("fails on this branch"))).toBe(
      false,
    );
    expect(eventsOf(repo, s.id)).toContain("not auto-fixing");
  });

  it("AC-14/AC-15: a wave runs at most 2 tasks at once by default", async () => {
    const repo = makeRepo();
    const ids = ["a", "b", "c", "d"];
    const tasks: Task[] = ids.map((id) => ({
      id,
      title: `task ${id}`,
      agent: "backend-builder",
      deps: [],
      files: [`src/${id}.js`],
      description: "",
      acceptance: [],
    }));
    const fake = fakeAgent({
      planner: plannerOf(tasks),
      "backend-builder": (o) => {
        write(o.cwd, `src/${taskIdOf(o)}.js`, "export {};\n");
      },
    });
    let active = 0;
    let peak = 0;
    const runAgent = (async (o: RunAgentOptions) => {
      if (o.agent.name !== "backend-builder") return fake.runAgent(o);
      active++;
      peak = Math.max(peak, active);
      try {
        await new Promise((r) => setTimeout(r, 100));
        return await fake.runAgent(o);
      } finally {
        active--;
      }
    }) as RunAgent;
    const s = await startRun(
      { cwd: repo, requirement: "x", workflow: "parallel" },
      { runAgent, io: fakeIO().io },
    );
    expect(s.status).toBe("done");
    expect(peak).toBeLessThanOrEqual(2);
    expect(peak).toBe(2);
    const log = sh(repo, "log", "--format=%s", s.branch);
    for (const id of ids) expect(log).toContain(`factory(${id})`);
    expect(s.build?.taskIndex).toBe(4);
  });

  it("AC-18: task checks run with a scrubbed environment", async () => {
    const repo = makeRepo();
    const fake = fakeAgent({ planner: plannerOf(withChecks({ t2: 'test -z "$FAKE_SECRET"' })) });
    process.env.FAKE_SECRET = "shh";
    try {
      const s = await startRun(
        { cwd: repo, requirement: "x", workflow: "build" },
        { runAgent: fake.runAgent, io: fakeIO().io },
      );
      expect(s.status).toBe("done");
      const t2Calls = fake.of("backend-builder").filter((c) => taskIdOf(c) === "t2");
      expect(t2Calls).toHaveLength(1);
    } finally {
      delete process.env.FAKE_SECRET;
    }
  });
});

describe("edit at gate", () => {
  const plan = (body: string, tasks: Task[] = TASKS): Partial<AgentResult> => ({
    output: { summary: "s", body, tasks, declined: [] },
  });
  const eventsOf = (repo: string, id: string): FactoryEvent[] =>
    readFileSync(join(repo, ".factory", "runs", id, "events.jsonl"), "utf8")
      .split("\n")
      .filter(Boolean)
      .map((l) => JSON.parse(l) as FactoryEvent);
  const regenTask = (extra: Partial<Task> = {}): Task => ({
    id: "r1",
    title: "regen",
    agent: "backend-builder",
    deps: [],
    files: ["src/r1.js"],
    description: "",
    acceptance: [],
    ...extra,
  });
  const editAt =
    (edits: Record<number, string>) =>
    (req: GateRequest, i: number): void => {
      if (edits[i] !== undefined) writeFileSync(req.path, edits[i]);
    };
  const planRun = (repo: string) => ({ cwd: repo, requirement: "x", workflow: "plan" });

  it("AC-1: plain approve of the plan accepts it unchanged", async () => {
    const repo = makeRepo();
    const fake = fakeAgent();
    const { io, gates } = fakeIO();
    const s = await startRun(planRun(repo), { runAgent: fake.runAgent, io });
    expect(s.status).toBe("done");
    expect(fake.of("planner")).toHaveLength(1);
    expect(fake.of("reviewer-a")).toHaveLength(1);
    expect(fake.of("reviewer-b")).toHaveLength(1);
    expect(readArtifact(s, "plan.md")).toBe(readFileSync(gates[0].path, "utf8"));
    expect(s.artifacts["plan.md"]).toBe(1);
  });

  it("AC-2/3/5/7/8, FR-9: approving an edited plan regenerates it and reopens the gate", async () => {
    const repo = makeRepo();
    const fake = fakeAgent({
      planner: (_o, n) => (n === 1 ? plan("PLAN-BODY") : plan("REGEN-BODY", [regenTask()])),
    });
    const { io, gates } = fakeIO({ onGate: editAt({ 0: "EDITED PLAN\n" }) });
    const s = await startRun(planRun(repo), { runAgent: fake.runAgent, io });
    expect(s.status).toBe("done");
    const planner = fake.of("planner");
    expect(planner).toHaveLength(2);
    expect(planner[1].resume).toBe("sess-planner-1");
    expect(planner[1].prompt).toContain("EDITED PLAN");
    expect(fake.of("reviewer-a")).toHaveLength(2);
    expect(s.artifacts["plan.md"]).toBe(2);
    expect(s.artifacts["tasks.json"]).toBe(2);
    expect(readArtifact(s, "plan.md")).toMatch(/^REGEN-BODY\n/);
    const tasks = JSON.parse(readArtifact(s, "tasks.json") ?? "[]") as Task[];
    expect(tasks.map((t) => t.id)).toEqual(["r1"]);
    expect(gates).toHaveLength(2);
    expect(gates[1].path).toMatch(/plan\.v2\.md$/);
    expect(gates[1].prevPath).toMatch(/plan\.v1\.md$/);
    expect(readFileSync(gates[1].prevPath as string, "utf8")).toBe("EDITED PLAN\n");
    const events = eventsOf(repo, s.id);
    expect(
      events.some(
        (e) => e.type === "gate" && e.data?.status === "decided" && e.data?.edited === true,
      ),
    ).toBe(true);
    expect(
      events.some((e) => e.type === "log" && JSON.stringify(e).includes("edited at gate")),
    ).toBe(true);
  });

  it("AC-4: a blocked check in the regenerated plan is dropped as usual", async () => {
    const repo = makeRepo();
    const fake = fakeAgent({
      planner: (_o, n) =>
        n === 1 ? plan("PLAN-BODY") : plan("REGEN-BODY", [regenTask({ check: "aws s3 ls" })]),
    });
    const { io } = fakeIO({ onGate: editAt({ 0: "EDITED PLAN\n" }) });
    const s = await startRun(planRun(repo), { runAgent: fake.runAgent, io });
    expect(s.status).toBe("done");
    const tasks = JSON.parse(readArtifact(s, "tasks.json") ?? "[]") as Record<string, unknown>[];
    expect(tasks.map((t) => t.id)).toEqual(["r1"]);
    expect("check" in tasks[0]).toBe(false);
    expect(JSON.stringify(eventsOf(repo, s.id))).toContain("dropped check for task r1");
  });

  it("AC-6: the review round count restarts after an edit and unchecked answers are shown", async () => {
    const repo = makeRepo();
    const fake = fakeAgent({
      "reviewer-a": (_o, n) => ({
        output: n === 1 ? { verdict: "pass", findings: [] } : finding(`issue ${n}`),
      }),
    });
    const { io, gates } = fakeIO({ onGate: editAt({ 0: "EDITED PLAN\n" }) });
    const s = await startRun(planRun(repo), { runAgent: fake.runAgent, io });
    expect(s.status).toBe("done");
    const planner = fake.of("planner");
    expect(planner).toHaveLength(5); // draft, edit, two fixes, settle
    expect(planner[2].resume).toBe("sess-planner-2");
    expect(planner[4].resume).toBe("sess-planner-4");
    expect(planner[4].prompt).toContain("never undo what the user wrote");
    expect(fake.of("reviewer-a")).toHaveLength(4);
    const details = gates[1].details ?? [];
    expect(
      details.some((l) => l.includes("Stopped after round 3") && l.includes("max rounds")),
    ).toBe(true);
    expect(details).toContain(
      "The planner answered these last, and no reviewer has checked the answer:",
    );
    const rounds = eventsOf(repo, s.id)
      .filter((e) => e.type === "phase_start" && e.phase === "plan")
      .map((e) => e.data?.round);
    expect(rounds).toEqual([1, 1, 2, 3]);
  });

  it("AC-9: a second edit is diffed against the latest revision and the baseline moves", async () => {
    const repo = makeRepo();
    const fake = fakeAgent();
    const { io, gates } = fakeIO({ onGate: editAt({ 0: "EDIT ONE", 1: "EDIT TWO" }) });
    const s = await startRun(planRun(repo), { runAgent: fake.runAgent, io });
    expect(s.status).toBe("done");
    const planner = fake.of("planner");
    expect(planner).toHaveLength(3);
    expect(planner[2].resume).toBe("sess-planner-2");
    expect(planner[2].prompt).toContain("EDIT TWO");
    expect(gates).toHaveLength(3);
    expect(gates[2].path).toMatch(/plan\.v3\.md$/);
    expect(gates[2].prevPath).toMatch(/plan\.v2\.md$/);
  });

  it("AC-10: an edit survives pause and resume at the gate", async () => {
    const repo = makeRepo();
    const fake = fakeAgent();
    const first = fakeIO({
      gates: [{ action: "quit" }],
      onGate: editAt({ 0: "EDIT BEFORE QUIT" }),
    });
    const s = await startRun(planRun(repo), { runAgent: fake.runAgent, io: first.io });
    expect(s.status).toBe("paused");
    const r = await resumeRun(loadState(repo, s.id), { runAgent: fake.runAgent, io: fakeIO().io });
    expect(r.status).toBe("done");
    const planner = fake.of("planner");
    expect(planner).toHaveLength(2);
    expect(planner[1].prompt).toContain("EDIT BEFORE QUIT");
  });

  it("AC-11: an edit reverted to the original bytes counts as unedited", async () => {
    const repo = makeRepo();
    const fake = fakeAgent();
    const { io } = fakeIO({
      onGate: (req) => {
        const original = readFileSync(req.path);
        writeFileSync(req.path, "temporary change");
        writeFileSync(req.path, original);
      },
    });
    const s = await startRun(planRun(repo), { runAgent: fake.runAgent, io });
    expect(s.status).toBe("done");
    expect(fake.of("planner")).toHaveLength(1);
  });

  it("AC-12: an edit at a plain agent gate is accepted as today", async () => {
    const repo = makeRepo();
    const fake = fakeAgent();
    const { io } = fakeIO({ onGate: editAt({ 0: "MY OVERVIEW" }) });
    const s = await startRun(
      { cwd: repo, requirement: "x", workflow: "overview" },
      { runAgent: fake.runAgent, io },
    );
    expect(s.status).toBe("done");
    expect(fake.of("architect")).toHaveLength(1);
    expect(readArtifact(s, "overview.md")).toBe("MY OVERVIEW");
  });

  it("AC-13: a failed regeneration pauses the run and keeps the user's edit", async () => {
    const repo = makeRepo();
    const fake = fakeAgent({
      planner: (_o, n) => (n === 2 ? { ok: false, error: "boom" } : plan("PLAN-BODY")),
    });
    const { io, gates } = fakeIO({ onGate: editAt({ 0: "EDITED PLAN\n" }) });
    const s = await startRun(planRun(repo), { runAgent: fake.runAgent, io });
    expect(s.status).toBe("paused");
    expect(s.note).toBe("planner could not finish the plan step");
    expect(s.problem?.cause[0]).toContain("boom");
    expect(readFileSync(gates[0].path, "utf8")).toBe("EDITED PLAN\n");
  });
});

/** Answers problems from a script, then pauses; keeps what was shown. */
function scripted(answers: (ProblemAction | { say: string } | ((p: Problem) => ProblemAction))[]) {
  const shown: Problem[] = [];
  const { io } = fakeIO();
  let open = 0;
  let most = 0;
  io.problem = async (p): Promise<ProblemAnswer> => {
    most = Math.max(most, ++open);
    shown.push(p);
    await new Promise((r) => setTimeout(r, 5));
    open--;
    const a = answers.shift() ?? "pause";
    if (typeof a === "function") return { action: a(p) };
    return typeof a === "string" ? { action: a } : { action: "message", message: a.say };
  };
  return { io, shown, most: () => most };
}

describe("problems: the user decides", () => {
  const start = async (
    fake: ReturnType<typeof fakeAgent>,
    answers: Parameters<typeof scripted>[0],
    o: { workflow?: string; config?: string } = {},
  ) => {
    const repo = makeRepo();
    if (o.config) setConfig(repo, o.config);
    const user = scripted(answers);
    const deps = { runAgent: fake.runAgent, io: user.io };
    const s = await startRun(
      { cwd: repo, requirement: "x", workflow: o.workflow ?? "build" },
      deps,
    );
    return { s, repo, ...user, deps };
  };
  const actions = (p: Problem) => p.choices.map((c) => c.action);
  const t2of = (fake: ReturnType<typeof fakeAgent>) =>
    fake.of("backend-builder").filter((c) => c.prompt.includes('"id": "t2"'));
  /** t2's builder writes something new each time; its check passes only once it was told MAGIC. */
  const stubborn = () => {
    const fake = fakeAgent({
      planner: plannerOf(
        withChecks({ t2: "grep -q MAGIC src/app.js || { echo error: NO-MAGIC; exit 1; }" }),
      ),
      "backend-builder": (o, n) => {
        if (!o.prompt.includes('"id": "t2"')) return void write(o.cwd, "src/util.js", "x\n");
        write(o.cwd, "src/app.js", o.prompt.includes("use MAGIC") ? "MAGIC\n" : `v${n}\n`);
        return { text: "I tried.\nFIX: tell me the magic word" };
      },
    });
    return fake;
  };

  it("a message reaches the same builder with 2 fresh retries, as often as the user likes", async () => {
    const fake = stubborn();
    const { s, shown } = await start(fake, [{ say: "try harder" }, { say: "use MAGIC" }]);
    expect(s.status).toBe("done");
    expect(shown).toHaveLength(2);
    expect(shown[0].what).toBe("Task t2 still fails its check");
    expect(shown[0].cause[0]).toBe("error: NO-MAGIC");
    expect(shown[0].fixes[0]).toBe("backend-builder suggests: tell me the magic word");
    // 1 + 2 retries, the message + 2 retries, the second message
    const calls = t2of(fake);
    expect(calls).toHaveLength(7);
    expect(calls[3].prompt).toContain("try harder");
    expect(calls[3].resume).toBeDefined();
    expect(s.build?.unfinished?.t2).toBeUndefined();
  });

  it("trying again without a message checks first, so a fix made by hand costs nothing", async () => {
    const fake = stubborn();
    const { s, repo } = await start(fake, [
      () => {
        write(t2of(fake)[0].cwd, "src/app.js", "MAGIC by hand\n");
        return "retry";
      },
    ]);
    expect(s.status).toBe("done");
    expect(t2of(fake)).toHaveLength(3); // the first try and 2 retries, none after the hand fix
    expect(sh(repo, "show", `${s.branch}:src/app.js`)).toBe("MAGIC by hand");
  });

  it("nothing is accepted that was not offered: a refused commit, or a planner that failed", async () => {
    const down = fakeAgent({ planner: () => ({ ok: false, error: "PLANNER-DOWN" }) });
    const r = await start(down, ["accept"]);
    expect(r.s.status).toBe("paused");
    expect(actions(r.shown[0])).toEqual(["message", "retry", "pause"]);
    expect(r.s.problem?.cause[0]).toContain("PLANNER-DOWN");
  });

  it("a planner that failed goes on after a message", async () => {
    const fake = fakeAgent({
      planner: (o, n) =>
        n === 1
          ? { ok: false, error: "error_max_turns" }
          : { output: { summary: "s", body: "b", tasks: TASKS, declined: [] }, text: o.prompt },
    });
    const { s, shown } = await start(fake, [{ say: "KEEP-IT-SHORT" }]);
    expect(s.status).toBe("done");
    expect(shown[0].cause[0]).toContain("ran out of steps");
    expect(fake.of("planner")[1].prompt).toContain("KEEP-IT-SHORT");
    expect(fake.of("planner")[1].resume).toBe("sess-planner-1");
  });

  it("a crashed code reviewer is never skipped silently; trying again runs only that reviewer", async () => {
    const fake = fakeAgent({
      "code-reviewer": (_o, n) => (n === 1 ? { ok: false, error: "x" } : undefined),
    });
    const pass = { verdict: "pass", findings: [] };
    const run = fake.runAgent;
    fake.runAgent = (async (o: RunAgentOptions) => {
      const r = await run(o);
      return o.agent.name === "code-reviewer" && r.ok ? { ...r, output: pass } : r;
    }) as RunAgent;
    const { s, shown } = await start(fake, ["retry"], { workflow: "feature" });
    expect(s.status).toBe("done");
    expect(shown.map((p) => p.what)).toEqual(["code-reviewer did not finish its review"]);
    expect(fake.of("code-reviewer")).toHaveLength(2);
  });

  it("an accepted final failure stays in the summary, and a message goes to the fixer", async () => {
    const config = 'commands: { build: "echo error: BOOM; false", test: "true" }\n';
    const fake = fakeAgent();
    const { s, shown } = await start(fake, [{ say: "LOOK-AT-X" }, "accept"], { config });
    expect(s.status).toBe("done");
    expect(shown.map((p) => p.what)).toEqual([
      "The final build command still fails",
      "The final build command still fails",
    ]);
    const fixes = fake
      .of("backend-builder")
      .filter((c) => c.prompt.includes("fails on this branch"));
    expect(fixes).toHaveLength(5); // 2 tries, then the message and 2 more
    expect(fixes[2].prompt).toContain("LOOK-AT-X");
    expect(summaryLines(s).join("\n")).toContain("final build: error: BOOM");
  });

  it("a fix made by hand at a final failure is committed", async () => {
    const repo = makeRepo();
    setConfig(repo, 'commands: { build: "test -f by-hand.txt", test: "true" }\n');
    const fake = fakeAgent();
    const { io } = fakeIO();
    io.problem = async () => {
      write(fake.of("backend-builder")[0].cwd, "by-hand.txt", "mine\n");
      return { action: "retry" };
    };
    const deps = { runAgent: fake.runAgent, io };
    const s = await startRun({ cwd: repo, requirement: "x", workflow: "build" }, deps);
    expect(s.status).toBe("done");
    expect(sh(repo, "show", `${s.branch}:by-hand.txt`)).toBe("mine");
  });

  it("with maxRetries 0 a message still reaches the agent", async () => {
    const repo = makeRepo();
    write(
      repo,
      ".factory/workflows/zero.yaml",
      "phases:\n  - { id: plan, type: egm, elephant: planner, goldfish: [reviewer-a] }\n  - { id: build, type: implement, builders: [test-builder, backend-builder], maxRetries: 0 }\n",
    );
    sh(repo, "add", "-A");
    sh(repo, "commit", "-q", "-m", "wf");
    const fake = stubborn();
    const { io, shown } = scripted([{ say: "use MAGIC" }]);
    const deps = { runAgent: fake.runAgent, io };
    const s = await startRun({ cwd: repo, requirement: "x", workflow: "zero" }, deps);
    expect(s.status).toBe("done");
    expect(shown).toHaveLength(1);
  });

  it("parallel failures are asked one at a time, and pausing at one asks nothing more", async () => {
    const tasks = withChecks({ t2: "echo error: T2; false", t3: "echo error: T3; false" }).map(
      (t) => (t.id === "t3" ? { ...t, deps: ["t1"] } : t),
    );
    const both = await start(fakeAgent({ planner: plannerOf(tasks) }), ["accept", "accept"], {
      workflow: "parallel",
    });
    expect(both.s.status).toBe("done");
    expect(both.shown).toHaveLength(2);
    expect(both.most()).toBe(1);
    const one = await start(fakeAgent({ planner: plannerOf(tasks) }), ["pause"], {
      workflow: "parallel",
    });
    expect(one.s.status).toBe("paused");
    expect(one.shown).toHaveLength(1);
    expect(one.s.problem?.what).toBe(one.shown[0].what);
    expect(one.s.note).toBe(one.shown[0].what);
  });

  it("what the user told an agent survives pause and resume", async () => {
    const fake = stubborn();
    const { s, repo, deps } = await start(fake, [{ say: "REMEMBER-ME" }, "pause"]);
    expect(s.status).toBe("paused");
    const before = t2of(fake).length;
    await resumeRun(loadState(repo, s.id), deps);
    expect(t2of(fake)[before].prompt).toContain("REMEMBER-ME");
    expect(loadState(repo, s.id).problem?.what).toBe("Task t2 still fails its check");
  });

  it("the budget question is answered once: go on, or pause", async () => {
    const costly = () =>
      fakeAgent({
        "test-builder": (o) => (write(o.cwd, "test/app.test.js", "//\n"), { costUsd: 99 }),
      });
    const go = await start(costly(), ["accept"], { config: "budgetUsd: 5\n" });
    expect(go.s.status).toBe("done");
    expect(go.shown).toHaveLength(1);
    expect(go.shown[0].what).toContain("$5 budget");
    const stop = await start(costly(), ["pause"], { config: "budgetUsd: 5\n" });
    expect(stop.s.status).toBe("paused");
  });

  it("the complete output is kept in the problem's file", async () => {
    const long = "for i in $(seq 1 3000); do echo line-$i; done; echo error: LAST; false";
    const fake = fakeAgent({ planner: plannerOf(withChecks({ t2: long })) });
    const { shown } = await start(fake, ["pause"]);
    const text = readFileSync(shown[0].file, "utf8");
    expect(text).toContain("line-1\n");
    expect(text).toContain("line-3000\nerror: LAST");
    expect(shown[0].cause).toEqual(["error: LAST"]);
  });

  it("a second test correction keeps the first one, and the builder still can't touch tests", async () => {
    const tasks = withChecks({
      t2: "! grep -l WRONG test/*.test.js | sed 's/^/error: /' | grep .",
    }).map((t) => (t.id === "t1" ? { ...t, files: ["test/a.test.js", "test/b.test.js"] } : t));
    const fake = fakeAgent({
      planner: plannerOf(tasks),
      "test-builder": (o, n) => {
        if (n === 1) for (const f of ["a", "b"]) write(o.cwd, `test/${f}.test.js`, "WRONG\n");
        else write(o.cwd, `test/${n === 2 ? "a" : "b"}.test.js`, "right\n");
      },
      "backend-builder": (o, n) => {
        if (!o.prompt.includes('"id": "t2"')) return void write(o.cwd, "src/util.js", "x\n");
        write(o.cwd, "src/app.js", `v${n}\n`);
        write(o.cwd, "test/a.test.js", "WRONG cheat\n"); // e.g. through Bash
      },
    });
    const { s, repo, shown } = await start(fake, ["tests", "retry", "tests"]);
    expect(s.status).toBe("done");
    expect(shown.map((p) => actions(p).includes("tests"))).toEqual([true, false, true]);
    for (const f of ["a", "b"])
      expect(sh(repo, "show", `${s.branch}:test/${f}.test.js`)).toBe("right");
  });

  it("a commit that git refuses can't be accepted, only fixed", async () => {
    const fake = fakeAgent();
    const repo = makeRepo();
    write(
      repo,
      ".git/hooks/pre-commit",
      "#!/bin/sh\nif [ -f src/app.js ] && ! grep -q OK src/app.js; then echo 'error: HOOK'; exit 1; fi\n",
    );
    chmodSync(join(repo, ".git/hooks/pre-commit"), 0o755);
    const { io, shown } = scripted(["accept"]);
    const s = await startRun(
      { cwd: repo, requirement: "x", workflow: "build" },
      { runAgent: fake.runAgent, io },
    );
    expect(s.status).toBe("paused");
    expect(shown).toHaveLength(1);
    expect(shown[0].cause).toEqual(["error: HOOK"]);
    expect(actions(shown[0])).toEqual(["message", "retry", "pause"]);
  });

  it("no to a wrong locked test lets the fixer try, as an unattended run needs", async () => {
    const repo = makeRepo();
    setConfig(
      repo,
      'commands: { build: "test ! -f src/app.js || { echo error: app.test.js; false; }" }\n',
    );
    const fake = fakeAgent();
    const { io } = fakeIO({ confirm: false });
    const deps = { runAgent: fake.runAgent, io };
    const s = await startRun({ cwd: repo, requirement: "x", workflow: "build" }, deps);
    expect(s.status).toBe("paused");
    const fixes = fake
      .of("backend-builder")
      .filter((c) => c.prompt.includes("fails on this branch"));
    expect(fixes).toHaveLength(2);
    expect(fake.of("test-builder")).toHaveLength(1);
  });
});

describe("smaller revisions and reviews", () => {
  const minor = { verdict: "pass", findings: [{ severity: "P2", issue: "MINOR" }] };
  const nothing = { summary: "", body: "", tasks: [], declined: [], commands: {}, branch: "" };
  const change = (...edits: PlanEdit[]) => ({ output: { ...nothing, edits } });
  const draft = { output: { summary: "s", body: "DRAFT", tasks: TASKS, declined: [] } };
  const good: PlanEdit = { field: "body", old: "DRAFT", new: "FINAL" };
  const bad: PlanEdit = { field: "body", old: "NOT THERE", new: "x" };
  const planOnly = async (fake: ReturnType<typeof fakeAgent>, answers: ProblemAction[] = []) => {
    const user = scripted(answers);
    const deps = { runAgent: fake.runAgent, io: user.io };
    const s = await startRun({ cwd: makeRepo(), requirement: "x", workflow: "plan" }, deps);
    return { s, ...user };
  };

  it("a settling revision holds only edits; plan.md and tasks.json get them", async () => {
    const title: PlanEdit = {
      task: "t2",
      field: "title",
      old: TASKS[1].title,
      new: "BETTER TITLE",
    };
    const fake = fakeAgent({
      planner: (_o, n) => (n === 1 ? draft : change(good, title)),
      "reviewer-a": () => ({ output: minor }),
    });
    const { s } = await planOnly(fake);
    expect(s.status).toBe("done");
    expect(fake.of("planner")).toHaveLength(2); // the blank body is not sent back for its format
    expect(fake.of("planner")[1].schema).toBe(fake.of("planner")[0].schema); // keeps the prompt cache
    expect(readArtifact(s, "plan.md")).toContain("FINAL");
    const tasks = JSON.parse(readArtifact(s, "tasks.json") ?? "[]") as Task[];
    expect(tasks.map((t) => t.id)).toEqual(TASKS.map((t) => t.id));
    expect(tasks[1].title).toBe("BETTER TITLE");
  });

  it("an edit that does not fit is sent back once in the same session, then the user decides", async () => {
    const once = fakeAgent({
      planner: (_o, n) => (n === 1 ? draft : change(n === 2 ? bad : good)),
      "reviewer-a": () => ({ output: minor }),
    });
    const a = await planOnly(once);
    expect(a.s.status).toBe("done");
    expect(a.shown).toHaveLength(0);
    expect(once.of("planner")[2].prompt).toContain("NOT THERE");
    expect(once.of("planner")[2].resume).toBe("sess-planner-2");

    const often = fakeAgent({
      planner: (_o, n) => (n === 1 ? draft : change(n < 4 ? bad : good)),
      "reviewer-a": () => ({ output: minor }),
    });
    const b = await planOnly(often, ["retry"]);
    expect(b.s.status).toBe("done");
    expect(b.shown.map((p) => p.what)).toEqual(["planner's changes do not fit the plan"]);
    expect(readArtifact(b.s, "plan.md")).toContain("FINAL");
  });

  it("a planner that crashes after a bad edit asks the user, and a new session gets plan and tasks", async () => {
    const fake = fakeAgent({
      planner: (_o, n) =>
        n === 1
          ? draft
          : n === 2
            ? change(bad)
            : n < 5
              ? { ok: false, error: "boom", sessionId: undefined }
              : change(good),
      "reviewer-a": () => ({ output: minor }),
    });
    const { s, shown } = await planOnly(fake, ["retry", "retry"]);
    expect(s.status).toBe("done");
    expect(shown).toHaveLength(2);
    const last = fake.of("planner")[4];
    expect(last.resume).toBeUndefined();
    expect(last.prompt).toContain("DRAFT");
    expect(last.prompt).toContain('"id": "t2"');
    expect(last.prompt).toContain("NOT THERE");
  });

  /** A build whose code reviewer blocks once; all three built-in reviewers run. */
  const reviewed = async (o: { big?: boolean; crash?: boolean } = {}) => {
    const repo = makeRepo();
    write(
      repo,
      ".factory/workflows/three.yaml",
      "phases:\n  - { id: plan, type: egm, elephant: planner, goldfish: [reviewer-a] }\n  - { id: build, type: implement, builders: [test-builder, backend-builder], reviewers: [code-reviewer, quality-reviewer, security-reviewer] }\n",
    );
    sh(repo, "add", "-A");
    sh(repo, "commit", "-q", "-m", "wf");
    const say = (severity: "P1" | "P2", issue: string) => ({
      output: { verdict: "pass", findings: [{ severity, issue, file: "src/app.js" }] },
    });
    const fake = fakeAgent({
      "test-builder": (c) => void write(c.cwd, "test/app.test.js", "TEST-TEXT\n"),
      "backend-builder": (c) => {
        if (c.prompt.includes("blocking findings"))
          return void write(c.cwd, "src/app.js", "FIXED\n");
        write(c.cwd, "src/app.js", "FIRST\n");
        write(c.cwd, "src/util.js", o.big ? `UTIL\n${"x\n".repeat(80_000)}` : "UTIL\n");
        write(c.cwd, "uv.lock", "LOCK-TEXT\n");
      },
      "code-reviewer": (_c, n) => (n === 1 ? say("P1", "BLOCKER") : say("P2", "SMALL")),
      "quality-reviewer": (_c, n) => say("P2", `QUALITY-${n}`),
      "security-reviewer": (_c, n) =>
        o.crash && n === 1 ? { ok: false, error: "boom" } : say("P2", `SECURITY-${n}`),
    });
    const user = scripted(o.crash ? ["accept"] : []);
    const deps = { runAgent: fake.runAgent, io: user.io };
    const s = await startRun({ cwd: repo, requirement: "x", workflow: "three" }, deps);
    expect(s.status).toBe("done");
    const p = (name: string) => fake.of(name).map((c) => c.prompt);
    return {
      s,
      code: p("code-reviewer"),
      quality: p("quality-reviewer"),
      security: p("security-reviewer"),
    };
  };

  it("each reviewer sees what its role needs, and later rounds only what is new", async () => {
    const { s, code, quality, security } = await reviewed();
    for (const p of [...code, quality[0]]) {
      expect(p).toMatch(/^\+TEST-TEXT/m);
      expect(p).toMatch(/^\+UTIL/m);
    }
    expect(security[0]).toMatch(/^\+UTIL/m);
    expect(security[0]).not.toContain("TEST-TEXT");
    expect(security[0]).toContain("- test/app.test.js");
    for (const p of [...code, quality[0], security[0]]) {
      expect(p).not.toContain("LOCK-TEXT");
      expect(p).toContain("- uv.lock");
    }
    expect(code[1]).not.toContain("later round");
    for (const [p, mine] of [
      [quality[1], "QUALITY-1"],
      [security[1], "SECURITY-1"],
    ]) {
      expect(p).toMatch(/^\+FIXED/m);
      expect(p).not.toMatch(/^\+(UTIL|TEST-TEXT)/m);
      expect(p).toContain("- src/util.js"); // still named
      expect(p).toContain(mine);
      expect(p).not.toContain("BLOCKER"); // another role's finding
    }
    const open = (s.openFindings ?? []).join("\n");
    expect(open).toMatch(/SMALL[\s\S]*QUALITY-2[\s\S]*SECURITY-2/);
    expect(open).not.toMatch(/QUALITY-1|SECURITY-1|BLOCKER/);
  });

  it("a reviewer that crashed, or saw a cut-off diff, gets the whole change next time", async () => {
    const crash = await reviewed({ crash: true });
    expect(crash.security[1]).toMatch(/^\+UTIL/m);
    expect(crash.security[1]).not.toContain("later round");
    const big = await reviewed({ big: true });
    expect(big.quality[0]).toContain("truncated");
    expect(big.quality[0]).toContain("- uv.lock"); // the list is never cut off
    expect(big.quality[1]).not.toContain("later round");
  });
});
