import { copyFileSync, existsSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { stripVTControlCharacters } from "node:util";
import {
  type AgentResult,
  blockedCommand,
  type RunAgent,
  type RunAgentOptions,
  scrubEnv,
} from "./agent.js";
import { releaseWorktree } from "./cleanup.js";
import {
  type AgentPhaseT,
  blockedCommands,
  DEFAULT_LOCKED_PATHS,
  type EgmPhaseT,
  type GatePhaseT,
  type ImplementPhaseT,
  isLockedPath,
  loadAgents,
  loadGuardrails,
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
  acceptedFailures?: Set<string>; // final commands the user chose to leave failing
  needsInstall?: Set<string>; // worktrees whose install failed or hasn't run yet: installed before the next checks
}

type Blocking = Finding & { agent: string };

/** Thrown at safe points; execute() turns it into status "paused". */
class Paused extends Error {}

const truncateTail = (s: string, n = 8000) => (s.length > n ? `…[truncated]\n${s.slice(-n)}` : s);

// ---------- public API ----------

/** Make `root` a git repo with at least one commit. Empty folder: just do it; files: ask first. */
async function ensureRepo(root: string, io: HumanIO): Promise<void> {
  const isRepo = !!git.repoRootOf(root);
  if (isRepo && git.hasCommits(root)) return;
  if (!isRepo && (root === homedir() || root === "/"))
    throw new Error(`refusing to create a git repo in ${root}: cd into a project folder first`);
  const files = readdirSync(root).filter((f) => f !== ".git" && f !== ".DS_Store");
  if (
    files.length &&
    !(await io.confirm(
      `${root} has no git history. Initialise git there and commit its ${files.length} top-level entries (.gitignore respected)?`,
    ))
  )
    throw new Error("aborted: the factory needs a git repository with at least one commit");
  if (!isRepo) git.git(["init"], root);
  git.excludeLocally(root, [".factory/runs/", ".factory/worktrees/"]);
  git.git(["add", "-A"], root);
  git.git(["commit", "--allow-empty", "-m", "chore: initial commit"], root);
}

export async function startRun(
  opts: { cwd: string; requirement: string; workflow: string },
  deps: EngineDeps,
): Promise<RunState> {
  const repoRoot = git.repoRootOf(opts.cwd) ?? resolve(opts.cwd);
  const wf = loadWorkflow(repoRoot, opts.workflow, loadAgents(repoRoot)); // fail before creating anything
  await ensureRepo(repoRoot, deps.io);
  git.excludeLocally(repoRoot, [".factory/runs/", ".factory/worktrees/"]);
  if (
    git.isDirty(repoRoot) &&
    !(await deps.io.confirm(
      "Uncommitted changes (including CLAUDE.md and .claude/) won't be seen by the agents: they work from the last commit. Continue?",
    ))
  )
    throw new Error("aborted: uncommitted changes");
  const from = git.startPoint(repoRoot);
  if (
    from.ahead &&
    !(await deps.io.confirm(
      `You are on ${from.branch}, which has ${from.ahead} commit(s) that ${from.main} does not. The run builds on top of them. Continue?`,
    ))
  )
    throw new Error(`aborted: switch to ${from.main} to start from there`);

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
    commands: { ...wf.commands }, // pinned in .factory/config.yaml; the planner adds the rest
    gateDetails: {},
  };
  st.saveState(state);
  emitRaw(state, deps.io, {
    type: "run_start",
    data: { requirement: opts.requirement, workflow: opts.workflow, branch, worktree },
  });
  emitRaw(state, deps.io, {
    type: "log",
    data: { message: `starting from ${from.branch} (${baseRef.slice(0, 7)})` },
  });
  if (!["CLAUDE.md", "AGENTS.md"].some((f) => existsSync(join(repoRoot, f))))
    emitRaw(state, deps.io, {
      type: "log",
      data: {
        message:
          "tip: no CLAUDE.md, so agents learn the project from the code alone. Run `claude /init` and commit it for better results.",
      },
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
/** Like log, but also written to the run's errors.log. */
const logProblem = (ctx: Ctx, phase: string, message: string) =>
  emit(ctx, { type: "log", phase, data: { message, problem: true } });
/** Ask yes/no and record the question and the answer in the run's events. */
async function confirm(ctx: Ctx, phase: string, message: string): Promise<boolean> {
  const yes = await ctx.deps.io.confirm(message);
  log(ctx, phase, `Asked: ${message}\nAnswer: ${yes ? "yes" : "no"}`);
  return yes;
}
const save = (ctx: Ctx) => st.saveState(ctx.state);

function safePoint(ctx: Ctx): void {
  if (ctx.deps.io.pauseRequested()) throw new Paused("paused by user");
}

/** Elephant = long-context planner; goldfish = every fresh-context agent (reviewers, builders). By phase, not by name. */
function roleOf(ctx: Ctx, phaseId: string, agent: string): "elephant" | "goldfish" | undefined {
  const p = ctx.wf.phases.find((x) => x.id === phaseId);
  if (p?.type === "egm") return p.elephant === agent ? "elephant" : "goldfish";
  if (p?.type === "implement") return "goldfish";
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
  // Tag task work (builds, retries, review fixes) so the UI shows one row per parallel task.
  const taskId = sessionKey?.startsWith("task:") ? sessionKey.slice(5) : undefined;
  const res = await ctx.deps.runAgent<T>({
    cwd: ctx.state.worktree,
    runId: ctx.state.id,
    phase,
    emit: (e) =>
      emit(ctx, {
        ...e,
        data: { ...e.data, role: roleOf(ctx, phase, agentName), ...(taskId && { taskId }) },
      }),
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
    ctx.budgetAsk ??= confirm(
      ctx,
      phase,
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
  const passed: boolean[] = []; // per reviewer; a crashed one has not passed
  const blocking: Blocking[] = [];
  const all: Blocking[] = [];
  results.forEach((r, i) => {
    const agent = reviewers[i];
    const v = r.output;
    if (!r.ok || !v) {
      // ponytail: a crashed reviewer doesn't block; it shows at the gate instead
      passed.push(false);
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
    passed.push(!b.length);
    const mine = v.findings.map((f) => ({ ...f, agent }));
    all.push(...mine);
    blocking.push(...mine.filter((f) => f.severity === "P0" || f.severity === "P1"));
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
  return { statuses, passed, blocking, all };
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
  let phaseId: string | undefined; // so an error says at which step it happened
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
      phaseId = phase.id;
      // egm phases announce themselves per review round in egmPhase
      if (phase.type !== "egm")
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
    releaseWorktree(state);
    st.saveState(state);
    emitRaw(state, deps.io, {
      type: "run_end",
      data: {
        status: "done",
        branch: state.branch,
        worktree: state.worktree,
        worktreeRemoved: state.worktreeRemoved === true,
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
      emitRaw(state, deps.io, {
        type: "error",
        phase: phaseId,
        data: { message, detail: e instanceof Error ? e.stack : undefined },
      });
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
  let r = await call<DocOutput>(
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
  const long = P.lengthProblems(phase.output, r.output?.body ?? r.text);
  if (long.length && r.sessionId) {
    // Asked once, like a badly formatted plan: a long document is still usable.
    log(ctx, phase.id, `${phase.output} sent back: ${long.join("; ")}`);
    const o = { prompt: P.shortenPrompt(long), schema: P.DOC_SCHEMA, resume: r.sessionId };
    const again = await call<DocOutput>(ctx, phase.id, phase.agent, o, phase.id);
    if (again.ok && again.output) r = again;
  }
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
    const prev = state.gatePrev?.[phase.show];
    const hasSummary = lines[0]?.startsWith("Summary: ");
    const req = {
      title: phase.title ?? `Approve ${phase.show}`,
      path: st.artifactPath(state, phase.show),
      prevPath:
        prev && prev < rev
          ? st.artifactPath(state, phase.show, prev)
          : rev > 1
            ? st.artifactPath(state, phase.show, rev - 1)
            : undefined,
      revision: rev,
      summary: hasSummary ? lines[0].slice("Summary: ".length) : "",
      details: hasSummary ? lines.slice(1) : lines,
      costUsd: state.costUsd,
    };
    emit(ctx, { type: "gate", phase: phase.id, data: { status: "open", ...req } });
    const d = await ctx.deps.io.gate(req);
    const producer = producerOf(ctx, phase);
    const edited =
      d.action === "approve" && producer?.type === "egm" && st.revisionEdited(state, phase.show);
    emit(ctx, {
      type: "gate",
      phase: phase.id,
      data: {
        status: "decided",
        decision: d.action,
        ...(d.action === "changes" ? { notes: d.notes } : {}),
        ...(edited ? { edited: true } : {}),
      },
    });
    if (d.action === "approve") {
      if (edited && producer?.type === "egm") {
        const text = readFileSync(req.path, "utf8");
        state.gatePrev = { ...state.gatePrev, [phase.show]: rev };
        save(ctx);
        log(
          ctx,
          phase.id,
          `${phase.show} edited at gate: regenerating plan and tasks from your edit`,
        );
        await egmPhase(ctx, producer, P.planEditPrompt(text));
        emit(ctx, { type: "phase_end", phase: producer.id, data: { type: producer.type } });
        continue;
      }
      // An edited egm artifact is regenerated by its elephant; any other (possibly edited) file becomes the latest copy.
      copyFileSync(req.path, join(dirname(req.path), phase.show));
      delete state.gatePrev?.[phase.show];
      return;
    }
    if (d.action === "quit") throw new Paused(`waiting at gate ${phase.id}`);

    if (!producer) throw new Error(`gate ${phase.id}: no earlier phase produces ${phase.show}`);
    delete state.gatePrev?.[phase.show];
    if (producer.type === "agent") await agentPhase(ctx, producer, d.notes);
    else if (producer.type === "egm") await egmPhase(ctx, producer, P.planNotesPrompt(d.notes));
    emit(ctx, { type: "phase_end", phase: producer.id, data: { type: producer.type } });
  }
}

function producerOf(ctx: Ctx, phase: GatePhaseT) {
  return ctx.wf.phases
    .slice(0, ctx.state.phaseIndex)
    .reverse()
    .find((p) => (p.type === "agent" || p.type === "egm") && p.output === phase.show) as
    | AgentPhaseT
    | EgmPhaseT
    | undefined;
}

// ---------- Elephant-Goldfish ----------

const normIssue = (s: string) => s.toLowerCase().replace(/\s+/g, " ").trim().slice(0, 80);

async function elephant(
  ctx: Ctx,
  phase: EgmPhaseT,
  prompt: string,
  resume?: string,
  interactive = false, // may ask the user before writing the plan
): Promise<PlanOutput> {
  const ask = (o: { prompt: string; resume?: string; interactive?: boolean }) =>
    call<PlanOutput>(
      ctx,
      phase.id,
      phase.elephant,
      { ...o, schema: P.PLAN_SCHEMA, maxQuestionRounds: 1 },
      `${phase.id}:elephant`,
    );
  let r = await ask({ prompt, resume, interactive });
  const problems = r.ok && r.output ? P.planFormatProblems(r.output.body) : [];
  if (problems.length && r.sessionId) {
    // Asked once: a plan in the wrong shape is still usable, so it never blocks the run.
    log(ctx, phase.id, `plan sent back for its format: ${problems.join("; ")}`);
    // Only the text comes back: rewriting every task card too would cost far more.
    const again = await call<{ summary: string; body: string }>(
      ctx,
      phase.id,
      phase.elephant,
      { prompt: P.planFormatPrompt(problems), resume: r.sessionId, schema: P.DOC_SCHEMA },
      `${phase.id}:elephant`,
    );
    if (again.ok && again.output)
      r = { ...r, output: { ...r.output, ...again.output } as PlanOutput };
  }
  if (!r.ok || !r.output)
    throw new Error(
      `${phase.elephant} failed in phase ${phase.id}: ${r.error ?? "no structured plan returned"}`,
    );
  const plan = { ...r.output, declined: r.output.declined ?? [], tasks: r.output.tasks ?? [] };
  plan.tasks = planChecks(ctx, plan.tasks);
  st.writeArtifact(ctx.state, phase.output, plan.body);
  st.writeArtifact(ctx.state, "tasks.json", JSON.stringify(plan.tasks, null, 2));
  ctx.state.commands = planCommands(ctx, plan.commands);
  ctx.state.plannedBranch = BRANCH_NAME.test(plan.branch ?? "") ? plan.branch : undefined;
  save(ctx);
  return plan;
}

/** <type>/<topic>, lower case. factory/ is taken by the runs themselves. */
const BRANCH_NAME = /^(?!factory\/)[a-z][a-z0-9]*\/(?=.{1,60}$)[a-z0-9]+([._-][a-z0-9]+)*$/;

/** Rename factory/<id> to the planner's name, once, before the first build commit. */
function nameBranch(ctx: Ctx, phase: string): void {
  const { state } = ctx;
  const { worktree, plannedBranch } = state;
  if (!plannedBranch || state.branch !== `factory/${state.id}`) return;
  const current = () => git.git(["branch", "--show-current"], worktree);
  // Already renamed if a crash came before the save.
  if (current() === state.branch) {
    const free = git.branchFree(state.repoRoot, plannedBranch);
    const name = free ? plannedBranch : `${plannedBranch}-${state.id}`;
    try {
      git.git(["branch", "-m", name], worktree);
    } catch (e) {
      logProblem(ctx, phase, `branch stays ${state.branch}: ${(e as Error).message}`);
    }
  }
  state.branch = current();
  save(ctx);
  log(ctx, phase, `branch: ${state.branch}`);
}

const blockedList = () => blockedCommands(loadGuardrails().permissions.deny);

/** Drop planner-chosen task checks that the guardrails block; the task itself stays. */
function planChecks(ctx: Ctx, tasks: Task[]): Task[] {
  const blocked = blockedList();
  for (const t of tasks) {
    for (const key of ["check", "typeCheck"] as const) {
      const cmd = t[key];
      const hit = cmd && blockedCommand(cmd, blocked);
      if (!hit) continue;
      delete t[key];
      log(ctx, "plan", `dropped ${key} for task ${t.id}: \`${cmd}\` (\`${hit}\` is blocked)`);
    }
  }
  return tasks;
}

/** The planner's commands, with the ones pinned in .factory/config.yaml winning key by key. */
function planCommands(ctx: Ctx, planned: PlanOutput["commands"] = {}): RunState["commands"] {
  const blocked = blockedList();
  const out: RunState["commands"] = {};
  for (const [k, cmd] of Object.entries(planned) as [keyof RunState["commands"], string][]) {
    const hit = cmd && blockedCommand(cmd, blocked);
    if (hit) log(ctx, "plan", `dropped planner command ${k}: \`${cmd}\` (\`${hit}\` is blocked)`);
    else if (cmd) out[k] = cmd;
  }
  return { ...out, ...ctx.wf.commands };
}

async function egmPhase(ctx: Ctx, phase: EgmPhaseT, revise?: string): Promise<void> {
  const key = `${phase.id}:elephant`;
  const resume = ctx.state.sessions[key];
  // Announce round 1 before the planner's call (its longest step); later rounds announce themselves below.
  emit(ctx, {
    type: "phase_start",
    phase: phase.id,
    data: { type: "egm", round: 1, maxRounds: phase.maxRounds },
  });
  let plan = revise
    ? await elephant(
        ctx,
        phase,
        resume
          ? revise
          : `${P.planPrompt(ctx.state, phase.inputs, ctx.wf.commands, ctx.wf.checks)}\n\n${revise}`,
        resume,
        true,
      )
    : await elephant(
        ctx,
        phase,
        P.planPrompt(ctx.state, phase.inputs, ctx.wf.commands, ctx.wf.checks),
        undefined,
        true,
      );
  const seen = new Set<string>();
  // One that passed is not asked again in later rounds: the code review sees the result anyway.
  let reviewers = phase.goldfish;
  const latest = new Map<string, string>();
  for (let round = 1; ; round++) {
    if (round > 1)
      emit(ctx, {
        type: "phase_start",
        phase: phase.id,
        data: { type: "egm", round, maxRounds: phase.maxRounds },
      });
    const { statuses, passed, blocking, all } = await review(
      ctx,
      phase.id,
      reviewers,
      P.planReviewPrompt(ctx.state, phase.inputs, plan),
    );
    reviewers.forEach((r, i) => {
      latest.set(r, statuses[i]);
    });
    reviewers = reviewers.filter((_, i) => !passed[i]);
    const repeated = blocking.some((f) => seen.has(normIssue(f.issue)));
    for (const f of blocking) seen.add(normIssue(f.issue));
    const stop = !blocking.length || round >= phase.maxRounds || repeated;
    if (stop && all.length) {
      safePoint(ctx);
      log(ctx, phase.id, `the planner settles the last ${all.length} finding(s)`);
      const session = ctx.state.sessions[key];
      plan = await elephant(ctx, phase, P.planSettlePrompt(all), session, true);
    }
    const details = [
      ...latest.values(),
      `Tasks: ${plan.tasks.length} · declined findings: ${plan.declined.length}`,
      `Branch: ${ctx.state.plannedBranch ?? ctx.state.branch}`,
      `Commands: ${
        Object.entries(ctx.state.commands)
          .map(([k, v]) => `${k}=${v}`)
          .join(" · ") || "(none)"
      }`,
      "Checks:",
      ...plan.tasks.flatMap((t) => [
        `  ${t.id}: ${t.check ?? "(no check)"}`,
        ...(t.typeCheck ? [`  ${t.id}, once the code is done: ${t.typeCheck}`] : []),
      ]),
      ...(plan.declined.length ? ["Turned down by the planner:"] : []),
      ...plan.declined.map((d) => `  ${d.issue} (why: ${d.reason})`),
    ];
    if (blocking.length && stop) {
      details.push(
        `Stopped after round ${round}: ${repeated ? "a finding repeated" : "max rounds reached"}`,
        "The planner answered these last, and no reviewer has checked the answer:",
        ...blocking.map(findingLine),
      );
      log(ctx, phase.id, `EGM stopped with ${blocking.length} open finding(s)`);
    }
    ctx.state.gateDetails[phase.output] = [`Summary: ${plan.summary}`, ...details];
    save(ctx);
    if (stop) return;
    safePoint(ctx);
    plan = await elephant(
      ctx,
      phase,
      P.planFixPrompt(
        blocking,
        all.filter((f) => !blocking.includes(f)),
      ),
      ctx.state.sessions[key],
      true,
    );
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
function nextWave(tasks: Task[], start: number, max: number): Task[] {
  // ponytail: contiguous waves with exact file matching (no glob expansion); smarter packing if builds get slow
  const done = new Set(tasks.slice(0, start).map((t) => t.id));
  const wave = [tasks[start]];
  const files = new Set(tasks[start].files ?? []);
  for (const t of tasks.slice(start + 1)) {
    if (wave.length >= max) break;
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

/**
 * Run a project command. Agents' code runs in here (npm test runs whatever builders wrote), so it gets
 * the agents' scrubbed env. Only an install you pinned in .factory/config.yaml gets your full env
 * (private registries need their token).
 */
async function runCmd(cmd: string, cwd: string, fullEnv = false) {
  return git.sh(cmd, cwd, { env: fullEnv ? undefined : scrubEnv(process.env) });
}

/** Fresh worktrees have no dependencies (node_modules etc. are untracked): install before checks run. */
async function install(ctx: Ctx, cwd: string, phase: string): Promise<void> {
  const cmd = ctx.state.commands.install;
  if (!cmd) return;
  const pinned = ctx.wf.commands.install === cmd;
  const r = await runCmd(cmd, cwd, pinned);
  ctx.needsInstall ??= new Set();
  if (r.code === 0) ctx.needsInstall.delete(cwd);
  else {
    ctx.needsInstall.add(cwd);
    logProblem(ctx, phase, `install failed (\`${cmd}\`):\n${truncateTail(r.out, 2000)}`);
  }
}

async function taskCheck(ctx: Ctx, task: Task, cwd: string, phase: string): Promise<string[]> {
  if (ctx.needsInstall?.has(cwd)) await install(ctx, cwd, phase);
  if (!task.check) return [];
  const r = await runCmd(task.check, cwd);
  if (r.code === 127) {
    // Command not found: the builder can't fix that, so ask now instead of spending retries on it.
    logProblem(ctx, phase, `check for ${task.id} can't run (\`${task.check}\`): command not found`);
    const skip = await confirm(
      ctx,
      phase,
      `Task ${task.id}: its check \`${task.check}\` can't run (command not found):\n${truncateTail(r.out)}\nSkip the check and continue?`,
    );
    if (skip) return [];
    throw new Paused(`task ${task.id}: check command not found`);
  }
  return r.code === 0 ? [] : [`check failed (\`${task.check}\`):\n${truncateTail(r.out)}`];
}

/** Commit everything. Returns git's message if it refuses, e.g. a pre-commit hook that found a lint error. */
function tryCommit(cwd: string, message: string): string | undefined {
  try {
    git.commitAll(cwd, message);
  } catch (e) {
    return `git refused the commit:\n${truncateTail((e as Error).message)}`;
  }
}

/** May this agent edit locked test paths? Its agent file's `canEditTests` wins; else the workflow's testBuilder. */
const editsTests = (ctx: Ctx, phase: ImplementPhaseT, name: string) =>
  ctx.agents.get(name)?.canEditTests ?? name === phase.testBuilder;

/** Is this path one of the task's files (exact match or inside a listed folder)? */
// ponytail: exact path or directory prefix only; task globs like src/**/*.tsx don't match, add a glob lib if planners use them
function inFiles(file: string, files: string[]): boolean {
  const f = file.replace(/^\.\//, "");
  return files.some((tf) => {
    const p = tf.replace(/^\.\//, "").replace(/\/$/, "");
    return f === p || f.startsWith(`${p}/`);
  });
}

/**
 * Builders can't edit locked tests, so a wrong test would fail their check forever. If a failure names
 * test files, ask the user whether the test builder may look at them.
 * Returns those files on yes, [] on no, undefined if there was nothing to ask.
 */
// ponytail: matched by file name, so same-named files elsewhere are offered too; the user sees the list
async function offerTestFix(
  ctx: Ctx,
  phase: string,
  cwd: string,
  failure: string,
): Promise<string[] | undefined> {
  const files = git
    .git(["ls-files", "--cached", "--others", "--exclude-standard"], cwd)
    .split("\n")
    .filter((f) => isLockedPath(f, ctx.wf.lockedPaths) && isLockedPath(f, DEFAULT_LOCKED_PATHS))
    .filter((f) => failure.includes(basename(f)));
  if (!files.length) return undefined;
  const ok = await confirm(
    ctx,
    phase,
    `This still fails, and the output names tests that builders may not edit: ${files.join(", ")}.\n${truncateTail(failure, 1500)}\nLet the test builder check whether the test itself is wrong?`,
  );
  return ok ? files : [];
}

/** An agent says the check itself is wrong: show the user both commands and use the new one on yes. */
// ponytail: kept in memory only, so a resumed run asks again; save it to tasks.json if that annoys
async function correctCheck(ctx: Ctx, phase: string, task: Task, text: string, failure: string) {
  const check = P.suggestedCheck(text);
  if (!check || !task.check || check === task.check) return false;
  const hit = blockedCommand(check, blockedList());
  if (hit) {
    logProblem(ctx, phase, `${task.id}: suggested check not used, \`${hit}\` is blocked: ${check}`);
    return false;
  }
  const ok = await confirm(
    ctx,
    phase,
    `${task.agent} says the check for ${task.id} is wrong.\nNow: ${task.check}\nNew: ${check}\nIt fails with:\n${truncateTail(failure, 1200)}\nUse the new check?`,
  );
  if (ok) task.check = check;
  return ok;
}

async function runTask(
  ctx: Ctx,
  phase: ImplementPhaseT,
  task: Task,
  cwd: string,
  planSummary: string,
): Promise<void> {
  const before = git.head(cwd);
  const message = `factory(${task.id}): ${task.title}`;
  const files = task.files ?? [];
  const isTest = editsTests(ctx, phase, task.agent);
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
  let stuck = false; // the last retry changed nothing
  let offered = false;
  let testFixes: string[] = []; // locked tests the user let the test builder correct
  for (let attempt = 0; ; attempt++) {
    const reasons: string[] = [];
    if (!res.ok) reasons.push(`agent error: ${res.error ?? "unknown"}`);
    if (!isTest) {
      const reverted = revertLocked(ctx, cwd, before, [...files, ...testFixes]);
      if (reverted.length)
        reasons.push(
          `You modified locked test files (now reverted): ${reverted.join(", ")}. Do not edit tests; if a test seems wrong, say so in your final text.`,
        );
    }
    reasons.push(...(await taskCheck(ctx, task, cwd, phase.id)));
    const refused = reasons.length ? undefined : tryCommit(cwd, message);
    if (refused) reasons.push(refused);
    if (!reasons.length) break;
    const reason = reasons.join("\n\n");
    if (res.ok && (await correctCheck(ctx, phase.id, task, res.text, reason))) {
      attempt--; // not the builder's mistake
      continue;
    }
    const giveUp = stuck || attempt >= phase.maxRetries;
    if (giveUp && !isTest && !offered) {
      offered = true;
      testFixes = (await offerTestFix(ctx, phase.id, cwd, reason)) ?? [];
      if (testFixes.length) {
        logProblem(ctx, phase.id, `${task.id}: sent to ${phase.testBuilder}:\n${reason}`);
        const prompt = P.testFixPrompt(testFixes, truncateTail(reason));
        await call(ctx, phase.id, phase.testBuilder, { prompt, cwd, lockedPaths: [] });
        stuck = false;
        continue; // check again
      }
    }
    if (giveUp) {
      emit(ctx, {
        type: "task",
        phase: phase.id,
        agent: task.agent,
        data: { taskId: task.id, status: "failed", reason },
      });
      const first = reasons[0].split("\n")[0];
      // Work that git refuses can't be kept: the next task would inherit it, or its worktree is deleted.
      const keep =
        !refused &&
        (await confirm(
          ctx,
          phase.id,
          `Task ${task.id} still fails${stuck ? ", and its builder changed nothing in the last try" : ` after ${phase.maxRetries} retries`}:\n${truncateTail(reason, 1200)}\n${task.agent} says: ${truncateTail(res.text, 600)}\nKeep its changes and continue?`,
        ));
      if (!keep) throw new Paused(`task ${task.id} failed: ${refused ?? first}`);
      const refusedLate = tryCommit(cwd, message);
      if (refusedLate) throw new Paused(`task ${task.id}: ${refusedLate}`);
      break;
    }
    emit(ctx, {
      type: "task",
      phase: phase.id,
      agent: task.agent,
      data: { taskId: task.id, status: "retry", attempt: attempt + 1, reason },
    });
    const retry = P.retryPrompt(truncateTail(reason), isTest, task.id);
    const tree = git.snapshot(cwd);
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
    stuck = res.ok && !refused && git.snapshot(cwd) === tree;
  }
  // Warn (don't block) when a builder edits files its task didn't list: often fine (an import), worth a look.
  const outside = git.changedFiles(cwd, before).filter((f) => !inFiles(f, files));
  if (outside.length && ctx.state.build) {
    ctx.state.build.outOfScope = { ...ctx.state.build.outOfScope, [task.id]: outside };
    log(
      ctx,
      phase.id,
      `⚠ ${task.id} ${task.agent} also changed (not in its task): ${outside.join(", ")}`,
    );
  }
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
    await install(ctx, w.path, phase.id);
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
      } else {
        // Its session lived in a worktree that is about to be deleted and can't be resumed from the main one.
        delete state.sessions[`task:${w.t.id}`];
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

/** The task that listed this file (latest task wins); undefined → the default fixer handles it. */
export function ownerOf(file: string | undefined, tasks: Task[]): Task | undefined {
  const path = file?.replace(/(:\d+(-\d+)?)+$/, ""); // reviewers write src/a.ts:48
  if (!path) return undefined;
  return [...tasks].reverse().find((t) => inFiles(path, t.files));
}

/** The builder for a failed command: owner of a file its output names, else of a neighbour, else the fixer. */
export function builderFor(
  output: string,
  changed: string[],
  tasks: Task[],
  phase: Pick<ImplementPhaseT, "fixer" | "testBuilder">,
): string {
  // Commands may print paths from a subfolder, so match the end of the path.
  const named = (stripVTControlCharacters(output).match(/[\w@./-]+\.\w+/g) ?? []).map((p) =>
    p.replace(/^(\.{1,2}\/)+/, ""),
  );
  const files = changed.filter((f) => named.some((p) => f === p || f.endsWith(`/${p}`)));
  const code = tasks.filter((t) => t.agent !== phase.testBuilder);
  const top = (f: string) => f.split("/")[0];
  const owner =
    files.map((f) => ownerOf(f, code)).find(Boolean) ??
    // e.g. only a test is named: whoever built that part of the repo
    code.findLast((t) => t.files.some((f) => files.some((g) => top(f) === top(g))));
  return owner?.agent ?? phase.fixer;
}

async function fix(
  ctx: Ctx,
  phase: ImplementPhaseT,
  agent: string,
  prompt: string,
  message: string,
  sessionKey?: string, // e.g. task:T3 → resume the session that built the code
): Promise<string> {
  const wt = ctx.state.worktree;
  const before = git.head(wt);
  const unlocked = editsTests(ctx, phase, agent);
  const o = { prompt, lockedPaths: unlocked ? [] : ctx.wf.lockedPaths };
  const resume = sessionKey ? ctx.state.sessions[sessionKey] : undefined;
  let res = await call(ctx, phase.id, agent, { ...o, resume }, sessionKey);
  // ponytail: any failure of a resumed call retries fresh (covers sessions from parallel worktrees, which can't resume here)
  if (!res.ok && resume) {
    log(
      ctx,
      phase.id,
      `could not resume ${sessionKey} (${res.error ?? "error"}); fixing in a fresh session`,
    );
    res = await call(ctx, phase.id, agent, o, sessionKey);
  }
  for (let attempt = 0; ; attempt++) {
    if (!unlocked) {
      const reverted = revertLocked(ctx, wt, before, []);
      if (reverted.length)
        log(ctx, phase.id, `reverted fixer changes to locked files: ${reverted.join(", ")}`);
    }
    const refused = tryCommit(wt, message);
    if (!refused) break;
    logProblem(ctx, phase.id, `${message}: ${refused}`);
    if (attempt >= phase.maxRetries) throw new Paused(`${message}: ${refused}`);
    const retry = { ...o, prompt: P.retryPrompt(refused, unlocked), resume: res.sessionId };
    res = await call(ctx, phase.id, agent, retry, sessionKey);
  }
  if (ctx.state.build) ctx.state.build.lastTaskCommit = git.head(wt);
  save(ctx);
  return res.text; // what the agent said it did
}

/**
 * Tests are written before the code, so their types can only be checked now. The test builder fixes its own
 * tests without a question; if it says they are right, the fixer looks at the code; then the user decides.
 */
async function checkTestTypes(ctx: Ctx, phase: ImplementPhaseT, tasks: Task[]): Promise<void> {
  const wt = ctx.state.worktree;
  for (const t of tasks) {
    const cmd = t.typeCheck;
    if (!cmd) continue;
    if (ctx.needsInstall?.has(wt)) await install(ctx, wt, phase.id);
    let r = await runCmd(cmd, wt);
    for (const first of [true, false]) {
      if (r.code === 0) break;
      const agent = first
        ? phase.testBuilder
        : builderFor(r.out, git.changedFiles(wt, ctx.state.baseRef), tasks, phase);
      const out = truncateTail(r.out);
      logProblem(
        ctx,
        phase.id,
        `types of ${t.id}'s tests fail (\`${cmd}\`), sent to ${agent}:\n${out}`,
      );
      safePoint(ctx);
      const prompt = first
        ? P.typeFixPrompt(t.files, cmd, out)
        : P.commandFixPrompt("type check", cmd, out);
      await fix(ctx, phase, agent, prompt, `factory: fix types for ${t.id} (${agent})`);
      r = await runCmd(cmd, wt);
    }
    if (r.code === 0) {
      log(ctx, phase.id, `types of ${t.id}'s tests pass`);
      continue;
    }
    const msg = `The types of ${t.id}'s tests still fail (\`${cmd}\`):\n${truncateTail(r.out, 1200)}\nContinue anyway?`;
    if (!(await confirm(ctx, phase.id, msg))) throw new Paused(`types of ${t.id}'s tests fail`);
  }
}

/** Run build → lint → test once each; a failing one goes to the fixer, then reruns only that command. */
async function finalCommands(ctx: Ctx, phase: ImplementPhaseT, tasks: Task[]): Promise<string[]> {
  const wt = ctx.state.worktree;
  const passed: string[] = [];
  // e.g. a new project whose tasks had no checks: deps were never installed
  if (ctx.needsInstall?.has(wt)) await install(ctx, wt, phase.id);
  const b = ctx.state.build;
  ctx.acceptedFailures ??= new Set();
  for (const name of ["build", "lint", "test"] as const) {
    const cmd = ctx.state.commands[name];
    if (!cmd) continue;
    let r = await runCmd(cmd, wt);
    if (name === "test" && r.code !== 0 && b?.baselineTestsPass === false) {
      // ponytail: baseline already red, so regressions can't be told apart from old failures; per-test diffing would fix that
      log(ctx, phase.id, "tests fail, but the baseline was already failing — not auto-fixing");
      continue;
    }
    let offered = false;
    for (let fixes = 0; r.code !== 0; ) {
      logProblem(ctx, phase.id, `final ${name} fail (\`${cmd}\`):\n${truncateTail(r.out)}`);
      // ponytail: accepting a failure covers any later failure of that command in this session
      if (ctx.acceptedFailures.has(name)) break;
      safePoint(ctx);
      // Before the fixer: it can't edit tests, so for a wrong test it could only work around the rule.
      const tests = offered ? undefined : await offerTestFix(ctx, phase.id, wt, r.out);
      if (tests) offered = true;
      if (tests?.length) {
        const prompt = P.testFixPrompt(tests, truncateTail(r.out));
        await fix(ctx, phase, phase.testBuilder, prompt, `factory: fix tests for ${name}`);
      } else if (fixes < phase.maxRetries) {
        fixes++;
        const prompt = P.commandFixPrompt(name, cmd, truncateTail(r.out));
        const agent = builderFor(r.out, git.changedFiles(wt, ctx.state.baseRef), tasks, phase);
        await fix(ctx, phase, agent, prompt, `factory: fix ${name} (attempt ${fixes})`);
      } else {
        const msg = `${name} still fails after ${phase.maxRetries} fix attempts. Continue anyway?`;
        if (!(await confirm(ctx, phase.id, msg))) throw new Paused(`final ${name} failing`);
        ctx.acceptedFailures.add(name);
        break;
      }
      r = await runCmd(cmd, wt);
    }
    if (r.code === 0) {
      log(ctx, phase.id, `final ${name} pass`);
      passed.push(`- ${name}: \`${cmd}\``);
    }
  }
  return passed;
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
  nameBranch(ctx, phase.id);
  if (state.build) git.resetHard(wt, state.build.lastTaskCommit);
  else state.build = { taskIndex: 0, lastTaskCommit: git.head(wt) };
  const b = state.build;
  save(ctx);
  const emptyBase = !git.git(["ls-tree", "--name-only", state.baseRef], wt);
  // A new project has nothing to install until the scaffold task adds a manifest: install before the next check instead.
  if (emptyBase) {
    ctx.needsInstall ??= new Set();
    ctx.needsInstall.add(wt);
  } else await install(ctx, wt, phase.id);

  const testCmd = state.commands.test;
  // A new project has no tests yet: leave the baseline unset so failing final tests still get fixed.
  if (testCmd && b.baselineTestsPass === undefined && !emptyBase) {
    b.baselineTestsPass = (await runCmd(testCmd, wt)).code === 0;
    log(
      ctx,
      phase.id,
      `baseline tests ${b.baselineTestsPass ? "pass" : "fail (pre-existing failures)"}`,
    );
    save(ctx);
  }

  // ponytail: only each task's own check runs per task; the project commands run once at the end.
  const planName = ctx.wf.phases.find((p) => p.type === "egm")?.output ?? "plan.md";
  const planSummary = (state.gateDetails[planName]?.[0] ?? "").replace(/^Summary: /, "");
  while (b.taskIndex < tasks.length) {
    safePoint(ctx);
    const wave = phase.parallel
      ? nextWave(tasks, b.taskIndex, ctx.wf.maxParallel)
      : [tasks[b.taskIndex]];
    if (wave.length > 1) await runWave(ctx, phase, wave, planSummary);
    else await runTask(ctx, phase, wave[0], wt, planSummary);
    b.lastTaskCommit = git.head(wt);
    b.taskIndex += wave.length;
    save(ctx);
  }

  await checkTestTypes(ctx, phase, tasks);
  let passed = await finalCommands(ctx, phase, tasks);

  if (!phase.reviewers.length) return;
  for (let round = 0; ; round++) {
    safePoint(ctx);
    let d = git.diff(wt, state.baseRef);
    if (d.length > 150_000)
      d = `${d.slice(0, 150_000)}\n…[diff truncated at 150k chars; inspect the worktree for the rest]`;
    const prompt = P.codeReviewPrompt(state, d, ctx.wf.checks, passed);
    const { blocking, all } = await review(ctx, phase.id, phase.reviewers, prompt);
    // Each review covers the whole change, so the last one says what is still open.
    state.openFindings = all.map(findingLine);
    save(ctx);
    if (!blocking.length) return;
    if (round >= phase.maxRetries) {
      const msg = `Code review still has ${blocking.length} blocking finding(s) after ${phase.maxRetries} fix rounds:\n${blocking.map(findingLine).join("\n")}\nContinue anyway?`;
      if (await confirm(ctx, phase.id, msg)) return;
      throw new Paused("blocking review findings");
    }
    // Route each finding to the task that owns its file: that task's builder fixes it, resuming the
    // session that wrote the code. Findings no task owns go to the default fixer in a fresh session.
    const groups = new Map<Task | undefined, Blocking[]>();
    for (const f of blocking) {
      const task = ownerOf(f.file, tasks);
      groups.set(task, [...(groups.get(task) ?? []), f]);
    }
    const before = git.head(wt);
    const replies: string[] = [];
    for (const [task, findings] of groups) {
      safePoint(ctx);
      const agent = task?.agent ?? phase.fixer;
      const reply = await fix(
        ctx,
        phase,
        agent,
        P.reviewFixPrompt(findings),
        `factory: address review findings (round ${round + 1}, ${task ? `${task.id} ` : ""}${agent})`,
        task && `task:${task.id}`,
      );
      replies.push(`${agent}: ${truncateTail(reply, 1000)}`);
    }
    if (git.head(wt) === before) {
      const msg = `The builders changed nothing for ${blocking.length} blocking finding(s):\n${blocking.map(findingLine).join("\n")}\nThey said:\n${replies.join("\n")}\nContinue anyway?`;
      if (await confirm(ctx, phase.id, msg)) return;
      throw new Paused("blocking review findings");
    }
    passed = await finalCommands(ctx, phase, tasks); // a fix can break what passed before
  }
}
