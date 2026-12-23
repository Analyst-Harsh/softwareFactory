import { copyFileSync, existsSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join, relative, resolve } from "node:path";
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
  LOCK_FILE,
  loadAgents,
  loadGuardrails,
  loadWorkflow,
  type Phase,
  type Workflow,
} from "./config.js";
import * as git from "./git.js";
import {
  agentError,
  clean,
  failureKey,
  keyLines,
  lastWords,
  problemText,
  suggestedFix,
} from "./problem.js";
import * as P from "./prompts.js";
import { revisePlan } from "./revision.js";
import * as st from "./state.js";
import type {
  AgentDef,
  DocOutput,
  FactoryEvent,
  Finding,
  HumanIO,
  PlanOutput,
  PlanRevision,
  Problem,
  ProblemAnswer,
  ProblemChoice,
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
  budgetAsk?: Promise<unknown>; // shared budget question (parallel reviewers ask once)
  accepted?: Map<string, Set<string>>; // final command -> the error lines the user chose to leave
  needsInstall?: Map<string, string>; // worktrees to install before the next checks -> output of the failed install, if any
  asking?: Promise<void>; // settles when the open problem is answered: one question at a time
  stopping?: string; // why the run is about to pause: no more questions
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
  state.problem = undefined;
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
interface Ask extends Omit<Problem, "file" | "no" | "choices"> {
  choices: ProblemChoice[]; // without pause
  no?: Problem["no"];
  pause?: string; // what pausing here means
  output?: string; // complete output, for the problem file
}

/**
 * Show a failure and wait for the user's decision; pausing throws. Nothing is ever accepted without them:
 * an answer that was not offered counts as pause.
 */
async function askProblem(ctx: Ctx, phase: string, a: Ask): Promise<ProblemAnswer> {
  const turn = ctx.asking;
  let release = () => {};
  ctx.asking = new Promise((r) => {
    release = r;
  });
  try {
    await turn;
    if (ctx.stopping) {
      logProblem(
        ctx,
        phase,
        `not asked, because the run is pausing: ${a.what}\n${a.cause[0] ?? ""}`,
      );
      throw new Paused(ctx.stopping);
    }
    const { pause, output, no = "pause", ...rest } = a;
    const p: Problem = {
      ...rest,
      says: a.says && { ...a.says, text: lastWords(a.says.text) },
      no,
      choices: [
        ...a.choices,
        { action: "pause", label: `Pause the run${pause ? ` (${pause})` : ""}` },
      ],
      file: "",
    };
    const full = [
      problemText(p),
      output && `===== Complete output =====\n${clean(output)}`,
      a.says && `===== Complete answer of ${a.says.agent} =====\n${clean(a.says.text)}`,
    ];
    p.file = st.writeProblem(ctx.state, `${full.filter(Boolean).join("\n\n")}\n`);
    emit(ctx, {
      type: "problem",
      phase,
      data: { status: "open", title: p.what, detail: p.cause.join("\n"), file: p.file },
    });
    let answer = await ctx.deps.io.problem(p);
    if (!p.choices.some((c) => c.action === answer.action)) answer = { action: "pause" };
    emit(ctx, { type: "problem", phase, data: { status: "answered", title: p.what, ...answer } });
    if (answer.action === "pause") {
      ctx.stopping = p.what;
      ctx.state.problem = p;
      save(ctx);
      throw new Paused(p.what);
    }
    return answer;
  } finally {
    release();
  }
}

/** Leave a failure as it is; the closing summary lists it. */
function leaveFailing(ctx: Ctx, what: string, why: string): void {
  if (!ctx.state.build) return;
  ctx.state.build.unfinished = { ...ctx.state.build.unfinished, [what]: why };
  save(ctx);
}

const suggests = (agent: string, text = "") => {
  const fix = suggestedFix(text);
  return fix ? [`${agent} suggests: ${fix}`] : [];
};

/** What helps after an agent call that ended with an error. */
function agentFixes(ctx: Ctx, name: string, error = ""): string[] {
  const agent = ctx.agents.get(name);
  const file = `.claude/agents/${name}.md`;
  const where = existsSync(join(ctx.state.repoRoot, file))
    ? `in ${file}`
    : `in your own copy of the built-in agent, ${file}`;
  if (error === "error_max_turns")
    return [
      "It ran out of steps: [r] lets it carry on from where it stopped",
      ...(agent?.maxTurns
        ? [
            `If that repeats, raise maxTurns (now ${agent.maxTurns}) ${where}, then pause and resume`,
          ]
        : []),
    ];
  if (error === "error_max_budget_usd")
    return [
      `[r] gives it the same amount again; or raise budgetUsd ${where}, then pause and resume`,
    ];
  if (/log ?in|authenticat|unauthori[sz]ed|api key|\b401\b/i.test(error))
    return ["Run `claude` in another terminal and log in, then choose [r]"];
  return ["If this looks temporary, like a network problem, choose [r]"];
}

const byHand = (ctx: Ctx, cwd: string) =>
  `Or fix it yourself in ${relative(ctx.state.repoRoot, cwd)}, then choose [r]. Don't pause first: pausing discards edits`;

/** "[m] …, then 2 fresh retries" */
const writeTo = (agent: string, retries: number): ProblemChoice => ({
  action: "message",
  label: `Write a message to ${agent}${retries ? `; it then has ${retries} fresh ${retries === 1 ? "retry" : "retries"}` : ""}`,
});

const accept = (label: string, what: string, more = ""): ProblemChoice => ({
  action: "accept",
  label: `Accept: ${label}`,
  confirm: `The run continues with this problem left as it is.${more ? ` ${more}` : ""} The closing summary lists ${what} under "left failing".`,
});

const tries = (n: number) => (n < 2 ? "1 try" : `${n} tries: the first and ${n - 1} more`);

/** These sessions work and just ran out of room, so they can carry on. */
const RAN_OUT = /^error_max_(turns|budget_usd)$/;

/** An agent the run can't do without: when it fails, the user decides how it tries again. */
async function callOrAsk<T>(
  ctx: Ctx,
  phase: string,
  agentName: string,
  o: Partial<RunAgentOptions> & { prompt: string },
  key: string,
  fresh: string, // the complete prompt, for a new session
): Promise<AgentResult<T>> {
  let r = await call<T>(ctx, phase, agentName, o, key);
  for (let broken = 0; !r.ok || (o.schema && !r.output && !r.text); ) {
    const ranOut = RAN_OUT.test(r.error ?? "");
    if (!ranOut) broken++;
    const a = await askProblem(ctx, phase, {
      what: `${agentName} could not finish the ${phase} step`,
      cause: [`${agentName} ${sentence(agentError(r.error, ctx.agents.get(agentName)))}`],
      where: `${phase} · ${agentName}`,
      says: { agent: agentName, text: r.text },
      fixes: [
        ...suggests(agentName, r.text),
        ...agentFixes(ctx, agentName, r.error),
        "This can't be accepted: the next steps need its document",
      ],
      choices: [writeTo(agentName, 0), { action: "retry", label: `Let ${agentName} try again` }],
      pause: "this step starts over on resume",
    });
    // A session that failed twice for another reason is probably the problem itself.
    const session = ranOut ? r.sessionId : broken < 2 ? (o.resume ?? r.sessionId) : undefined;
    const prompt = !session ? fresh : !ranOut && session === o.resume ? o.prompt : P.CARRY_ON;
    const note = a.message ? `\n\n${P.userNote(a.message)}` : "";
    r = await call<T>(ctx, phase, agentName, { ...o, prompt: prompt + note, resume: session }, key);
  }
  return r;
}

/** "ran out of steps …" follows the agent's name; anything else is quoted after a colon. */
const sentence = (s: string) => (/^(ran|reached|did|stopped) /.test(s) ? s : `stopped: ${s}`);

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
  if (res.limit) {
    ctx.stopping ??= `Claude can't continue: ${res.limit}`;
    throw new Paused(ctx.stopping);
  }
  if (state.costUsd >= ctx.wf.budgetUsd && !ctx.stopping) {
    ctx.budgetAsk ??= askProblem(ctx, phase, {
      what: `The run reached its $${ctx.wf.budgetUsd} budget`,
      cause: [`$${state.costUsd.toFixed(2)} spent so far`],
      where: phase,
      fixes: ["Raise budgetUsd in .factory/config.yaml, then pause and resume with the new budget"],
      choices: [
        {
          action: "accept",
          label: "Continue without a budget",
          confirm:
            "The run keeps spending and does not ask about the budget again until you resume it.",
        },
      ],
    });
    await ctx.budgetAsk;
  }
  return res;
}

/** Run reviewers fresh and in parallel; collect statuses and blocking (P0/P1) findings. */
async function review(
  ctx: Ctx,
  phase: string,
  reviewers: string[],
  prompt: string | ((reviewer: string) => string),
  askOnCrash = false, // code review: no later step would show that a reviewer never finished
) {
  const ask = (name: string) =>
    call<Verdict>(ctx, phase, name, {
      prompt: typeof prompt === "string" ? prompt : prompt(name),
      schema: P.VERDICT_SCHEMA,
    });
  const results = await Promise.all(reviewers.map(ask));
  for (const [i, name] of reviewers.entries()) {
    while (askOnCrash && (!results[i].ok || !results[i].output)) {
      const { error, text } = results[i];
      const a = await askProblem(ctx, phase, {
        what: `${name} did not finish its review`,
        cause: [
          `${name} ${sentence(agentError(error ?? "no structured output", ctx.agents.get(name)))}`,
        ],
        where: `${phase} · code review · ${name}`,
        says: { agent: name, text },
        fixes: agentFixes(ctx, name, error).filter((f) => !f.includes("carry on")),
        choices: [
          { action: "retry", label: `Run ${name} again, from the start` },
          accept(`continue without ${name}'s review`, "the code review"),
        ],
        pause: "the finished tasks are kept",
      });
      if (a.action === "accept") {
        leaveFailing(ctx, "code review", `${name} did not finish`);
        break;
      }
      results[i] = await ask(name);
    }
  }
  const statuses: string[] = [];
  const passed: boolean[] = []; // per reviewer; a crashed one has not passed
  const blocking: Blocking[] = [];
  const all: Blocking[] = [];
  results.forEach((r, i) => {
    const agent = reviewers[i];
    const v = r.output;
    if (!r.ok || !v) {
      // ponytail: a crashed plan reviewer doesn't block; it shows at the gate instead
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
  const finished = reviewers.filter((_, i) => results[i].ok && results[i].output);
  return { statuses, passed, blocking, all, finished };
}

const MAX_DIFF = 150_000;

/** What a reviewer said last, and the commit it said that about (unset if it did not see all of its diff). */
interface Reviewed {
  commit?: string;
  findings: Blocking[];
}

/** The part of the change one code reviewer gets to see. Agent files that set nothing get all of it. */
function reviewView(ctx: Ctx, name: string, last?: Reviewed) {
  const { worktree: wt, baseRef } = ctx.state;
  const agent = ctx.agents.get(name);
  const since = agent?.onlyNewChanges ? last?.commit : undefined;
  const leftOut = git
    .committedFiles(wt, since ?? baseRef)
    // The usual test paths only: a project may lock other files too, and those must be seen.
    .filter(
      (f) => LOCK_FILE.test(f) || (agent?.skipTests && isLockedPath(f, DEFAULT_LOCKED_PATHS)),
    );
  let diff = git.diff(wt, since ?? baseRef, leftOut);
  const complete = diff.length <= MAX_DIFF;
  if (!complete)
    diff = `${diff.slice(0, MAX_DIFF)}\n…[diff truncated at 150k chars; inspect the worktree for the rest]`;
  const earlier = since
    ? { files: git.committedFiles(wt, baseRef), findings: last?.findings ?? [] }
    : undefined;
  return { diff, complete, scope: { leftOut, earlier } };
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
  let r = await callOrAsk<DocOutput>(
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
    notes ? `${base}\n\n${P.revisePrompt(notes)}` : base,
  );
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

const firstPlanPrompt = (ctx: Ctx, phase: EgmPhaseT) =>
  P.planPrompt(ctx.state, phase.inputs, ctx.wf.commands, ctx.wf.checks, phase.note);

/** Puts the planner's changes on the plan. If they don't fit, it is asked again; then the user decides. */
async function applyRevision(
  ctx: Ctx,
  phase: EgmPhaseT,
  base: PlanOutput,
  first: AgentResult<PlanRevision>,
  fresh: string,
): Promise<AgentResult<PlanOutput>> {
  const key = `${phase.id}:elephant`;
  let r = first;
  for (let failed = 0; ; failed++) {
    const plan = r.output ? revisePlan(base, r.output) : ["no structured plan was returned"];
    if (!Array.isArray(plan)) return { ...r, output: plan };
    logProblem(ctx, phase.id, `the planner's changes did not fit the plan:\n${plan.join("\n")}`);
    let prompt = P.revisionFailedPrompt(plan);
    if (failed) {
      const a = await askProblem(ctx, phase.id, {
        what: `${phase.elephant}'s changes do not fit the plan`,
        cause: plan,
        where: `${phase.id} · ${phase.elephant}`,
        tried: tries(failed + 1),
        fixes: [`[r] asks ${phase.elephant} to write the changed parts out in full`],
        choices: [
          writeTo(phase.elephant, 0),
          { action: "retry", label: `Let ${phase.elephant} try again` },
        ],
        pause: "this step starts over on resume",
      });
      if (a.message) prompt += `\n\n${P.userNote(a.message)}`;
    }
    const o = { schema: P.PLAN_SCHEMA, prompt, resume: r.sessionId };
    r = await callOrAsk<PlanRevision>(
      ctx,
      phase.id,
      phase.elephant,
      o,
      key,
      `${fresh}\n\n${prompt}`,
    );
  }
}

async function elephant(
  ctx: Ctx,
  phase: EgmPhaseT,
  prompt: string,
  resume?: string,
  interactive = false, // may ask the user before writing the plan
  base?: PlanOutput, // set = the answer holds only the changes to this plan
): Promise<PlanOutput> {
  const key = `${phase.id}:elephant`;
  const same = { schema: P.PLAN_SCHEMA, maxQuestionRounds: 1 };
  const now = (name: string) => st.readArtifact(ctx.state, name) ?? "(none)";
  // A new session knows nothing of the plan so far.
  const fresh = resume
    ? `${firstPlanPrompt(ctx, phase)}\n\n# Current plan\n${now(phase.output)}\n\n# Current tasks\n${now("tasks.json")}\n\n${prompt}`
    : prompt;
  let r = await callOrAsk<PlanOutput>(
    ctx,
    phase.id,
    phase.elephant,
    { ...same, prompt, resume, interactive },
    key,
    fresh,
  );
  if (base) r = await applyRevision(ctx, phase, base, r, fresh);
  const problems = r.ok && r.output ? P.planFormatProblems(r.output.body) : [];
  if (problems.length && r.sessionId) {
    // Asked once: a plan in the wrong shape is still usable, so it never blocks the run.
    log(ctx, phase.id, `plan sent back for its format: ${problems.join("; ")}`);
    // Only the text comes back: rewriting every task card too would cost far more. The answer format
    // stays the plan's own, because a different one throws away the session's whole prompt cache.
    const o = { ...same, prompt: P.planFormatPrompt(problems), resume: r.sessionId };
    const again = await call<PlanOutput>(ctx, phase.id, phase.elephant, o, key);
    if (again.ok && again.output?.body.trim()) {
      const { summary, body } = again.output;
      r = {
        ...r,
        output: { ...r.output, summary: summary || r.output?.summary, body } as PlanOutput,
      };
    }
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
  const first = firstPlanPrompt(ctx, phase);
  let plan = revise
    ? await elephant(ctx, phase, resume ? revise : `${first}\n\n${revise}`, resume, true)
    : await elephant(ctx, phase, first, undefined, true);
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
      plan = await elephant(ctx, phase, P.planSettlePrompt(all), session, true, plan);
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
      plan,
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
  ctx.needsInstall ??= new Map();
  if (r.code === 0) ctx.needsInstall.delete(cwd);
  else {
    ctx.needsInstall.set(cwd, r.out);
    logProblem(ctx, phase, `install failed (\`${cmd}\`):\n${truncateTail(r.out, 2000)}`);
  }
}

/** Why a task isn't done. `text` is what its agent reads; `out` is the complete output. */
interface Failure {
  kind: "agent" | "locked" | "install" | "check" | "missing" | "commit";
  text: string;
  out?: string;
}

async function taskCheck(ctx: Ctx, task: Task, cwd: string, phase: string): Promise<Failure[]> {
  if (ctx.needsInstall?.has(cwd)) await install(ctx, cwd, phase);
  if (!task.check) return [];
  const { code, out } = await runCmd(task.check, cwd);
  if (code === 0) return [];
  const installOut = ctx.needsInstall?.get(cwd);
  const text = `check failed (\`${task.check}\`):\n${truncateTail(out)}`;
  return [
    ...(installOut
      ? [
          {
            kind: "install" as const,
            text: `install failed:\n${truncateTail(installOut, 2000)}`,
            out: installOut,
          },
        ]
      : []),
    { kind: code === 127 ? "missing" : "check", text, out }, // 127: command not found
  ];
}

/** Commit everything. Returns git's message if it refuses, e.g. a pre-commit hook that found a lint error. */
function tryCommit(cwd: string, message: string): string | undefined {
  try {
    git.commitAll(cwd, message);
  } catch (e) {
    return `git refused the commit:\n${truncateTail((e as Error).message)}`;
  }
}

const hookOutput = (refused: string) => refused.slice(refused.indexOf("\n") + 1);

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

/** The locked tests a failure names. Builders can't edit them, so a wrong one would fail their check forever. */
// ponytail: matched by file name, so same-named files elsewhere are offered too; the user sees the list
function lockedTestsIn(ctx: Ctx, cwd: string, failure: string): string[] {
  return git
    .git(["ls-files", "--cached", "--others", "--exclude-standard"], cwd)
    .split("\n")
    .filter((f) => isLockedPath(f, ctx.wf.lockedPaths) && isLockedPath(f, DEFAULT_LOCKED_PATHS))
    .filter((f) => failure.includes(basename(f)));
}

const testsChoice = (ctx: Ctx, phase: ImplementPhaseT, tests: string[]) =>
  tests.length
    ? {
        choices: [
          {
            action: "tests" as const,
            label: `Let ${phase.testBuilder} check whether the test itself is wrong`,
          },
        ],
        fixes: [
          `The output names a test that builders may not edit (${tests.join(", ")}). If the test is wrong, choose [t]`,
        ],
      }
    : { choices: [], fixes: [] };

/** The corrected check an agent suggests, unless it is the same or blocked. */
// ponytail: kept in memory only, so a resumed run asks again; save it to tasks.json if that annoys
function usableCheck(ctx: Ctx, phase: string, task: Task, text: string): string | undefined {
  const check = P.suggestedCheck(text);
  if (!check || !task.check || check === task.check) return undefined;
  const hit = blockedCommand(check, blockedList());
  if (!hit) return check;
  logProblem(ctx, phase, `${task.id}: suggested check not used, \`${hit}\` is blocked: ${check}`);
  return undefined;
}

/** The tasks that depend directly on this one. */
function neededBy(ctx: Ctx, id: string): string[] {
  const tasks = JSON.parse(st.readArtifact(ctx.state, "tasks.json") ?? "[]") as Task[];
  return tasks.filter((t) => t.deps?.includes(id)).map((t) => t.id);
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
  delete ctx.state.build?.unfinished?.[task.id];
  const card = () => {
    const notes = ctx.state.build?.notes?.[task.id];
    const text = P.taskCard(task, planSummary, ctx.state.commands, isTest);
    return notes ? `${text}\n\n${P.userNote(notes)}` : text;
  };
  const key = `task:${task.id}`;
  emit(ctx, {
    type: "task",
    phase: phase.id,
    agent: task.agent,
    data: { taskId: task.id, status: "start", title: task.title },
  });
  let res = await call(ctx, phase.id, task.agent, { prompt: card(), cwd, lockedPaths }, key);
  let lockedBase = before; // locked files must stay as they are here
  let left = phase.maxRetries;
  let calls = 1; // since the user last wrote
  let broken = 0; // agent errors in a row
  let stuck = false; // the last retry changed nothing
  let accepted: string | undefined; // why it stays unfinished
  let testsAsked = false;
  let refusedCheck: string | undefined;
  let says = { agent: task.agent, text: res.text };
  for (;;) {
    const failures: Failure[] = [];
    if (res.ok || RAN_OUT.test(res.error ?? "")) broken = 0;
    if (!res.ok && !accepted)
      failures.push({ kind: "agent", text: `agent error: ${res.error ?? "unknown"}` });
    if (!isTest) {
      const reverted = revertLocked(ctx, cwd, lockedBase, files);
      if (reverted.length && !accepted)
        failures.push({
          kind: "locked",
          text: `You modified locked test files (now reverted): ${reverted.join(", ")}. Do not edit tests; if a test seems wrong, say so in your final text.`,
        });
    }
    if (!accepted) failures.push(...(await taskCheck(ctx, task, cwd, phase.id)));
    const refused = failures.length ? undefined : tryCommit(cwd, message);
    if (refused) failures.push({ kind: "commit", text: refused, out: hookOutput(refused) });
    if (!failures.length) break;

    const has = (kind: Failure["kind"]) => failures.some((f) => f.kind === kind);
    const reason = failures.map((f) => f.text).join("\n\n");
    const fixable = res.ok && (has("check") || has("missing"));
    const check = fixable ? usableCheck(ctx, phase.id, task, res.text) : undefined;
    const newCheck = check !== refusedCheck ? check : undefined;
    const outOfTries = stuck || left <= 0 || has("missing");
    let note = "";
    if (outOfTries || newCheck) {
      const tests = isTest || testsAsked || !outOfTries ? [] : lockedTestsIn(ctx, cwd, reason);
      const empty = !git.changedFiles(cwd, before).length;
      const state = has("commit")
        ? "can't be committed: git refused it"
        : empty
          ? "wrote no files"
          : has("missing")
            ? "can't be checked: a command was not found"
            : has("agent")
              ? "stopped before it finished"
              : "still fails its check";
      const cause = failures.flatMap((f) =>
        f.kind === "agent"
          ? [`${task.agent} ${sentence(agentError(res.error, ctx.agents.get(task.agent)))}`]
          : f.kind === "locked"
            ? [f.text.split(". ")[0]]
            : [
                ...(f.kind === "install" ? ["The install command failed first:"] : []),
                ...keyLines(f.out ?? ""),
              ],
      );
      const needs = neededBy(ctx, task.id);
      const without = `continue ${empty ? "without" : "with"} ${task.id}${empty ? "" : " as it is"}${needs.length ? ` (${needs.join(", ")} ${needs.length > 1 ? "need" : "needs"} it)` : ""}`;
      const missingDeps = (task.deps ?? []).filter((d) => ctx.state.build?.unfinished?.[d]);
      const t = testsChoice(ctx, phase, tests);
      const max = phase.maxRetries;
      const again = !outOfTries
        ? `Keep the check and let ${task.agent} go on trying`
        : has("agent")
          ? `Let ${task.agent} try again`
          : has("missing")
            ? "Run the check again"
            : `Check again, then up to ${Math.max(1, max)} more ${max > 1 ? "tries" : "try"}`;
      const shown = git.snapshot(cwd);
      const a = await askProblem(ctx, phase.id, {
        what: `Task ${task.id} ${state}`,
        cause,
        where: `${phase.id} · ${task.id} ${task.title} · ${task.agent}`,
        command: has("check") || has("missing") ? task.check : undefined,
        tried: `${tries(calls)}${stuck ? "; the last one changed nothing" : ""}`,
        says,
        fixes: [
          ...missingDeps.map((d) => `${d}, which this task needs, was left unfinished`),
          ...suggests(says.agent, says.text),
          ...(newCheck ? [`${task.agent} says the check is wrong. [c] uses: ${newCheck}`] : []),
          ...t.fixes,
          ...(has("agent") ? agentFixes(ctx, task.agent, res.error) : []),
          ...(has("install")
            ? [`Fix the install command first: ${ctx.state.commands.install}`]
            : []),
          ...(has("missing")
            ? ["Install the missing tool, then choose [r]; or tell the agent which command to use"]
            : []),
          ...(stuck
            ? ["Its last try changed nothing, so a message helps more than another try"]
            : []),
          ...(has("commit")
            ? ["This can't be accepted: the factory never skips your git hooks"]
            : []),
          byHand(ctx, cwd),
        ],
        choices: [
          writeTo(task.agent, max),
          { action: "retry", label: again },
          ...t.choices,
          ...(newCheck
            ? [
                {
                  action: "check" as const,
                  label: "Use the corrected check",
                  confirm: `Now: ${task.check}\nNew: ${newCheck}`,
                },
              ]
            : []),
          ...(has("commit")
            ? []
            : [
                accept(
                  without,
                  task.id,
                  empty && needs.length ? `${needs.join(", ")} will probably fail too.` : "",
                ),
              ]),
        ],
        no: outOfTries ? "pause" : "retry",
        pause: `${task.id} starts over on resume`,
        output: failures.map((f) => f.out ?? f.text).join("\n\n"),
      });
      if (a.action === "accept") {
        accepted = `${state}${empty || !cause.length ? "" : `: ${cause[0].trim()}`}`;
        stuck = false;
        continue; // it still has to be committed
      }
      if (a.action === "check") {
        task.check = newCheck;
        stuck = false;
        continue;
      }
      if (a.action === "tests") {
        logProblem(ctx, phase.id, `${task.id}: sent to ${phase.testBuilder}:\n${reason}`);
        const prompt = P.testFixPrompt(tests, truncateTail(reason));
        const r = await call(ctx, phase.id, phase.testBuilder, { prompt, cwd, lockedPaths: [] });
        says = { agent: phase.testBuilder, text: r.text };
        // From here on, these tests are locked as the test builder left them.
        revertLocked(ctx, cwd, lockedBase, [...files, ...tests]);
        lockedBase = git.snapshot(cwd);
        testsAsked = true;
        stuck = false;
        continue; // check again
      }
      if (a.action === "message" && a.message) {
        const b = ctx.state.build;
        if (b) {
          const all = [b.notes?.[task.id], a.message].filter(Boolean).join("\n\n");
          b.notes = { ...b.notes, [task.id]: all };
          save(ctx);
        }
        note = `\n\n${P.userNote(a.message)}`;
        left = max + 1; // the try that carries the message is not one of the retries
        calls = 0;
        accepted = undefined;
        testsAsked = false;
        refusedCheck = undefined;
      } else {
        refusedCheck = newCheck ?? refusedCheck;
        if (outOfTries) {
          left = Math.max(1, max);
          testsAsked = false;
          stuck = false;
          lockedBase = git.snapshot(cwd); // what the user changed by hand, tests included, stays
          const edited = git.snapshot(cwd) !== shown;
          if (edited) res = { ...res, ok: true };
          if (res.ok || accepted) continue; // check first: they may have fixed it themselves
        }
      }
    }
    left--;
    calls++;
    if (!res.ok && !RAN_OUT.test(res.error ?? "")) broken++;
    emit(ctx, {
      type: "task",
      phase: phase.id,
      agent: task.agent,
      data: { taskId: task.id, status: "retry", attempt: Math.max(1, calls - 1), reason },
    });
    const retry = P.retryPrompt(truncateTail(reason), isTest, task.id) + note;
    // A session that failed twice in a row is probably the problem itself.
    const session = broken < 2 ? res.sessionId : undefined;
    const tree = git.snapshot(cwd);
    res = await call(
      ctx,
      phase.id,
      task.agent,
      { prompt: session ? retry : `${card()}\n\n${retry}`, resume: session, cwd, lockedPaths },
      key,
    );
    says = { agent: task.agent, text: res.text };
    stuck = res.ok && !refused && git.snapshot(cwd) === tree;
  }
  if (accepted) leaveFailing(ctx, task.id, accepted);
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
    data: accepted
      ? { taskId: task.id, status: "failed", reason: `left as it is: ${accepted}` }
      : { taskId: task.id, status: "done" },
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
      extra.map((w) =>
        runTask(ctx, phase, w.t, w.path, planSummary).catch((e) => {
          log(ctx, phase.id, `${w.t.id} stopped; the run pauses once the tasks beside it finish`);
          throw e;
        }),
      ),
    );
    const failed = settled.find((s) => s.status === "rejected");
    if (failed) {
      // Keep what the others finished, so a resume doesn't pay for them again.
      const kept = extra.filter(
        (w, i) => settled[i].status === "fulfilled" && git.mergeBranch(state.worktree, w.branch),
      );
      for (const w of kept) delete state.sessions[`task:${w.t.id}`];
      if (state.build) {
        state.build.finished = [...(state.build.finished ?? []), ...kept.map((w) => w.t.id)];
        state.build.lastTaskCommit = git.head(state.worktree);
      }
      save(ctx);
      throw (failed as PromiseRejectedResult).reason;
    }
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
  o: { sessionKey?: string; resume?: string } = {}, // e.g. task:T3 → resume the session that built the code
): Promise<AgentResult> {
  const before = git.head(ctx.state.worktree);
  const lockedPaths = editsTests(ctx, phase, agent) ? [] : ctx.wf.lockedPaths;
  const resume = o.resume ?? (o.sessionKey ? ctx.state.sessions[o.sessionKey] : undefined);
  let res = await call(ctx, phase.id, agent, { prompt, lockedPaths, resume }, o.sessionKey);
  // ponytail: any failure of a resumed call retries fresh (covers sessions from parallel worktrees, which can't resume here)
  if (!res.ok && resume) {
    log(
      ctx,
      phase.id,
      `could not resume ${o.sessionKey ?? agent} (${res.error ?? "error"}); fixing in a fresh session`,
    );
    res = await call(ctx, phase.id, agent, { prompt, lockedPaths }, o.sessionKey);
  }
  return commitFix(ctx, phase, agent, message, before, res, o.sessionKey);
}

/** Commit what is in the worktree; the agent, and then the user, deal with a refusal. */
async function commitFix(
  ctx: Ctx,
  phase: ImplementPhaseT,
  agent: string,
  message: string,
  before: string, // locked files must stay as they are here
  res: AgentResult = { ok: true, text: "", costUsd: 0 },
  sessionKey?: string,
): Promise<AgentResult> {
  const wt = ctx.state.worktree;
  const unlocked = editsTests(ctx, phase, agent);
  let lockedBase = before;
  for (let left = phase.maxRetries, calls = 0; ; left--) {
    if (!unlocked) {
      const reverted = revertLocked(ctx, wt, lockedBase, []);
      if (reverted.length)
        log(ctx, phase.id, `reverted fixer changes to locked files: ${reverted.join(", ")}`);
    }
    const refused = tryCommit(wt, message);
    if (!refused) break;
    logProblem(ctx, phase.id, `${message}: ${refused}`);
    let note = "";
    if (left <= 0) {
      const a = await askProblem(ctx, phase.id, {
        what: "Git refused to commit a fix",
        cause: keyLines(hookOutput(refused)),
        where: `${phase.id} · ${message} · ${agent}`,
        tried: tries(calls + 1),
        says: { agent, text: res.text },
        fixes: [
          ...suggests(agent, res.text),
          "This can't be accepted: the factory never skips your git hooks",
          byHand(ctx, wt),
        ],
        choices: [
          writeTo(agent, phase.maxRetries),
          { action: "retry", label: "Commit again, then let the agent try" },
        ],
        pause: "this fix is discarded and made again on resume",
        output: refused,
      });
      if (a.action === "retry") {
        left = Math.max(1, phase.maxRetries) + 1;
        lockedBase = git.snapshot(wt);
        continue;
      }
      note = `\n\n${P.userNote(a.message ?? "")}`;
      left = phase.maxRetries + 1;
      calls = 0;
    }
    calls++;
    const prompt = P.retryPrompt(refused, unlocked) + note;
    const lockedPaths = unlocked ? [] : ctx.wf.lockedPaths;
    res = await call(
      ctx,
      phase.id,
      agent,
      { prompt, lockedPaths, resume: res.sessionId },
      sessionKey,
    );
  }
  if (ctx.state.build) ctx.state.build.lastTaskCommit = git.head(wt);
  save(ctx);
  return res;
}

/** Keep what the user changed by hand, tests included. */
async function commitByHand(ctx: Ctx, phase: ImplementPhaseT, what: string): Promise<void> {
  const wt = ctx.state.worktree;
  if (!git.isDirty(wt)) return;
  await commitFix(ctx, phase, phase.fixer, `factory: your fix for ${what}`, git.snapshot(wt));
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
    const what = `types of ${t.id}'s tests`;
    let r = await runCmd(cmd, wt);
    let note = "";
    let says = { agent: phase.testBuilder, text: "" };
    for (let step = 0; r.code !== 0; ) {
      const out = truncateTail(r.out);
      if (step === 2) {
        const a = await askProblem(ctx, phase.id, {
          what: `The ${what} still fail`,
          cause: keyLines(r.out),
          where: `${phase.id} · ${t.id} ${t.title} · ${says.agent}`,
          command: cmd,
          tried: `${phase.testBuilder} looked at the tests, then ${says.agent} at the code`,
          says,
          fixes: [
            ...(ctx.state.build?.unfinished?.[t.id] ? [`${t.id} itself was left unfinished`] : []),
            ...suggests(says.agent, says.text),
            byHand(ctx, wt),
          ],
          choices: [
            {
              action: "message",
              label: `Write a message to ${phase.testBuilder}; both agents then try again`,
            },
            { action: "retry", label: "Check again, then let both agents try again" },
            accept("continue with these type errors", `the ${what}`),
          ],
          pause: "the finished tasks are kept",
          output: r.out,
        });
        if (a.action === "accept") {
          leaveFailing(ctx, what, keyLines(r.out, 1)[0]?.trim() ?? "failed");
          break;
        }
        step = 0;
        note = a.message ? `\n\n${P.userNote(a.message)}` : note;
        if (a.action === "retry") {
          await commitByHand(ctx, phase, what);
          r = await runCmd(cmd, wt);
          continue;
        }
      }
      const agent = !step
        ? phase.testBuilder
        : builderFor(r.out, git.changedFiles(wt, ctx.state.baseRef), tasks, phase);
      logProblem(ctx, phase.id, `${what} fail (\`${cmd}\`), sent to ${agent}:\n${out}`);
      safePoint(ctx);
      const prompt = !step
        ? P.typeFixPrompt(t.files, cmd, out)
        : P.commandFixPrompt("type check", cmd, out);
      const message = `factory: fix types for ${t.id} (${agent})`;
      const res = await fix(ctx, phase, agent, prompt + note, message);
      says = { agent, text: res.text };
      step++;
      r = await runCmd(cmd, wt);
    }
    if (r.code !== 0) continue;
    delete ctx.state.build?.unfinished?.[what];
    log(ctx, phase.id, `${what} pass`);
  }
}

/** Run build → lint → test once each; a failing one goes to the fixer, then reruns only that command. */
async function finalCommands(ctx: Ctx, phase: ImplementPhaseT, tasks: Task[]): Promise<string[]> {
  const wt = ctx.state.worktree;
  const passed: string[] = [];
  // e.g. a new project whose tasks had no checks: deps were never installed
  if (ctx.needsInstall?.has(wt)) await install(ctx, wt, phase.id);
  ctx.accepted ??= new Map();
  for (const name of ["build", "lint", "test"] as const) {
    const cmd = ctx.state.commands[name];
    if (!cmd) continue;
    let r = await runCmd(cmd, wt);
    if (name === "test" && r.code !== 0 && ctx.state.build?.baselineTestsPass === false) {
      // ponytail: baseline already red, so regressions can't be told apart from old failures; per-test diffing would fix that
      log(ctx, phase.id, "tests fail, but the baseline was already failing — not auto-fixing");
      leaveFailing(ctx, "final test", "failed before the run too, so it was not fixed");
      continue;
    }
    const max = phase.maxRetries;
    let left = max;
    let calls = 0; // since the user last wrote
    let testsAsked = false;
    let notes = "";
    let says: { agent: string; text: string } | undefined;
    let session: string | undefined; // of the agent that last tried, for the user's message
    while (r.code !== 0) {
      logProblem(ctx, phase.id, `final ${name} fail (\`${cmd}\`):\n${truncateTail(r.out)}`);
      const known = ctx.accepted.get(name);
      if (known && failureKey(r.out).every((l) => known.has(l))) break; // accepted before, and nothing new
      safePoint(ctx);
      const owner = builderFor(r.out, git.changedFiles(wt, ctx.state.baseRef), tasks, phase);
      // Before the fixer: it can't edit tests, so for a wrong test it could only work around the rule.
      const tests = testsAsked ? [] : lockedTestsIn(ctx, wt, r.out);
      let resume: string | undefined;
      let agent = owner;
      if (tests.length || left <= 0) {
        const last = says && says.agent !== phase.testBuilder ? says.agent : owner;
        const early = left > 0;
        const t = testsChoice(ctx, phase, tests);
        const a = await askProblem(ctx, phase.id, {
          what: `The final ${name} command ${early ? "fails" : "still fails"}`,
          cause: keyLines(r.out),
          where: `${phase.id} · final ${name} · ${last}`,
          command: cmd,
          tried: calls ? tries(calls) : undefined,
          says,
          fixes: [
            ...(says ? suggests(says.agent, says.text) : []),
            ...t.fixes,
            ...Object.entries(ctx.state.build?.unfinished ?? {})
              .filter(([id]) => id !== `final ${name}`)
              .map(([id, why]) => `Left unfinished earlier, and maybe the reason: ${id} (${why})`),
            byHand(ctx, wt),
          ],
          choices: [
            writeTo(last, max),
            {
              action: "retry",
              label: early
                ? `Let ${last} fix the code (up to ${left} ${left > 1 ? "tries" : "try"})`
                : `Run it again, then up to ${Math.max(1, max)} more ${max > 1 ? "tries" : "try"}`,
            },
            ...t.choices,
            accept(`continue with ${name} failing`, `the final ${name}`),
          ],
          no: early ? "retry" : "pause",
          pause: "the finished tasks are kept",
          output: r.out,
        });
        if (tests.length) testsAsked = true;
        if (a.action === "accept") {
          ctx.accepted.set(name, new Set([...(known ?? []), ...failureKey(r.out)]));
          leaveFailing(ctx, `final ${name}`, keyLines(r.out, 1)[0]?.trim() || "failed");
          break;
        }
        if (a.action === "tests") {
          const prompt = P.testFixPrompt(tests, truncateTail(r.out));
          const message = `factory: fix tests for ${name}`;
          const res = await fix(ctx, phase, phase.testBuilder, prompt, message);
          says = { agent: phase.testBuilder, text: res.text };
          r = await runCmd(cmd, wt);
          continue;
        }
        if (a.action === "message") {
          notes += `\n\n${P.userNote(a.message ?? "")}`;
          left = max + 1; // the try that carries the message is not one of the retries
          calls = 0;
          testsAsked = false;
          agent = last;
          resume = session;
        } else if (!early || git.isDirty(wt)) {
          // Run it first: the user may have fixed it, or installed what was missing.
          if (!early) {
            left = Math.max(1, max);
            testsAsked = false;
          }
          await commitByHand(ctx, phase, `the final ${name}`);
          r = await runCmd(cmd, wt);
          if (r.code === 0) break;
          if (!early) continue;
        }
      }
      left--;
      calls++;
      const prompt = P.commandFixPrompt(name, cmd, truncateTail(r.out)) + notes;
      const message = `factory: fix ${name} (attempt ${calls})`;
      const res = await fix(ctx, phase, agent, prompt, message, { resume });
      says = { agent, text: res.text };
      session = res.sessionId;
      r = await runCmd(cmd, wt);
    }
    if (r.code === 0) {
      delete ctx.state.build?.unfinished?.[`final ${name}`];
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
    ctx.needsInstall ??= new Map();
    ctx.needsInstall.set(wt, "");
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
    const left = wave.filter((t) => !b.finished?.includes(t.id));
    if (left.length > 1) await runWave(ctx, phase, left, planSummary);
    else if (left.length) await runTask(ctx, phase, left[0], wt, planSummary);
    b.lastTaskCommit = git.head(wt);
    b.taskIndex += wave.length;
    save(ctx);
  }

  await checkTestTypes(ctx, phase, tasks);
  let passed = await finalCommands(ctx, phase, tasks);

  if (!phase.reviewers.length) return;
  const max = phase.maxRetries;
  const last = new Map<string, Reviewed>();
  for (let round = 1, left = max; ; round++) {
    safePoint(ctx);
    const commit = git.head(wt);
    const views = new Map(phase.reviewers.map((r) => [r, reviewView(ctx, r, last.get(r))]));
    const prompt = (r: string) => {
      const v = views.get(r) as ReturnType<typeof reviewView>;
      return P.codeReviewPrompt(state, v.diff, ctx.wf.checks, passed, v.scope);
    };
    delete b.unfinished?.["code review"]; // this review says what is open now
    const res = await review(ctx, phase.id, phase.reviewers, prompt, true);
    const { blocking, all, finished } = res;
    // Each reviewer repeats what is still true, so its last answer is complete. One that crashed keeps its earlier one.
    for (const r of finished)
      last.set(r, {
        commit: views.get(r)?.complete ? commit : undefined,
        findings: all.filter((f) => f.agent === r),
      });
    state.openFindings = [...last.values()].flatMap((l) => l.findings.map(findingLine));
    save(ctx);
    if (!blocking.length) return;
    // Route each finding to the task that owns its file: that task's builder fixes it, resuming the
    // session that wrote the code. Findings no task owns go to the default fixer in a fresh session.
    const groups = new Map<Task | undefined, Blocking[]>();
    for (const f of blocking) {
      const task = ownerOf(f.file, tasks);
      groups.set(task, [...(groups.get(task) ?? []), f]);
    }
    const builders = [...new Set([...groups.keys()].map((t) => t?.agent ?? phase.fixer))];
    const before = git.head(wt);
    let replies: { agent: string; text: string }[] = [];
    // Until the code changes: another review of the same code would only cost money.
    for (let unchanged = false; git.head(wt) === before; unchanged = true) {
      let note = "";
      if (left <= 0 || unchanged) {
        const n = `${blocking.length} blocking ${blocking.length > 1 ? "findings" : "finding"}`;
        const a = await askProblem(ctx, phase.id, {
          what: `Code review still has ${n}`,
          cause: blocking.map(findingLine),
          where: `${phase.id} · code review · ${builders.join(", ")}`,
          tried: unchanged
            ? "the builders changed nothing for them"
            : `${round - 1} ${round > 2 ? "rounds" : "round"} of fixes`,
          says: replies.length
            ? {
                agent: builders.join(", "),
                text: replies
                  .map((r) => (replies.length > 1 ? `${r.agent}: ` : "") + r.text)
                  .join("\n\n"),
              }
            : undefined,
          fixes: [
            ...blocking.flatMap((f) => (f.fix ? [`${f.agent} suggests: ${f.fix}`] : [])),
            ...replies.flatMap((r) => suggests(r.agent, r.text)),
            ...(unchanged ? ["If the builders are right that a finding is wrong, accept it"] : []),
            byHand(ctx, wt),
          ],
          choices: [
            writeTo(builders.join(" and "), max),
            { action: "retry", label: "Send the findings to the builders again" },
            accept("continue with these findings open", "the code review"),
          ],
          pause: "the finished tasks are kept; the review runs again",
        });
        if (a.action === "accept") {
          leaveFailing(ctx, "code review", `${n} accepted`);
          return;
        }
        if (a.message) note = `\n\n${P.userNote(a.message)}`;
        left = a.message ? max + 1 : Math.max(1, max);
        await commitByHand(ctx, phase, "the code review");
        if (a.action === "retry" && git.head(wt) !== before) break; // fixed by hand: review that
      }
      left--;
      replies = [];
      for (const [task, findings] of groups) {
        safePoint(ctx);
        const agent = task?.agent ?? phase.fixer;
        const start = git.head(wt);
        const res = await fix(
          ctx,
          phase,
          agent,
          P.reviewFixPrompt(findings) + note,
          `factory: address review findings (round ${round}, ${task ? `${task.id} ` : ""}${agent})`,
          { sessionKey: task && `task:${task.id}` },
        );
        if (task && git.head(wt) !== start) delete b.unfinished?.[task.id];
        replies.push({ agent, text: res.text });
      }
    }
    passed = await finalCommands(ctx, phase, tasks); // a fix can break what passed before
  }
}
