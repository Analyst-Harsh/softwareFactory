# Software Factory: overview and architecture (reviewed)

## Context
The project folder is empty, so this is a new build. The goal is a **TypeScript CLI** built on the Claude Agent SDK. It turns a stated requirement into a working implementation:

clarify → draft overview → user approves → final plan using the **Elephant-Goldfish** model → user approves → build, with reviewer agents checking each stage.

Requirements:
- The run can pause and wait for the user.
- The workflow and every agent are configured per project.
- The CLI should look good: a live dashboard.
- A web GUI can be added later.
- It works for new projects first, and for existing repos after that.

This document is an overview, not a full implementation. Two reviews were folded in: a critique of the design, and a check of the SDK claims against the official docs (6 verified, 2 partly true, none refuted).

## Lessons from how large companies run software factories
| Source | Pattern we adopt |
|---|---|
| Amazon Kiro, GitHub Spec Kit, BMAD | Work in phases: write a spec, then a plan, then tasks. A human approves each document before the next phase starts. |
| Stripe Minions, Shopify Roast | A "blueprint": deterministic steps (lint, test, git) run as plain code, and the LLM handles only narrow tasks. Each agent sees a small set of tools. Agents never merge. Retries are capped, then a human takes over. |
| Airbnb (3.5k files in 6 weeks) | Every step has a validation gate. A failed step retries with the error fed back to the agent. |
| StrongDM "dark factory" | Builders can't change acceptance tests. |
| Uber uReview, OpenAI Codex | Reviewers are tuned for precision. Only P0/P1 findings block. |
| Google Elephant-Goldfish (open-sourced Oct 2026) | One long-context agent (the Elephant) writes the spec. A fresh agent with no shared history (the Goldfish) reviews it. They loop until the Goldfish passes it. |
| GitHub Copilot agent | Agents work on a dedicated branch and never approve or merge their own work. |

We use Elephant-Goldfish in two ways:
1. **Goldfish reviewers** check the plan, as in Google's model.
2. **Goldfish builders** carry it out. Each builder starts fresh and sees only its own task card.

## Architecture

```
                         ┌──────────────────────────────┐
  user ── factory CLI ──►│         Orchestrator         │◄── .factory/workflow.yaml
   ▲  (Ink dashboard)    │  (phase loop, plain TS code) │◄── .claude/agents/*.md
   │                     └──┬──────────┬──────────┬─────┘◄── CLAUDE.md (project rules)
   │  question / gate       ▼          ▼          ▼
   └──── panels ◄────── Agent Runner: one top-level query() per agent
                             │  canUseTool → AskUserQuestion + permission policy
                             │  stream messages → events │ outputFormat → JSON
   PHASES ─────────────────────────────────────────────────────────────────
   1 Clarify     [requirements] ⇄ Q&A panel (≤3 rounds) ─► requirements.md
   2 Overview    [architect] ─► overview.vN.md ─► GATE
   3 Plan (EGM)  [planner = Elephant, resumed session] ─► plan.vN.md + tasks.json
                     ▲                 │
                     └── P0/P1 fixes ──┤ [Goldfish: ai-architect-reviewer,
                       (may decline    │  security-reviewer] fresh, see only docs
                        with reason)   ▼  pass, or maxRounds ─► GATE (open findings shown)
   4 Build       scaffold task alone → tasks in order on factory/<run> branch
                 [test-builder] writes acceptance tests → tests are locked
                 [uiux | backend | infra builder] task card only → commit
                     └─► lint+test (code) → wave review [code, quality, security]
                         P0/P1 → retry (max 2) → escalate to user
   5 Deliver     summary + branch name → user merges
   ────────────────────────────────────────────────────────────────────────
                             ▼ every event
        .factory/runs/<id>/  state.json · events.jsonl · artifacts/
                             ▲
        GUI later: `factory gui` = Vite+React page tailing events.jsonl over SSE
```

## How the user steps in

### Clarifying questions, one at a time
- Questions arrive through the SDK's `AskUserQuestion` tool: 1–4 questions per call, 2–4 options each, optional multi-select. `canUseTool` catches the call and the dashboard opens a **question panel**.
- The panel shows **one question at a time** ("Q2/4", a short label, the full question, then the options).
  - Arrow keys or number keys select; space toggles in multi-select.
  - We always add **"Other (type answer)"**, which the SDK requires the app to supply, and **"Let the agent decide"**.
- After the last question comes a **review screen** listing all answers, where any one can be changed. Answers are then sent back as `updatedInput.answers` (the question text maps to the chosen label).
- Clarify allows at most about 3 rounds. The agent then writes `requirements.md`, which is shown at a short gate.
- `--answers answers.yaml` supports runs without a terminal.
- **Constraint (SDK):** `AskUserQuestion` doesn't work inside subagents. So every agent that asks questions runs as its **own top-level `query()`**. Our orchestrator does this anyway.

### Approval gate for the overview, the plan, and requirements
```
╭─ Approve plan · revision 2 · $1.92 so far ───────────────────────╮
│ Summary: CLI todo app, Node+SQLite, 9 tasks, 2 risks             │
│ Goldfish: architect ✔ pass · security ✔ pass (1 P2 noted)        │
│ File: /…/.factory/runs/7f3a/artifacts/plan.v2.md  (⌘-click)      │
├──────────────────────────────────────────────────────────────────┤
│ [v] view   [d] diff vs v1   [e] edit in $EDITOR                  │
│ [c] request changes   [a] approve   [q] save & quit (resumable)  │
╰──────────────────────────────────────────────────────────────────╯
```
- **Yes: the user always gets the full path, and it is clickable** (`ink-link`).
- `[v]` shows the file as formatted Markdown in a scrollable view (`marked-terminal`), or in `$PAGER`.
- `[d]` diffs against the previous revision using `git diff --no-index --color`.
- `[e]` opens the file in `$EDITOR`. On save, the diff is shown, then the user chooses approve as edited, or ask the agent to reconcile its work with the edits.
- `[c]` takes multi-line notes, or opens `$EDITOR`. The **same** agent session resumes with those notes and writes `plan.v3.md`, and the gate comes back.
- `[q]` saves the pending gate in `state.json`. `factory resume` returns to the same screen.

## Using it on an existing project (user journey)
```
$ npm i -g softwarefactory          # once; uses ANTHROPIC_API_KEY or your Claude login
$ cd ~/code/my-app                  # any existing git repo
$ factory init                      # one-time onboarding (≈2–5 min)
$ factory run "add password reset via email"
$ factory resume                    # if you paused
$ git merge factory/7f3a            # you review and merge when ready
```

**1. `factory init`: one-time onboarding (detects an existing repo)**
- **Preflight.** The folder must be a git repo. If the working tree isn't clean, the user chooses to stash or abort.
- **Mapping.** A read-only **`codebase-mapper`** agent scans the repo and writes `.factory/project.md`, a project map covering:
  - stack and frameworks
  - folder layout and key modules
  - conventions
  - entry points
  - how to build, lint and test (detected from package.json, Makefile, CI config and so on)
- **Commands.** The detected commands go into `workflow.yaml` under `commands: { install, build, lint, test }`.
- **Confirmation gate.** The user sees the detected stack and commands and can fix anything wrong. Example: "Test command: `pnpm test` ✔ / edit".
- **Nothing is overwritten.**
  - Existing `CLAUDE.md` and `.claude/agents/*` are left alone.
  - Only the factory agents that are missing get added.
  - If there is no `CLAUDE.md`, one is suggested from the project map.
- **Files to commit.** `.factory/runs/` is added to `.gitignore`. `workflow.yaml`, `project.md` and the agent files are meant to be committed, so the whole team shares one factory setup.

**2. `factory run "<change>"`: same flow, aware of the codebase**
- **Clarify** reads `project.md` first. Questions are about the change, not the stack. For example: "Reuse the existing `Mailer` service or add a new provider?"
- **Overview** becomes a **change proposal**: the modules and files affected, data or migration changes, the risks, and what stays out of scope.
- **Plan tasks** name real files and interfaces. Goldfish reviewers also check consistency with the existing architecture.
- **Baseline check before the build.** The existing test suite runs once, and failures that were already there are recorded. Builders aren't asked to fix them, and aren't blamed for them.
- **The build** runs on `factory/<run>`, branched from the current HEAD. **The user's own branch and working tree are never touched.**
- **Existing tests are locked**, like the new acceptance tests. A builder may change one only if its task card lists that test.
- **Regression gate at the end.** The full existing suite plus the new tests must pass, compared against the baseline.
- **Deliver.** A summary of the changed files, test results, cost and the branch name. The user reviews it with `git diff main...factory/<run>` and merges. An optional `--pr` flag to open a draft PR with `gh` comes later.

**3. Lighter workflows for everyday changes**
- A run picks a workflow file: `factory run -w bugfix "login 500 on empty email"`.
- `factory init` adds `.factory/workflows/{feature,bugfix,refactor}.yaml`:
  - **feature:** the full flow.
  - **bugfix:** clarify → reproduce with a failing test → fix → review. No overview gate.
  - **refactor:** plan gate → build. The behavior must not change: the existing suite must stay green.
- Teams can add their own workflows.

## Key design decisions (with review fixes)
1. **Agents are Claude Code agent files** (`.claude/agents/*.md`).
   - `agent.ts` parses the frontmatter itself (model, tools, maxTurns, budget) and passes the prompt as `systemPrompt` to `query()`.
   - This avoids an undocumented interaction between `options.agent` and `systemPrompt`.
   - `factory init` copies in **12 default agents**: codebase-mapper, requirements, architect, planner, ai-architect-reviewer, security-reviewer, code-reviewer, quality-reviewer, uiux-builder, backend-builder, infra-builder, test-builder.
   - The architect writes the overview and the ai-architect-reviewer reviews it, so no agent reviews its own work.
2. **Project rules go in `CLAUDE.md`**, loaded with `settingSources: ["project"]`. There's no separate constitution file.
3. **The workflow lives in `.factory/workflow.yaml`.** Phases are listed in order, and each has a `type`:
   - `agent`: run one agent.
   - `gate`: stop for user approval.
   - `egm`: Elephant-Goldfish planning.
   - `implement`: run the build.

   Each phase names its agents, budget and retry limits. Users can reorder phases, swap agents, change budgets and change models.
   ```yaml
   budgetUsd: 50
   phases:
     - { id: clarify,  type: agent, agent: requirements, output: requirements.md, interactive: true }
     - { id: overview, type: agent, agent: architect,    output: overview.md }
     - { id: approve-overview, type: gate, show: overview.md }
     - { id: plan, type: egm, elephant: planner, goldfish: [ai-architect-reviewer, security-reviewer], maxRounds: 3 }
     - { id: approve-plan, type: gate, show: plan.md }
     - { id: build, type: implement, builders: [test-builder, uiux-builder, backend-builder, infra-builder],
         reviewers: [code-reviewer, quality-reviewer, security-reviewer], maxRetries: 2 }
   ```
4. **How agent output becomes files on disk.**
   - Agents return `{summary, body}` as JSON matching a schema (`outputFormat: json_schema`).
   - The orchestrator writes `<name>.vN.md`, keeping every revision for diffs.
   - Reviewers return `{verdict, findings[{severity: P0..P3, file, issue, fix}]}`.
5. **Elephant-Goldfish loop rules:**
   - The plan passes when there are no P0/P1 findings.
   - The Elephant may **decline a finding with a reason**. Goldfish reviewers get the list of declined findings.
   - If a finding repeats, or `maxRounds` is reached, the plan goes to the user gate with the open findings shown.
   - The Elephant uses a 1M-context model (`[1m]` in its frontmatter).
6. **`tasks.json` schema** (zod): `{id, deps[], agent, files[], interfaces, acceptance[]}`.
7. **Build runs tasks in order first.**
   - The scaffold task runs first and alone, then tasks follow in order on `factory/<run>`, with a commit after each.
   - Parallel worktree waves come later, and only for tasks whose `files` don't overlap. New projects would otherwise conflict on `package.json` and the lockfile.
8. **Test locking:**
   - A `PreToolUse` hook denies Write/Edit on the tests folder.
   - After each task, the orchestrator checks the git diff of the tests folder and fails the task if it changed. This also catches changes made through Bash.
   - When a builder argues a test is wrong, the dispute goes to the test builder or the user.
9. **Default permissions:**
   - Allow the tools in the agent's frontmatter, deny everything else, and log each decision.
   - The Bash sandbox is on, with network access limited to package registries.
   - Agents never merge or push.
10. **Pause and resume** happen only at **safe points**:
    - Safe points are between phases, at gates, and after each task commit.
    - `state.json` is written atomically: write a temp file, then rename it.
    - On resume, the run resets to the last task commit and re-runs the task.
    - SDK `resume: sessionId` is used only for the Elephant and for clarify. SDK sessions are stored per working directory, so the `cwd` must stay the same.
    - `[p]` in the dashboard pauses at the next safe point. Ctrl-C does the same, after a confirmation.
11. **Cost control:**
    - Two budget limits: one for the whole run in `workflow.yaml`, and `maxBudgetUsd` per agent call.
    - Reviewers run once per wave on the combined diff.
    - Each agent sets its own model, for example Haiku or Sonnet for quality review and Opus for planning and security.
    - Cost so far appears in the dashboard header and on every gate.
12. **Events:**
    - Written from the SDK **message stream**: assistant and tool_use messages, the system `task_*` messages, and `result` messages with cost.
    - Each event is tagged `{runId, phase, agent, ts}` and appended to `events.jsonl`.
    - Hooks are used only for test locking.
    - The Ink dashboard and the later GUI read the same events.

## Tools
| Concern | Choice |
|---|---|
| Runtime | Node 22 LTS, ESM, TypeScript |
| Agents | `@anthropic-ai/claude-agent-sdk` |
| Commands | `commander`: `init`, `run "<req>"`, `resume [id]`, `status`, (later) `gui` |
| Config | `yaml` + `zod` (frontmatter is split with a regex, then parsed with `yaml`) |
| **Terminal UI** | **Ink** (live redraw) plus ready-made pieces: **`@inkjs/ui`** (Spinner, ProgressBar, Badge, Alert, Select, MultiSelect, TextInput), **`ink-gradient` + `ink-big-text`** (banner), **`ink-link`** (clickable paths), Ink `borderStyle: "round"` (boxes), **`chalk`** + one `theme.ts` palette |
| Markdown in terminal | `marked` + `marked-terminal` |
| Plain output (CI, pipes, `--plain`) | `chalk` + `ora`, timeline style |
| Diffs, git, editor | `git` and `$EDITOR`/`$PAGER` via `node:child_process` (no extra libraries) |
| Dev, build, test, lint | `tsx`, `tsup`, `vitest`, `biome` |
| GUI later | Vite + React, `factory gui` serves it and streams events.jsonl over SSE |

## Proposed layout
```
src/cli.ts        commands (commander)
src/config.ts     workflow.yaml + agent frontmatter loading (zod)
src/engine.ts     phase loop: agent | gate | egm | implement, safe-point resume
src/agent.ts      query() wrapper: canUseTool, permission policy, structured output, events
src/state.ts      run folder, atomic state.json, artifact revisions, events.jsonl
src/ui/           Dashboard.tsx, QuestionPanel.tsx, GatePanel.tsx, theme.ts
templates/        workflow.yaml, CLAUDE.md, .claude/agents/*.md (12 agents), workflows/{feature,bugfix,refactor}.yaml
```
`factory init` runs `git init` if needed, then copies in the templates.

## Milestones
1. **Skeleton:** `init`, the dashboard shell, clarify with the question panel, overview, the gate panel, state.json and events.jsonl.
2. **Planning:** the EGM loop with JSON verdicts, rules for declined findings, and the plan gate with diffs between revisions.
3. **Build:** tasks.json, tasks run in order with commits, test locking, the lint/test step, wave reviews and the retry → escalate path.
4. **Resume and existing repos:**
   - Resume tested at every safe point.
   - `init` onboarding for existing repos: the codebase-mapper, `project.md`, detected commands and the confirmation gate.
   - The baseline and regression gates, and locking of existing tests.
   - Workflow presets (`-w bugfix|refactor`).
   - The `--plain` and `--answers` modes.
5. **More:** parallel worktree waves, and the `factory gui` web view.

## Verification (when built)
- `factory run "todo CLI in node"` in an empty temp folder: answer the questions one by one, edit an answer on the review screen, reach both gates, use `[d]`/`[e]`/`[c]`, and finish with a working app on `factory/<run>`.
- `[q]` at the plan gate, then `factory resume`, returns to the same gate. Killing the process mid-task, then resuming, resets to the last commit and re-runs the task.
- Changing an agent's model in its frontmatter, or reordering phases in workflow.yaml, changes behavior with no code change.
- A builder that edits a test, even through Bash, fails the task.
- Running with a $1 budget stops cleanly with `error_max_budget_usd` reported.
- Every agent call in `events.jsonl` has a start event and a result event with cost.
- Existing repo check (a small open-source Express app):
  - `factory init` detects the stack and test command correctly and doesn't overwrite an existing `CLAUDE.md`.
  - `factory run -w bugfix "..."` leaves the user's branch untouched, records failing tests that were already there, and ends with the regression gate green on `factory/<run>`.
