import { copyFileSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import type { AgentResult, RunAgent, RunAgentOptions } from "./agent.js";
import {
  type AgentPhaseT,
  type EgmPhaseT,
  type GatePhaseT,
  type ImplementPhaseT,
  isLockedPath,
  loadAgents,
  loadWorkflow,
  type Phase,
  type Workflow,
} from "./config.js";
import * as git from "./git.js";
import * as P from "./prompts.js";
import * as st from "./state.js";
import type {
  AgentDef,
  DocOutput,
  FactoryEvent,
  Finding,
  HumanIO,
  PlanOutput,
  RunState,
  Task,
  Verdict,
} from "./types.js";
import { addTokens, ZERO_TOKENS } from "./usage.js";

export interface EngineDeps {
  runAgent: RunAgent;
  io: HumanIO;
}

interface Ctx {
  state: RunState;
  deps: EngineDeps;
  wf: Workflow;
  agents: Map<string, AgentDef>;
  budgetAsk?: Promise<boolean>; // shared budget confirmation (parallel reviewers ask once)
}

type Blocking = Finding & { agent: string };

/** Thrown at safe points; execute() turns it into status "paused". */
class Paused extends Error {}

const truncateTail = (s: string, n = 8000) => (s.length > n ? `…[truncated]\n${s.slice(-n)}` : s);

// ---------- public API ----------

export async function startRun(
  opts: { cwd: string; requirement: string; workflow: string },
  deps: EngineDeps,
): Promise<RunState> {
  const repoRoot = git.repoRootOf(opts.cwd);
  if (!repoRoot) throw new Error("not a git repo — run factory init");
  if (!git.hasCommits(repoRoot))
    throw new Error("repository has no commits — commit something first");
  const wf = loadWorkflow(repoRoot, opts.workflow, loadAgents(repoRoot)); // fail before creating anything
  if (
    git.isDirty(repoRoot) &&
    !(await deps.io.confirm("Uncommitted changes won't be included in the run. Continue?"))
  )
    throw new Error("aborted: uncommitted changes");

  const id = st.newRunId();
  const branch = `factory/${id}`;
  const worktree = join(repoRoot, ".factory", "worktrees", id);
  const baseRef = git.head(repoRoot);
  git.addWorktree(repoRoot, worktree, branch, "HEAD");
  const state: RunState = {
    id,
    workflow: opts.workflow,
    requirement: opts.requirement,
    status: "running",
    createdAt: new Date().toISOString(),
    repoRoot,
    worktree,
    branch,
    baseRef,
    phaseIndex: 0,
    sessions: {},
    artifacts: {},
    costUsd: 0,
    tokens: { ...ZERO_TOKENS },
    commands: { ...wf.commands },
    gateDetails: {},
  };
  st.saveState(state);
  emitRaw(state, deps.io, {
    type: "run_start",
    data: { requirement: opts.requirement, workflow: opts.workflow, branch, worktree },
  });
  return execute(state, deps);
}

export async function resumeRun(state: RunState, deps: EngineDeps): Promise<RunState> {
  state.status = "running";
  state.note = undefined;
  st.saveState(state);
  emitRaw(state, deps.io, {
    type: "run_start",
    data: {
      resumed: true,
      phaseIndex: state.phaseIndex,
      costUsd: state.costUsd,
      tokens: state.tokens,
    },
  });
  return execute(state, deps);
}

// ---------- plumbing ----------

function emitRaw(state: RunState, io: HumanIO, e: Omit<FactoryEvent, "ts" | "runId">): void {
  const ev: FactoryEvent = { ts: new Date().toISOString(), runId: state.id, ...e };
  st.appendEvent(state, ev);
  io.notify(ev);
}

const emit = (ctx: Ctx, e: Omit<FactoryEvent, "ts" | "runId">) =>
  emitRaw(ctx.state, ctx.deps.io, e);
const log = (ctx: Ctx, phase: string, message: string) =>
  emit(ctx, { type: "log", phase, data: { message } });
const save = (ctx: Ctx) => st.saveState(ctx.state);

function safePoint(ctx: Ctx): void {
  if (ctx.deps.io.pauseRequested()) throw new Paused("paused by user");
}

/** Elephant = long-context planner; goldfish = every fresh-context agent (reviewers, builders). */
function roleOf(ctx: Ctx, agent: string): "elephant" | "goldfish" | undefined {
  const egm = ctx.wf.phases.filter((p) => p.type === "egm");
  if (egm.some((p) => p.elephant === agent)) return "elephant";
  if (egm.some((p) => p.goldfish.includes(agent))) return "goldfish";
  return undefined;
}

async function call<T>(
  ctx: Ctx,
  phase: string,
  agentName: string,
  o: Partial<RunAgentOptions> & { prompt: string },
  sessionKey?: string,
): Promise<AgentResult<T>> {
  const agent = ctx.agents.get(agentName);
  if (!agent) throw new Error(`unknown agent: ${agentName}`);
  const res = await ctx.deps.runAgent<T>({
    cwd: ctx.state.worktree,
    runId: ctx.state.id,
    phase,
    emit: (e) => emit(ctx, { ...e, data: { ...e.data, role: roleOf(ctx, agentName) } }),
    io: ctx.deps.io,
    sandbox: ctx.wf.sandbox,
    ...o,
    agent,
  });
  const { state } = ctx;
  state.costUsd += res.costUsd ?? 0;
  state.tokens = addTokens(state.tokens, res.tokens);
  if (sessionKey && res.sessionId) state.sessions[sessionKey] = res.sessionId;
  save(ctx);
  if (state.costUsd >= ctx.wf.budgetUsd) {
    ctx.budgetAsk ??= ctx.deps.io.confirm(
      `Budget $${ctx.wf.budgetUsd} reached ($${state.costUsd.toFixed(2)} spent). Continue?`,
    );
    if (!(await ctx.budgetAsk)) throw new Paused(`budget $${ctx.wf.budgetUsd} reached`);
  }
  return res;
}

/** Run reviewers fresh and in parallel; collect statuses and blocking (P0/P1) findings. */
async function review(ctx: Ctx, phase: string, reviewers: string[], prompt: string) {
  const results = await Promise.all(
    reviewers.map((name) => call<Verdict>(ctx, phase, name, { prompt, schema: P.VERDICT_SCHEMA })),
  );
  const statuses: string[] = [];
  const blocking: Blocking[] = [];
  results.forEach((r, i) => {
    const agent = reviewers[i];
    const v = r.output;
    if (!r.ok || !v) {
      // ponytail: a crashed reviewer doesn't block; it shows at the gate instead
      statuses.push(`${agent}: error (${r.error ?? "no verdict"})`);
      emit(ctx, {
        type: "review",
        phase,
        agent,
        data: { agent, verdict: "error", findings: [], error: r.error },
      });
      return;
    }
    const b = v.findings.filter((f) => f.severity === "P0" || f.severity === "P1");
    blocking.push(...b.map((f) => ({ ...f, agent })));
    const minor = v.findings.length - b.length;
    statuses.push(
      `${agent}: ${b.length ? `fail (${b.length} blocking)` : "pass"}${minor ? ` · ${minor} minor noted` : ""}`,
    );
    emit(ctx, {
      type: "review",
      phase,
      agent,
      data: { agent, verdict: v.verdict, findings: v.findings },
    });
  });
  return { statuses, blocking };
}

const findingLine = (f: Blocking) =>
  `${f.severity} ${f.agent}: ${f.issue}${f.file ? ` (${f.file})` : ""}`;

function writeDoc(
  ctx: Ctx,
  name: string,
  body: string,
  summary: string,
  extra: string[] = [],
): void {
  st.writeArtifact(ctx.state, name, body);
  ctx.state.gateDetails[name] = [`Summary: ${summary}`, ...extra];
  save(ctx);
}

// ---------- phase loop ----------

async function execute(state: RunState, deps: EngineDeps): Promise<RunState> {
  // A hard exit (second Ctrl-C) must not leave the run "running": resume resets to the last safe point anyway.
  const onExit = () => {
    if (state.status !== "running") return;
    state.status = "paused";
    state.note = "interrupted (process exited)";
    st.saveState(state);
  };
  process.once("exit", onExit);
  try {
    const agents = loadAgents(state.repoRoot);
    const ctx: Ctx = {
      state,
      deps,
      agents,
      wf: loadWorkflow(state.repoRoot, state.workflow, agents),
    };
    while (state.phaseIndex < ctx.wf.phases.length) {
      safePoint(ctx);
      const phase = ctx.wf.phases[state.phaseIndex];
      emit(ctx, {
        type: "phase_start",
        phase: phase.id,
        data: { type: phase.type, index: state.phaseIndex },
      });
      await runPhase(ctx, phase);
      emit(ctx, { type: "phase_end", phase: phase.id, data: { type: phase.type } });
      state.phaseIndex++;
      save(ctx);
    }
    state.status = "done";
    state.note = undefined;
    st.saveState(state);
    emitRaw(state, deps.io, {
      type: "run_end",
      data: {
        status: "done",
        branch: state.branch,
        worktree: state.worktree,
        costUsd: state.costUsd,
      },
    });
  } catch (e) {
    const message = e instanceof Error ? e.message : String(e);
    state.note = message;
    if (e instanceof Paused) {
      state.status = "paused";
      st.saveState(state);
      emitRaw(state, deps.io, {
        type: "run_end",
        data: { status: "paused", note: message, costUsd: state.costUsd },
      });
    } else {
      state.status = "failed";
      st.saveState(state);
      emitRaw(state, deps.io, { type: "error", data: { message } });
    }
  } finally {
    process.off("exit", onExit);
  }
  return state;
}

function runPhase(ctx: Ctx, phase: Phase): Promise<void> {
  switch (phase.type) {
    case "agent":
      return agentPhase(ctx, phase);
    case "gate":
      return gatePhase(ctx, phase);
    case "egm":
      return egmPhase(ctx, phase);
    case "implement":
      return implementPhase(ctx, phase);
  }
}

// ---------- agent ----------

async function agentPhase(ctx: Ctx, phase: AgentPhaseT, notes?: string): Promise<void> {
  const resume = notes ? ctx.state.sessions[phase.id] : undefined;
  const base = P.docPrompt(ctx.state, phase.output, phase.inputs);
  const prompt = notes
    ? resume
      ? P.revisePrompt(notes)
      : `${base}\n\n${P.revisePrompt(notes)}`
    : base;
  const r = await call<DocOutput>(
    ctx,
    phase.id,
    phase.agent,
    {
      prompt,
      schema: P.DOC_SCHEMA,
      interactive: phase.interactive,
      maxQuestionRounds: phase.maxQuestionRounds,
      resume,
    },
    phase.id,
  );
  if (!r.ok)
    throw new Error(`${phase.agent} failed in phase ${phase.id}: ${r.error ?? "unknown error"}`);
  const body = r.output?.body ?? r.text;
  const summary = r.output?.summary ?? r.text.split("\n").slice(0, 5).join("\n");
  writeDoc(ctx, phase.output, body, summary);
}

// ---------- gate ----------

async function gatePhase(ctx: Ctx, phase: GatePhaseT): Promise<void> {
  const { state } = ctx;
  for (;;) {
    safePoint(ctx);
    const rev = state.artifacts[phase.show];
    if (!rev) throw new Error(`gate ${phase.id}: artifact ${phase.show} was never produced`);
    const lines = state.gateDetails[phase.show] ?? [];
    const hasSummary = lines[0]?.startsWith("Summary: ");
    const req = {
      title: phase.title ?? `Approve ${phase.show}`,
      path: st.artifactPath(state, phase.show),
      prevPath: rev > 1 ? st.artifactPath(state, phase.show, rev - 1) : undefined,
      revision: rev,
      summary: hasSummary ? lines[0].slice("Summary: ".length) : "",
      details: hasSummary ? lines.slice(1) : lines,
      costUsd: state.costUsd,
    };
    emit(ctx, { type: "gate", phase: phase.id, data: { status: "open", ...req } });
    const d = await ctx.deps.io.gate(req);
    emit(ctx, {
      type: "gate",
      phase: phase.id,
      data: {
        status: "decided",
        decision: d.action,
        ...(d.action === "changes" ? { notes: d.notes } : {}),
      },
    });
    if (d.action === "approve") {
      // The user may have edited the revision file in $EDITOR: make that the latest copy later phases read.
      // ponytail: edits to plan.md don't regenerate tasks.json; ask for changes ([c]) when tasks must change.
      copyFileSync(req.path, join(dirname(req.path), phase.show));
      return;
    }
    if (d.action === "quit") throw new Paused(`waiting at gate ${phase.id}`);

    const phases = ctx.wf.phases.slice(0, state.phaseIndex);
    const producer = phases
      .reverse()
      .find((p) => (p.type === "agent" || p.type === "egm") && p.output === phase.show);
    if (!producer) throw new Error(`gate ${phase.id}: no earlier phase produces ${phase.show}`);
    if (producer.type === "agent") await agentPhase(ctx, producer, d.notes);
    else if (producer.type === "egm") await egmPhase(ctx, producer, d.notes);
    emit(ctx, { type: "phase_end", phase: producer.id, data: { type: producer.type } });
  }
}

// ---------- Elephant-Goldfish ----------

const normIssue = (s: string) => s.toLowerCase().replace(/\s+/g, " ").trim().slice(0, 80);

async function elephant(
  ctx: Ctx,
  phase: EgmPhaseT,
  prompt: string,
  resume?: string,
): Promise<PlanOutput> {
  const r = await call<PlanOutput>(
    ctx,
    phase.id,
    phase.elephant,
    { prompt, schema: P.PLAN_SCHEMA, resume },
    `${phase.id}:elephant`,
  );
  if (!r.ok || !r.output)
    throw new Error(
      `${phase.elephant} failed in phase ${phase.id}: ${r.error ?? "no structured plan returned"}`,
    );
  const plan = { ...r.output, declined: r.output.declined ?? [], tasks: r.output.tasks ?? [] };
  st.writeArtifact(ctx.state, phase.output, plan.body);
  st.writeArtifact(ctx.state, "tasks.json", JSON.stringify(plan.tasks, null, 2));
  if (!Object.values(ctx.wf.commands).some(Boolean) && plan.commands)
    ctx.state.commands = { ...plan.commands, ...ctx.wf.commands };
  save(ctx);
  return plan;
}

async function egmPhase(ctx: Ctx, phase: EgmPhaseT, notes?: string): Promise<void> {
  const key = `${phase.id}:elephant`;
  let plan = notes
    ? await elephant(ctx, phase, P.planNotesPrompt(notes), ctx.state.sessions[key])
    : await elephant(ctx, phase, P.planPrompt(ctx.state, phase.inputs));
  const seen = new Set<string>();
  for (let round = 1; ; round++) {
    emit(ctx, {
      type: "phase_start",
      phase: phase.id,
      data: { type: "egm", round, maxRounds: phase.maxRounds },
    });
    const { statuses, blocking } = await review(
      ctx,
      phase.id,
      phase.goldfish,
      P.planReviewPrompt(ctx.state, phase.inputs, plan),
    );
    const details = [
      ...statuses,
      `Tasks: ${plan.tasks.length} · declined findings: ${plan.declined.length}`,
    ];
    const repeated = blocking.some((f) => seen.has(normIssue(f.issue)));
    for (const f of blocking) seen.add(normIssue(f.issue));
    const stop = !blocking.length || round >= phase.maxRounds || repeated;
    if (blocking.length && stop) {
      details.push(
        `Stopped after round ${round}: ${repeated ? "a finding repeated" : "max rounds reached"}`,
        "Open findings:",
        ...blocking.map(findingLine),
      );
      log(ctx, phase.id, `EGM stopped with ${blocking.length} open finding(s)`);
    }
    ctx.state.gateDetails[phase.output] = [`Summary: ${plan.summary}`, ...details];
    save(ctx);
    if (stop) return;
    safePoint(ctx);
    plan = await elephant(ctx, phase, P.planFixPrompt(blocking), ctx.state.sessions[key]);
  }
}

// ---------- implement ----------

/** Stable topological sort: always take the first ready task in plan order; a cycle keeps the rest in plan order. */
export function topoSort(tasks: Task[]): Task[] {
  const ids = new Set(tasks.map((t) => t.id));
  const done = new Set<string>();
  const rest = [...tasks];
  const out: Task[] = [];
  while (rest.length) {
    const i = rest.findIndex((t) => (t.deps ?? []).every((d) => done.has(d) || !ids.has(d)));
    if (i < 0) {
      out.push(...rest);
      break;
    }
    out.push(rest[i]);
    done.add(rest[i].id);
    rest.splice(i, 1);
  }
  return out;
}

/** Contiguous run of tasks from `start` whose deps are done and whose files don't overlap. */
function nextWave(tasks: Task[], start: number): Task[] {
  // ponytail: contiguous waves with exact file matching (no glob expansion); smarter packing if builds get slow
  const done = new Set(tasks.slice(0, start).map((t) => t.id));
  const wave = [tasks[start]];
  const files = new Set(tasks[start].files ?? []);
  for (const t of tasks.slice(start + 1)) {
    const ready = (t.deps ?? []).every((d) => done.has(d));
    if (!ready || !t.files?.length || !wave[0].files?.length || t.files.some((f) => files.has(f)))
      break;
    wave.push(t);
    for (const f of t.files) files.add(f);
  }
  return wave;
}

/** Revert changes to locked paths made since `before`; returns the reverted files. */
function revertLocked(ctx: Ctx, cwd: string, before: string, allowed: string[]): string[] {
  const bad = git
    .changedFiles(cwd, before)
    .filter((f) => isLockedPath(f, ctx.wf.lockedPaths) && !allowed.includes(f));
  for (const f of bad) {
    try {
      git.git(["checkout", before, "--", f], cwd);
    } catch {
      rmSync(join(cwd, f), { force: true, recursive: true }); // new untracked file
    }
  }
  return bad;
}

/** Fresh worktrees have no dependencies (node_modules etc. are untracked): install before checks run. */
function install(ctx: Ctx, cwd: string, phase: string): void {
  const cmd = ctx.state.commands.install;
  if (!cmd) return;
  const r = git.sh(cmd, cwd);
  // greenfield: fails until the scaffold task creates the manifest, so only log
  if (r.code !== 0) log(ctx, phase, `install failed (\`${cmd}\`):\n${truncateTail(r.out, 2000)}`);
}

function runChecks(ctx: Ctx, cwd: string): string[] {
  const out: string[] = [];
  for (const name of ["build", "lint"] as const) {
    const cmd = ctx.state.commands[name];
    if (!cmd) continue;
    const r = git.sh(cmd, cwd);
    if (r.code !== 0) out.push(`${name} failed (\`${cmd}\`):\n${truncateTail(r.out)}`);
  }
  return out;
}

async function runTask(
  ctx: Ctx,
  phase: ImplementPhaseT,
  task: Task,
  cwd: string,
  planSummary: string,
): Promise<void> {
  const before = git.head(cwd);
  const files = task.files ?? [];
  const isTest = task.agent === phase.testBuilder;
  // Unlock only the rules that the task explicitly lists files for; revertLocked still enforces per file.
  const lockedPaths = isTest
    ? []
    : ctx.wf.lockedPaths.filter((rule) => !files.some((f) => isLockedPath(f, [rule])));
  const card = P.taskCard(task, planSummary, ctx.state.commands, isTest);
  emit(ctx, {
    type: "task",
    phase: phase.id,
    agent: task.agent,
    data: { taskId: task.id, status: "start", title: task.title },
  });
  let res = await call(
    ctx,
    phase.id,
    task.agent,
    { prompt: card, cwd, lockedPaths },
    `task:${task.id}`,
  );
  for (let attempt = 0; ; attempt++) {
    const reasons: string[] = [];
    if (!res.ok) reasons.push(`agent error: ${res.error ?? "unknown"}`);
    if (!isTest) {
      const reverted = revertLocked(ctx, cwd, before, files);
      if (reverted.length)
        reasons.push(
          `You modified locked test files (now reverted): ${reverted.join(", ")}. Do not edit tests; if a test seems wrong, say so in your final text.`,
        );
    }
    reasons.push(...runChecks(ctx, cwd));
    if (!reasons.length) break;
    const reason = reasons.join("\n\n");
    if (attempt >= phase.maxRetries) {
      emit(ctx, {
        type: "task",
        phase: phase.id,
        agent: task.agent,
        data: { taskId: task.id, status: "failed", reason },
      });
      const first = reasons[0].split("\n")[0];
      const keep = await ctx.deps.io.confirm(
        `Task ${task.id} failed after ${phase.maxRetries} retries: ${first}. Keep its changes and continue?`,
      );
      if (!keep) throw new Paused(`task ${task.id} failed: ${first}`);
      break;
    }
    emit(ctx, {
      type: "task",
      phase: phase.id,
      agent: task.agent,
      data: { taskId: task.id, status: "retry", attempt: attempt + 1, reason },
    });
    const retry = P.retryPrompt(truncateTail(reason), isTest);
    res = await call(
      ctx,
      phase.id,
      task.agent,
      {
        prompt: res.sessionId ? retry : `${card}\n\n${retry}`,
        resume: res.sessionId,
        cwd,
        lockedPaths,
      },
      `task:${task.id}`,
    );
  }
  git.commitAll(cwd, `factory(${task.id}): ${task.title}`);
  emit(ctx, {
    type: "task",
    phase: phase.id,
    agent: task.agent,
    data: { taskId: task.id, status: "done" },
  });
}

async function runWave(
  ctx: Ctx,
  phase: ImplementPhaseT,
  wave: Task[],
  planSummary: string,
): Promise<void> {
  const { state } = ctx;
  const base = git.head(state.worktree);
  const extra = wave.map((t) => ({
    t,
    path: join(state.repoRoot, ".factory", "worktrees", `${state.id}-${t.id}`),
    branch: `factory/${state.id}-${t.id}`,
  }));
  for (const w of extra) {
    try {
      // leftovers from a crashed run would make `worktree add` fail on resume
      git.removeWorktree(state.repoRoot, w.path);
    } catch {}
    try {
      git.git(["branch", "-D", w.branch], state.repoRoot);
    } catch {}
    git.addWorktree(state.repoRoot, w.path, w.branch, base);
    install(ctx, w.path, phase.id);
  }
  try {
    const settled = await Promise.allSettled(
      extra.map((w) => runTask(ctx, phase, w.t, w.path, planSummary)),
    );
    const failed = settled.find((s) => s.status === "rejected");
    if (failed) throw (failed as PromiseRejectedResult).reason;
    for (const w of extra) {
      if (!git.mergeBranch(state.worktree, w.branch)) {
        log(ctx, phase.id, `merge conflict for task ${w.t.id}; re-running it sequentially`);
        await runTask(ctx, phase, w.t, state.worktree, planSummary);
      }
    }
  } finally {
    for (const w of extra) {
      try {
        git.removeWorktree(state.repoRoot, w.path);
        git.git(["branch", "-D", w.branch], state.repoRoot);
      } catch {
        // best effort cleanup
      }
    }
  }
}

async function fix(
  ctx: Ctx,
  phase: ImplementPhaseT,
  prompt: string,
  message: string,
): Promise<void> {
  const wt = ctx.state.worktree;
  const before = git.head(wt);
  await call(ctx, phase.id, phase.fixer, {
    prompt,
    lockedPaths: phase.fixer === phase.testBuilder ? [] : ctx.wf.lockedPaths,
  });
  if (phase.fixer !== phase.testBuilder) {
    const reverted = revertLocked(ctx, wt, before, []);
    if (reverted.length)
      log(ctx, phase.id, `reverted fixer changes to locked files: ${reverted.join(", ")}`);
  }
  git.commitAll(wt, message);
  if (ctx.state.build) ctx.state.build.lastTaskCommit = git.head(wt);
  save(ctx);
}

async function implementPhase(ctx: Ctx, phase: ImplementPhaseT): Promise<void> {
  const { state } = ctx;
  const wt = state.worktree;
  const raw = st.readArtifact(state, "tasks.json");
  if (!raw)
    throw new Error("no tasks.json — the workflow needs a planning (egm) phase before implement");
  const tasks = topoSort(JSON.parse(raw) as Task[]);
  const allowed = new Set([...phase.builders, phase.testBuilder]);
  for (const t of tasks) {
    if (allowed.has(t.agent)) continue;
    log(ctx, phase.id, `task ${t.id}: unknown builder "${t.agent}", using ${phase.builders[0]}`);
    t.agent = phase.builders[0];
  }
  if (state.build) git.resetHard(wt, state.build.lastTaskCommit);
  else state.build = { taskIndex: 0, lastTaskCommit: git.head(wt) };
  const b = state.build;
  save(ctx);
  install(ctx, wt, phase.id);

  const testCmd = state.commands.test;
  if (testCmd && b.baselineTestsPass === undefined) {
    b.baselineTestsPass = git.sh(testCmd, wt).code === 0;
    log(
      ctx,
      phase.id,
      `baseline tests ${b.baselineTestsPass ? "pass" : "fail (pre-existing failures)"}`,
    );
    save(ctx);
  }

  // ponytail: no full test run per task on purpose — acceptance tests for later tasks fail until those tasks land.
  const planName = ctx.wf.phases.find((p) => p.type === "egm")?.output ?? "plan.md";
  const planSummary = (state.gateDetails[planName]?.[0] ?? "").replace(/^Summary: /, "");
  while (b.taskIndex < tasks.length) {
    safePoint(ctx);
    const wave = phase.parallel ? nextWave(tasks, b.taskIndex) : [tasks[b.taskIndex]];
    if (wave.length > 1) await runWave(ctx, phase, wave, planSummary);
    else await runTask(ctx, phase, wave[0], wt, planSummary);
    b.lastTaskCommit = git.head(wt);
    b.taskIndex += wave.length;
    save(ctx);
  }

  if (testCmd) {
    let r = git.sh(testCmd, wt);
    if (r.code !== 0 && b.baselineTestsPass === false) {
      // ponytail: baseline already red, so regressions can't be told apart from old failures; per-test diffing would fix that
      log(ctx, phase.id, "tests fail, but the baseline was already failing — not auto-fixing");
    } else {
      for (let i = 0; r.code !== 0 && i < phase.maxRetries; i++) {
        safePoint(ctx);
        await fix(
          ctx,
          phase,
          P.testFixPrompt(truncateTail(r.out)),
          `factory: fix tests (attempt ${i + 1})`,
        );
        r = git.sh(testCmd, wt);
      }
      log(ctx, phase.id, `final tests ${r.code === 0 ? "pass" : "fail"}`);
      if (
        r.code !== 0 &&
        !(await ctx.deps.io.confirm(
          `Tests still fail after ${phase.maxRetries} fix attempts. Continue anyway?`,
        ))
      )
        throw new Paused("final tests failing");
    }
  }

  if (!phase.reviewers.length) return;
  for (let round = 0; ; round++) {
    safePoint(ctx);
    let d = git.diff(wt, state.baseRef);
    if (d.length > 150_000)
      d = `${d.slice(0, 150_000)}\n…[diff truncated at 150k chars; inspect the worktree for the rest]`;
    const { blocking } = await review(ctx, phase.id, phase.reviewers, P.codeReviewPrompt(state, d));
    if (!blocking.length) return;
    if (round >= phase.maxRetries) {
      const msg = `Code review still has ${blocking.length} blocking finding(s) after ${phase.maxRetries} fix rounds:\n${blocking.map(findingLine).join("\n")}\nContinue anyway?`;
      if (await ctx.deps.io.confirm(msg)) return;
      throw new Paused("blocking review findings");
    }
    await fix(
      ctx,
      phase,
      P.reviewFixPrompt(blocking),
      `factory: address review findings (round ${round + 1})`,
    );
  }
}
