# Module contracts (build-time coordination)

Read with `docs/PLAN.md`, `src/types.ts` and `src/config.ts`. Those two source files are shared and frozen.
If you need a change there, do NOT edit them. Report the change you need in your final message.
All imports use the `.js` suffix (ESM, NodeNext). Node >= 22. TypeScript strict. No new dependencies beyond package.json.

## Ownership
| Owner | Files |
|---|---|
| runtime | `src/state.ts`, `src/git.ts`, `src/agent.ts`, `src/init.ts`, `src/cli.ts`, `test/runtime.test.ts` |
| engine  | `src/engine.ts`, `src/prompts.ts`, `test/engine.test.ts` |
| ui      | `src/ui/**`, `test/ui.test.ts` |
| templates | `templates/**`, `README.md` |

## src/state.ts (runtime)
```ts
export function runDir(repoRoot: string, id: string): string;              // <repoRoot>/.factory/runs/<id>
export function writeArtifact(state: RunState, name: string, content: string):
  { path: string; rev: number; prevPath?: string };                        // writes artifacts/<base>.v<rev><ext>, bumps state.artifacts[name]; also writes artifacts/<name> (latest copy). Does not save state.
export function artifactPath(state: RunState, name: string, rev?: number): string; // rev omitted = latest revision path
export function readArtifact(state: RunState, name: string): string | undefined;   // latest content (reads artifacts/<name>)
export function saveState(state: RunState): void;                          // atomic: write tmp + rename
export function loadState(repoRoot: string, id: string): RunState;
export function listRuns(repoRoot: string): RunState[];                    // newest first
export function appendEvent(state: RunState, ev: FactoryEvent): void;      // append JSON line to runs/<id>/events.jsonl
export function newRunId(): string;                                        // short hex, e.g. "7f3a2c"
```

## src/git.ts (runtime)
```ts
export function sh(cmd: string, cwd: string, timeoutMs?: number): { code: number; out: string }; // bash -lc, stdout+stderr combined, never throws
export function git(args: string[], cwd: string): string;                  // trimmed stdout; throws Error(stderr) on failure
export function repoRootOf(cwd: string): string | undefined;
export function hasCommits(cwd: string): boolean;
export function isDirty(cwd: string): boolean;                             // ignores .factory/runs and .factory/worktrees
export function head(cwd: string): string;
export function addWorktree(repoRoot: string, path: string, branch: string, ref: string): void;
export function removeWorktree(repoRoot: string, path: string): void;
export function changedFiles(cwd: string, since: string): string[];        // tracked changes since commit + untracked, repo-relative
export function commitAll(cwd: string, message: string): string;           // git add -A; commit if anything staged; returns HEAD
export function resetHard(cwd: string, ref: string): void;                 // reset --hard ref + clean -fd
export function diff(cwd: string, from: string, to?: string): string;      // git diff from...to (default HEAD)
export function mergeBranch(cwd: string, branch: string): boolean;         // merge --no-ff; on conflict abort and return false
```

## src/agent.ts (runtime)
```ts
export interface RunAgentOptions {
  agent: AgentDef;
  prompt: string;
  cwd: string;
  runId: string;
  phase: string;
  emit: (e: Omit<FactoryEvent, "ts" | "runId">) => void;
  io: HumanIO;
  schema?: Record<string, unknown>;    // JSON schema -> outputFormat; result in AgentResult.output
  resume?: string;                     // SDK session id to continue
  interactive?: boolean;               // allow AskUserQuestion (routes to io.ask)
  maxQuestionRounds?: number;          // after this many asks, deny with "decide yourself and document assumptions"
  lockedPaths?: string[];              // deny Write/Edit/MultiEdit/NotebookEdit on matching paths (config.isLockedPath, relative to cwd)
  sandbox?: { enabled: boolean; allowedDomains: string[] };
}
export interface AgentResult<T = unknown> {
  ok: boolean;
  output?: T;            // structured_output when schema given
  text: string;          // final result text
  sessionId?: string;
  costUsd: number;
  tokens?: TokenUsage;   // always set by runAgent (zeros if the SDK reported no usage); optional in the type so test fakes compile
  error?: string;        // result subtype or exception message
}
export type RunAgent = <T = unknown>(o: RunAgentOptions) => Promise<AgentResult<T>>;
export const runAgent: RunAgent;
```
Behaviour: one top-level `query()` per call. `systemPrompt: { type: "preset", preset: "claude_code", append: agent.prompt }`, `settingSources: ["project"]`, `cwd`, `model`, `maxTurns`, `maxBudgetUsd: agent.budgetUsd`, `tools` = agent.tools (+ "AskUserQuestion" only if interactive), `allowedTools` = agent.tools (excluding AskUserQuestion). `canUseTool`: AskUserQuestion → `io.ask(input.questions)` → `{behavior:"allow", updatedInput:{questions, answers}}`; tool in agent.tools → allow; anything else → deny + emit log. Emits `agent_start` (with sessionId), `agent_text` (assistant text, truncated to 300 chars), `tool_use` ({tool, summary}: file_path / command / pattern, truncated), `agent_end` ({ok, costUsd, tokens, error?, role?}). Never throws: exceptions become `{ok:false, error}`.

## src/engine.ts (engine)
```ts
export interface EngineDeps { runAgent: RunAgent; io: HumanIO; }
export async function startRun(
  opts: { cwd: string; requirement: string; workflow: string },
  deps: EngineDeps,
): Promise<RunState>;                     // creates run + worktree factory/<id>, then executes phases
export async function resumeRun(state: RunState, deps: EngineDeps): Promise<RunState>;
```
The engine loads agents with `loadAgents(state.repoRoot)` and the workflow with `loadWorkflow(state.repoRoot, state.workflow, agents)`.
Every emitted event goes to both `appendEvent(state, ev)` and `deps.io.notify(ev)`.

## src/ui/index.ts (ui)
```ts
export type IOMode = "ink" | "plain" | "answers";
export function createIO(opts: {
  mode: IOMode;
  answersFile?: string;                           // YAML: { answers: { "<question text or substring>": "<label or text>" }, autoApprove: true }
  title: string;                                  // e.g. "todo-cli" or the requirement (truncated)
  runId?: string;
  phases: { id: string; type: string }[];         // for the phase bar
}): HumanIO;
export function startGui(opts: { repoRoot: string; port: number }):
  Promise<{ url: string; close(): void }>;        // local http server: static page + SSE tail of the latest (or ?run=<id>) events.jsonl
```

## Token usage
```ts
export interface TokenUsage {
  inputTokens: number;
  outputTokens: number;
  cacheCreationTokens: number;
  cacheReadTokens: number;
}
```
- `agent_end.data` = `{ ok, costUsd, tokens: TokenUsage, error?, role? }`.
- `RunState.tokens?: TokenUsage`: absent in runs created before this change (shown as `—`). Running totals are summed by the engine and persisted (`saveState`) after every agent.
- `run_start` on resume carries `data.costUsd` and `data.tokens` (from state) so the dashboard starts from the saved totals.
- Definitions: tokens in = `inputTokens + cacheCreationTokens + cacheReadTokens`; tokens out = `outputTokens`; total = in + out.
- `factory status` has a `tokens` column (total). `factory status <id>` also prints a per-agent breakdown (agent, runs, tokens in, tokens out, cost) read from `events.jsonl`, with a total row. Lines that are not valid JSON events, and `agent_end` events with no agent, are skipped; if any were skipped it prints `warning: skipped N malformed line(s) in events.jsonl` to stderr.
- All token math and table formatting live in `src/usage.ts`.

## Run layout
```
<repoRoot>/.factory/workflows/<name>.yaml      committed
<repoRoot>/.factory/project.md                  committed (existing repos; codebase map)
<repoRoot>/.claude/agents/*.md                  committed
<repoRoot>/.factory/runs/<id>/state.json        gitignored
<repoRoot>/.factory/runs/<id>/events.jsonl
<repoRoot>/.factory/runs/<id>/artifacts/requirements.md, requirements.v1.md, overview.v1.md, plan.v2.md, tasks.json ...
<repoRoot>/.factory/worktrees/<id>/             gitignored; git worktree on branch factory/<id>; agents' cwd
```
