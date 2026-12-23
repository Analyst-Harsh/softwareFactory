# Software Factory: developer walkthrough

How the factory is built, how a run moves through the code, and how to extend it or point it at
other projects. Line references are to `src/` at commit `62c44ce`.

---

## 1. Mental model (2 min)

The factory is a **deterministic orchestrator written in TypeScript** that calls **LLM agents only for
narrow jobs** (Stripe's "blueprint" pattern):

```
            plain TS code decides WHAT runs next          LLM agents decide HOW to do one job
┌──────────────────────────────────────────────┐        ┌────────────────────────────────────┐
│ engine.ts: phase loop, gates, retries, git,  │──────► │ runAgent() → SDK query()           │
│ budgets, test locking, commits, resume       │◄────── │ (Claude Code harness: Read/Edit/   │
└──────────────────────────────────────────────┘ JSON   │  Bash/Grep... + structured output) │
          │ events                    ▲ decisions      └────────────────────────────────────┘
          ▼                           │
   HumanIO (Ink dashboard / plain / answers-file)  ·  events.jsonl → web GUI
```

- **Workflow** = YAML list of phases. **Agent** = markdown file (system prompt + allowed tools + model).
- Each agent call is **one top-level `query()`**. Agents never call each other: the engine routes
  everything, so every step is visible, budgeted and resumable.
- Agents talk back to the engine through **JSON matching a schema** (`outputFormat: json_schema`),
  not free text.

---

## 2. Tech stack and why

| Layer | Tech | Why this choice |
|---|---|---|
| Language/runtime | TypeScript (strict, ESM, NodeNext), Node ≥ 22 | The SDK's richest surface is in TS. One language for the CLI, the terminal UI and the GUI |
| Agent runtime | **`@anthropic-ai/claude-agent-sdk`** `query()` | The Claude Code harness as a library: file and shell tools, permissions, hooks, sessions, structured output, cost reporting |
| CLI | `commander` | Subcommands and flags, nothing more |
| Config | `yaml` + **`zod`** | Readable YAML. zod validates it, gives clear errors and infers the TS types |
| Terminal UI | **Ink 8** (React for the terminal) + `@inkjs/ui` | Live redraw of several agents at once. Ready-made Select, Spinner and ConfirmInput components |
| UI polish | `ink-gradient`, `ink-big-text`, `ink-link`, `chalk` | Banner, clickable paths, one palette in `ui/theme.ts` |
| Docs in terminal | `marked` + `marked-terminal` | Renders the requirements, overview and plan markdown at gates |
| Plain/CI output | `chalk` + `ora` + `node:readline` | Works when there's no TTY |
| Web GUI | `node:http` + one HTML string + SSE | No framework and no build step: it tails `events.jsonl` |
| Git | `git` CLI via `spawnSync` (argument arrays, no shell) | Worktrees, branches, commits. Commit messages can't inject shell commands |
| Tooling | `tsx` (dev), `tsup` (bundle → `dist/cli.js`), `vitest`, `biome`, `tsc` 7 | Fast and has few dependencies |

---

## 3. Repo map (where to look)

```
src/
  cli.ts        commander entry: run | resume | status | config | gui; preflight check
  engine.ts     ★ the orchestrator: phases, EGM loop, build loop, resume
  agent.ts      ★ runAgent(): the only place that calls the SDK             (runAgent)
  revision.ts   puts the planner's changes on a plan
  problem.ts    a failure as readable text: useful lines, wording, layout
  prompts.ts    JSON schemas + prompt builders for every agent role
  config.ts     zod schemas: workflow YAML, .factory/config.yaml settings, agent frontmatter; built-in lookup (PKG)
  state.ts      run folder, atomic state.json, artifact revisions, events.jsonl
  git.ts        sh(), git(), worktrees, .worktreeinclude, excludeLocally, commitAll, resetHard
  cleanup.ts    releaseWorktree() on success, cleanRuns() for `factory clean`
  usage.ts      token/cost math + per-agent breakdown (built by the factory itself)
  types.ts      shared contracts: RunState, FactoryEvent, HumanIO, Task, Verdict…
  ui/           InkIO (dashboard) · PlainIO · AnswersIO · ProblemPanel · model.ts reducer · gui.ts
.claude/        agents/*.md (11 built-in agents) · guardrails.json (published) · settings.json (this repo only)
.factory/       workflows/*.yaml (built-in workflows). A project file at the same path replaces one by name
test/           vitest: fake SDK stream + fake HumanIO + real git in temp repos
docs/           this file
```

---

## 4. Life of a run: a code trace (10 min)

`pnpm dev run "add X"` ends up in:

**① CLI → engine** (`cli.ts`): loads the workflow, picks an IO mode (`ink` / `plain` / `answers`),
builds `deps = { runAgent, io }` and calls `startRun()`. Because dependencies are injected, the tests can fake both.

**② Create the run** (`engine.ts` `startRun`):
- `repoRootOf(cwd)`, require ≥ 1 commit, warn if the tree is dirty.
- `git worktree add -b factory/<id> .factory/worktrees/<id> HEAD`. `nameBranch` renames the branch to the planner's
  name when the build starts. From here on **every agent's
  `cwd` is the worktree**, so the user's checkout is never touched.
- `RunState` is written to `.factory/runs/<id>/state.json`, then `execute()`.

**③ Phase loop** (`execute`):
```ts
while (state.phaseIndex < wf.phases.length) {
  safePoint(ctx);                 // throws Paused if the user pressed [p]
  emit phase_start → runPhase(ctx, phase) → emit phase_end
  state.phaseIndex++; saveState();  // atomic: write tmp + rename
}
```
`Paused` is an exception. It's caught at the top, the run is saved as `status: "paused"`, and
`factory resume` re-enters at the same `phaseIndex`. A `process.once("exit")` hook marks
hard-killed runs as paused too.

**④ Every agent call goes through one function** (`call` → `agent.ts runAgent`). `call()` passes in
the worktree cwd, the sandbox settings and an `emit` callback, then adds the cost to `state.costUsd`,
stores the SDK `sessionId`, and asks once if the run's `budgetUsd` is crossed. If the agent stopped on a usage limit or empty credits
(`limit` in its result), it throws `Paused`.

**⑤ Phase types** (`runPhase`):

| Type | Function | What it does |
|---|---|---|
| `agent` | `agentPhase` | One agent, schema `{summary, body}` → `writeArtifact()` → `requirements.v1.md` |
| `gate` | `gatePhase` | `io.gate()` returns approve / changes / quit. **changes**: find the phase that produced the doc and **resume its SDK session** with the notes → `vN+1`, then show the gate again. **approve after edit**: if the doc came from an `egm` phase and the revision file differs from the planner's copy (`artifacts/<name>` vs `<name>.vN`), the edited text goes back to the elephant (session resumed) as the new source of truth. It regenerates plan + tasks.json (checks still filtered by the guardrails), the goldfish loop reruns, and the gate reopens with `[d]` against the edit. Edits to agent-phase docs are approved as-is |
| `egm` | `egmPhase` | The Elephant-Goldfish loop (§5.3) |
| `implement` | `implementPhase` | The build loop (§5.4) |

**⑥ End**: `status: "done"`, a `run_end` event, and the CLI prints the branch and cost. The engine
**never merges**: you review `git diff <base>...<branch>`. On `done`, `execute()` calls
`releaseWorktree()` (`cleanup.ts`): the worktree is removed and the branch kept (`state.worktreeRemoved`,
shown as `(removed)` in `factory status`). A worktree with uncommitted changes is kept and `state.note`
says why. Paused and failed runs keep their worktree.

**⑦ Clean up** (`factory clean [id] [--all] [--yes]`, `cleanRuns()` in `cleanup.ts`): picks failed runs and
runs whose branch is an ancestor of HEAD (paused/running only with `--all`). It removes the worktree, the
branch, leftover `factory/<id>-*` task worktrees and branches, and the run record. Unmerged work (commits
not on HEAD, or a dirty worktree) is asked about in a terminal, skipped without one, and deleted with
`--yes`. Squash- or rebase-merged branches count as unmerged. Run it from the main checkout, not from
inside a worktree.

---

## 5. Key mechanisms (15 min)

### 5.1 The agent runner: `agent.ts`
Agent file → SDK options:
```ts
query({ prompt, options: {
  cwd: worktree,
  systemPrompt: { type: "preset", preset: "claude_code", append: agent.prompt }, // Claude Code + role
  settingSources: ["project"],     // loads the repo's CLAUDE.md
  model, maxTurns, maxBudgetUsd,   // from agent frontmatter
  tools,                           // which built-in tools exist at all
  canUseTool,                      // our permission gate (see below)
  outputFormat: { type: "json_schema", schema },   // when the engine wants JSON back
  hooks: { PreToolUse: [lockHook] },               // test locking
  sandbox: { enabled, network: { allowedDomains } },
  resume: sessionId,               // continue a session (gates, retries, Elephant)
}})
```
- **`canUseTool`**: `AskUserQuestion` → `io.ask()` → `{behavior:"allow", updatedInput:{answers}}`,
  limited by `maxQuestionRounds`. A tool listed in the agent file is allowed. **Anything else is denied and logged.**
  `allowedTools` is deliberately not set, because it would bypass this callback.
- **Message stream**: `system/init` gives the session id. `assistant` blocks become `agent_text` / `tool_use`
  events. `result` gives `structured_output`, `total_cost_usd` and `usage` (tokens).
- **Resume cost fix**: a resumed session's `total_cost_usd` is cumulative, so it's tracked per session and
  only the difference is counted.
- Never throws: every failure becomes `{ ok: false, error }`, and the engine decides what to do.

### 5.2 Structured output = the agent ↔ engine contract (`prompts.ts`)
| Schema | Returned by | Engine uses it for |
|---|---|---|
| `DOC_SCHEMA` `{summary, body}` | requirements, architect | `body` becomes the artifact file, `summary` is shown at the gate |
| `PLAN_SCHEMA` `{summary, body, tasks[], declined[], commands?}` | planner | `plan.md` + `tasks.json`. `commands` fills in a greenfield project's build/test commands |
| `VERDICT_SCHEMA` `{verdict, findings[{severity P0–P3, file, issue, fix}]}` | all reviewers | Only **P0/P1 block**. P2/P3 are shown, not enforced |

`context()` adds the requirement and the input artifacts to every prompt. Project knowledge comes from `CLAUDE.md` (loaded by the SDK) and the code itself.
Builders get a **goldfish task card** (`taskCard`): only their task, the plan summary and the commands.

### 5.3 Elephant-Goldfish planning (`egmPhase`)
```
round 1: planner (Elephant, session kept) → may ask the user once (AskUserQuestion) → plan.vN.md + tasks.json
loop:    goldfish reviewers in parallel, FRESH query() each, see only docs + plan
         blocking = P0/P1 findings (P2/P3 go along in the same fix prompt); a reviewer that passed sits out later rounds
         none, or round == maxRounds, or the same finding repeats → stop; if any finding (P2/P3 too) is left, the Elephant
         settles them in one last revision: fix, ask the user, or decline with a reason shown at the gate
         else → resume the Elephant session with the findings (it fixes them or declines with a reason) → vN+1
```
A revision holds only what changed (`PlanRevision`): `revisePlan` puts it on the plan, all or nothing. If it doesn't fit, `applyRevision` asks the planner again, then the user. Drafts, your notes and your own edits still give a full plan.
Declined findings are passed to the next reviewers so they don't keep raising the same point. After an edit-and-approve at the plan gate, the Elephant is resumed with the edited plan and regenerates plan + tasks, then the loop reruns.

### 5.4 The build loop (`implementPhase`, `runTask`)
```
tasks.json → topoSort (stable, follows deps) → install (new project: deferred until the scaffold lands) → baseline `test` once
for each task (safePoint before each):
   before = HEAD
   runAgent(builder, task card, lockedPaths)        // test-builder: no lock
   checks: agent ok? · revertLocked · taskCheck = only the task's own `check` (if any)
   fail → resume the same session with the command and output tail, up to maxRetries (stops early if a retry changed nothing;
          an agent's repaired check asks at once) → askProblem: message (retries reset) · retry · tests · check · accept · pause
   git commitAll "factory(T7): …"; refused by a git hook → same retries with its output, then askProblem without accept
   state.build.lastTaskCommit = HEAD
checkTestTypes: each test task's `typeCheck` → test builder → fixer → askProblem
final: finalCommands = build → lint → test once each, askProblem before the first fix if a locked test is named, else the builder that owns the named file (builderFor), else the fixer (up to maxRetries), then askProblem
       reviewers, each on its own `reviewView` of the diff → P0/P1 to the owning builder → finalCommands again → next review
```
- Each task's `check` is chosen by the planner (scoped, cheap), shown at the plan gate as `Checks:` (`(no check)` if
  none). `planChecks` drops checks the guardrails block: the task stays and a log line is written.
  `planPrompt` lists the commands pinned in `.factory/config.yaml`, so checks use the same runner. In `taskCheck`,
  exit 127 (command not found) skips the builder retries and goes straight to `askProblem`.
- `askProblem` is the only way a failure reaches the user. It takes turns (one open question at a time), writes the
  complete output to `problems/<n>.txt`, treats an answer that was not offered as pause, and throws `Paused`.
  Once the run is stopping it asks nothing more. `problem.ts` picks the useful lines and lays them out for every UI.
- Project commands run async (`sh` spawns with the scrubbed env and keeps a rolling output tail), so the dashboard
  and pause keep working; pause takes effect after the running command finishes.
- Full tests are **not** run per task on purpose: acceptance tests for later tasks fail until those tasks are built.
- `parallel` (default on) → `runWave`: up to `maxParallel` (config.yaml, default 2) tasks with non-overlapping
  `files` run in extra worktrees, then are merged back in order. `parallel: false` forces one task at a time. A merge conflict means the task is re-run in sequence.

### 5.5 Test locking: two layers
1. **Prevent**: the `PreToolUse` hook denies Write/Edit on `lockedPaths` (`config.isLockedPath`).
2. **Detect**: after each task, `revertLocked` looks at `git diff before..` and reverts any locked file that changed.
   This also catches edits made through Bash (`sed`, `rm`). The builder is then retried with a note to leave tests alone.

### 5.6 State and resume: `state.ts`
```
.factory/runs/<id>/state.json      phaseIndex · sessions{} · artifacts{} · costUsd · build{taskIndex,lastTaskCommit}
.factory/runs/<id>/events.jsonl    append-only event log (the GUI's contract)
.factory/runs/<id>/errors.log      only the problems, readable: `errorEntry` picks them out of the events
.factory/runs/<id>/problems/       the complete output behind each problem you were shown
.factory/runs/<id>/artifacts/      requirements.v1.md, plan.v2.md, tasks.json …
```
Resume only happens at **safe points**: between phases, at gates, after each task commit. On resume in the build
phase the worktree is `resetHard` to `lastTaskCommit` and the task is re-run, so half-written files are thrown away.

### 5.7 Events → UI
- Every event goes through `emit()` → `appendEvent()` (file) **and** `io.notify()` (live).
- **Ink dashboard** (`ui/InkIO.tsx`): a small external store + `useSyncExternalStore`. `ask/gate/confirm/problem` push
  a pending panel onto a queue and return a Promise that resolves when you finish the panel. The engine just
  `await`s the human. `pauseRequested()` reads a flag set by `[p]` or the first Ctrl-C.
- **Reducer** `ui/model.ts reduce` is pure: events become phases, agents, log, cost and tokens. The web GUI
  (`ui/gui.ts`) replays and tails the same `events.jsonl` over SSE.

---

## 6. Extending it

| You want | Do this | Code change? |
|---|---|---|
| A new specialist (for example `mobile-builder`) | Add `.claude/agents/mobile-builder.md` and list it under `builders:` | No |
| Change process (skip overview, add a gate) | Edit `.factory/workflows/*.yaml` | No |
| Different models or cost | `model:` / `budgetUsd:` in agent frontmatter | No |
| A new phase type | Add it to `PhaseSchema` (`config.ts`), handle it in `runPhase` (`engine.ts`) | Yes, about 1 function |
| A new UI (for example Slack approvals) | Implement the `HumanIO` interface (`types.ts`: ask/gate/confirm/problem/notify) and register it in `ui/index.ts` | Yes, about 1 class |
| Test an engine change | Copy `test/engine.test.ts`: a fake `RunAgent` writes files, a fake IO scripts decisions, real git runs in a temp repo | No SDK calls, no cost |

---

## 7. Using it on external projects

```bash
cd ~/Dev/AI\ Projects/softwareFactory && pnpm build
alias factory='node "$HOME/Dev/AI Projects/softwareFactory/dist/cli.js"'

cd ~/code/other-repo           # any project (or an empty folder), any language; no setup step
factory run "add password reset"        # or: -w small / -w bugfix / -w refactor
git diff main...<branch>                 # review, then merge yourself
```
What adapts per repo: the planner picks `install/build/lint/test` and you approve them at the plan gate (pin any in
`.factory/config.yaml`, e.g. `test: pytest`), `lockedPaths` in the same file (only if your tests sit outside the
default layout), `CLAUDE.md` (conventions every agent reads), and your own agent files. Existing tests act as the safety net:
they're run first to record a baseline, locked during the build, and must pass at the end.

---

## 8. Real run as a reference: `aad12c` (the factory adding token tracking to itself)

| Phase | Agents | Time |
|---|---|---|
| clarify + requirements gate (you sent v1 back, v2 approved) | requirements ×2 | ~15 min (mostly human) |
| overview + gate | architect | 2.5 min |
| plan (EGM, passed round 1) + gate | planner, ai-architect-reviewer, security-reviewer | 5 min |
| build: T1–T5 tests, T6–T12 implementation, final tests, 3 reviewers | test-builder ×5, backend ×5, uiux ×2, code/quality/security | 7 min |
| **total** | 21 agent calls, 42 Bash · 42 Read · 37 Grep · 14 Edit tool uses | **22 min · $5.28 · +1054 lines · tests 25 → 83** |

```bash
pnpm dev status aad12c                       # per-agent cost table
ls .factory/runs/aad12c/artifacts/           # every revision the agents wrote
pnpm dev gui                                 # replay the event log in the browser
```

## 9. Hands-on in 15 minutes
1. `npx vitest run test/engine.test.ts`: read the "happy path" test. It's the whole flow with fakes.
2. Open `.factory/runs/aad12c/events.jsonl` and follow one task: `task start → tool_use… → agent_end → task done`.
3. Change `model:` in `.claude/agents/quality-reviewer.md`, then run `-w bugfix` on something small and watch the dashboard.
4. Add a tiny agent (for example `docs-writer.md`), wire it into a copy of `feature.yaml`, and run it.
