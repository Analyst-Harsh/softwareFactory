// Shared contracts between engine, agent runner and UI. Keep this file the single source of truth.

export type Severity = "P0" | "P1" | "P2" | "P3";

export interface Finding {
  severity: Severity;
  issue: string;
  file?: string;
  fix?: string;
}

/** Structured output returned by every reviewer agent. */
export interface Verdict {
  verdict: "pass" | "changes";
  findings: Finding[];
}

/** Structured output returned by document-writing agents (requirements, architect, codebase-mapper). */
export interface DocOutput {
  summary: string; // 5-10 lines shown at gates
  body: string; // full markdown written to the artifact file
}

/** One unit of build work. Produced by the planner, consumed by the implement phase. */
export interface Task {
  id: string;
  title: string;
  agent: string; // builder agent name, e.g. "backend-builder"
  deps: string[];
  files: string[]; // files/globs the task expects to touch
  description: string;
  interfaces?: string; // signatures/contracts the task must honour
  acceptance: string[];
  check?: string; // a scoped shell command that verifies only this task
  typeCheck?: string; // test tasks: type-checks their files, run once all the code exists
}

/** Planner (Elephant) structured output. */
export interface PlanOutput extends DocOutput {
  tasks: Task[];
  declined: { issue: string; reason: string }[]; // Goldfish findings deliberately not applied
  commands?: Commands; // install/build/lint/test the planner picked; .factory/config.yaml wins per key
  branch?: string; // descriptive branch name, e.g. feat/todo-list
}

/** One change to a plan. Without `task`, `field` is "body" or "summary". */
export interface PlanEdit {
  task?: string;
  field: string;
  old: string;
  new: string;
}

/** What the planner returns for review findings: only what changes; blank or left out = unchanged. */
export interface PlanRevision extends PlanOutput {
  edits?: PlanEdit[];
  removeTasks?: string[];
}

export interface Commands {
  install?: string;
  build?: string;
  lint?: string;
  test?: string;
}

/** Agent definition parsed from .claude/agents/<name>.md frontmatter + body. */
export interface AgentDef {
  name: string;
  description: string;
  prompt: string; // markdown body = system prompt
  tools?: string[]; // allowed tools; anything else is denied. undefined = all tools (no `tools:` line)
  model?: string; // e.g. "opus", "sonnet", "haiku", "claude-opus-5-5[1m]"
  maxTurns?: number;
  budgetUsd?: number; // per-call cap, maps to maxBudgetUsd
  canEditTests?: boolean; // may edit lockedPaths (the test builder); unset → the workflow's testBuilder
  skipTests?: boolean; // code review: test files are listed, not shown
  onlyNewChanges?: boolean; // code review: later rounds show what changed since its last review
}

// ---------- events (events.jsonl is the GUI contract) ----------

export type EventType =
  | "run_start"
  | "run_end"
  | "phase_start"
  | "phase_end"
  | "agent_start"
  | "agent_text" // assistant text (truncated)
  | "tool_use" // { tool, summary }
  | "agent_end" // { ok, costUsd, tokens, error? }
  | "gate" // gate opened / decided
  | "question" // questions asked / answered
  | "task" // { taskId, status: "start" | "done" | "failed" | "retry" }
  | "review" // { agent, verdict, findings }
  | "problem" // a failure the user decides on: { status: "open" | "answered", title, ... }
  | "log"
  | "error";

export interface TokenUsage {
  inputTokens: number;
  outputTokens: number;
  cacheCreationTokens: number;
  cacheReadTokens: number;
}

export interface FactoryEvent {
  ts: string; // ISO timestamp
  runId: string;
  phase?: string; // phase id
  agent?: string; // agent name
  type: EventType;
  data?: Record<string, unknown>;
}

// ---------- human interaction (implemented by the UI: Ink dashboard, plain, answers-file) ----------

export interface QuestionOption {
  label: string;
  description?: string;
}

/** Mirrors the SDK's AskUserQuestion input item. */
export interface Question {
  question: string;
  header: string;
  options: QuestionOption[];
  multiSelect: boolean;
}

export interface GateRequest {
  title: string; // e.g. "Approve plan"
  path: string; // absolute path of the current revision (shown, clickable)
  prevPath?: string; // absolute path of the previous revision, for [d]iff
  revision: number;
  summary: string;
  details?: string[]; // extra lines, e.g. reviewer status, open findings, task count
  costUsd: number;
}

export type GateDecision =
  | { action: "approve" } // approved (possibly after the user edited the file in $EDITOR)
  | { action: "changes"; notes: string } // send notes back to the same agent session
  | { action: "quit" }; // save & exit; resume returns to this gate

export type ProblemAction = "message" | "retry" | "tests" | "check" | "accept" | "pause";

export interface ProblemChoice {
  action: ProblemAction;
  label: string;
  confirm?: string; // set → ask yes/no first, showing this
}

/** Something failed and the user decides what happens next. */
export interface Problem {
  what: string; // one plain sentence
  cause: string[]; // the most useful lines
  where: string; // step · task · agent
  command?: string;
  tried?: string;
  says?: { agent: string; text: string };
  fixes: string[];
  choices: ProblemChoice[]; // pause is always one of them
  no: "retry" | "pause"; // what a plain "no" means: carry on trying while tries are left, else pause
  file: string; // complete output and complete agent answer
}

export interface ProblemAnswer {
  action: ProblemAction;
  message?: string;
}

export interface HumanIO {
  /** Ask one batch (1-4) of questions. Returns question text -> answer (labels joined with ", " for multiSelect). */
  ask(questions: Question[]): Promise<Record<string, string>>;
  /** Show an approval gate. View/diff/edit happen inside the UI; only the final decision comes back. */
  gate(req: GateRequest): Promise<GateDecision>;
  /** Yes/no confirmation before a run starts (dirty tree, git init). */
  confirm(message: string): Promise<boolean>;
  /** Show a failure with its possible fixes, and return what the user chose. */
  problem(p: Problem): Promise<ProblemAnswer>;
  /** Live event feed for rendering. */
  notify(event: FactoryEvent): void;
  /** True once the user asked to pause ([p] / Ctrl-C). Engine checks this at safe points. */
  pauseRequested(): boolean;
  /** Tear down (unmount Ink etc). */
  close(): void;
}

// ---------- run state (.factory/runs/<id>/state.json) ----------

export type RunStatus = "running" | "paused" | "done" | "failed";

export interface RunState {
  id: string;
  workflow: string; // workflow name, e.g. "feature"
  requirement: string;
  status: RunStatus;
  createdAt: string;
  repoRoot: string; // user's repo (never modified except .factory/)
  worktree: string; // absolute path of the run's git worktree (agents' cwd)
  branch: string; // factory/<id> until the build starts, then plannedBranch
  openFindings?: string[]; // what the last code review still noted, for the closing summary
  plannedBranch?: string; // the planner's name for it, if usable
  baseRef: string; // commit the run branched from
  phaseIndex: number; // index into workflow.phases of the phase to (re)run
  sessions: Record<string, string>; // key (e.g. "planner", "requirements") -> SDK session id
  artifacts: Record<string, number>; // artifact name ("plan.md") -> latest revision number
  gatePrev?: Record<string, number>; // artifact name -> revision [d] diffs against at its gate (set after an edited approve)
  costUsd: number;
  tokens?: TokenUsage; // optional so pre-change state.json loads
  commands: Commands; // resolved: .factory/config.yaml, then the planner's for missing keys
  gateDetails: Record<string, string[]>; // artifact name -> extra lines for its gate (e.g. open findings)
  build?: {
    taskIndex: number; // next task to run
    lastTaskCommit: string; // safe point to reset to on resume
    baselineTestsPass?: boolean;
    finished?: string[]; // tasks of an interrupted parallel wave that are already merged
    unfinished?: Record<string, string>; // what (task id, "final test", …) -> why, for failures that were left as they are
    notes?: Record<string, string>; // task id -> what the user told its agent, kept for a resume
    outOfScope?: Record<string, string[]>; // task id -> files it changed that its task didn't list
  };
  problem?: Problem; // the failure the user paused at, shown again at the end
  note?: string; // why it paused/failed, shown by `factory status`
  worktreeRemoved?: boolean; // done run whose worktree was removed (branch kept)
}
