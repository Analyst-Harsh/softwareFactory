# softwareFactory

A TypeScript CLI that takes a one-line requirement to a reviewed, tested implementation on its own git
branch. It runs a team of [Claude Agent SDK](https://docs.claude.com/en/api/agent-sdk/overview) agents:

**clarify → overview → you approve → Elephant-Goldfish plan → you approve → build with reviewers → you merge**

- Phased, spec-first flow with a human gate before every expensive step.
- **Elephant-Goldfish** planning: one long-context planner writes the plan, and fresh-context reviewers
  check it until no blocking findings remain.
- **Goldfish builders**: each task runs in a fresh agent that sees only its own task card.
- Acceptance tests are written first and **locked**, so builders can't edit them.
- Everything is configurable per project: workflow YAML plus Claude Code agent files.
- Live terminal dashboard, plus a plain mode for CI.

## Install

```bash
npm i -g softwarefactory          # provides the `factory` command
# or from source
git clone <this repo> && cd softwareFactory && npm install && npm run build && npm link
```

Requires Node ≥ 22 and git.

**Auth:** set `ANTHROPIC_API_KEY`, or be logged in with Claude Code (`claude login`). The SDK picks
up whichever is available.

## Quickstart

### New project (greenfield)

```bash
mkdir todo-cli && cd todo-cli
factory init                      # git init if needed, copies agents + workflows + CLAUDE.md
factory run "todo CLI in node with sqlite storage"
```

1. **Clarify:** answer a few multiple-choice questions, one at a time, then approve `requirements.md`.
2. **Overview:** the architect proposes a stack and architecture. Approve it or request changes.
3. **Plan:** the planner writes `plan.md` and `tasks.json`. Goldfish reviewers (architecture, security)
   loop with it until it passes. Approve the plan.
4. **Build:** the scaffold task runs first and sets up the lint and test scripts. Next, the acceptance
   tests are written and locked, then the feature tasks run. There is a commit per task, and lint and
   tests run after each one. Reviewers check every wave.
5. **Deliver:** you get a summary and a branch name: `git diff main...factory/<id>`, then merge it yourself.

### Existing repo

```bash
cd ~/code/my-app                  # any git repo with a clean working tree
factory init                      # one-time onboarding, about 2-5 min
factory run "add password reset via email"
factory resume                    # if you paused
git merge factory/7f3a            # you review and merge when ready
```

- `init` runs a read-only **codebase-mapper**, which writes `.factory/project.md` (stack, layout,
  conventions, commands). It detects `install/build/lint/test` and asks you to confirm them. It never
  overwrites an existing `CLAUDE.md` or `.claude/agents/*`: it adds only the missing agents.
- The overview becomes a **change proposal** (affected files, migrations, risks). Plan tasks name real files.
- Before the build, the existing suite runs once as a **baseline**. Failures that were already there are
  recorded and not blamed on builders. At the end, a **regression gate** requires the full suite plus the
  new tests to pass.
- Commit `.factory/workflows/`, `.factory/project.md`, `.claude/agents/` and `CLAUDE.md` so the team shares
  one setup. `.factory/runs/` and `.factory/worktrees/` are gitignored.

## Commands

| Command | What it does |
|---|---|
| `factory init` | Set up the current repo: copies templates, maps existing code, detects commands. |
| `factory run "<requirement>"` | Start a run using the `feature` workflow. |
| `factory run -w <workflow> "<req>"` | Use `.factory/workflows/<workflow>.yaml`, e.g. `-w bugfix`, `-w refactor`. |
| `factory resume [id]` | Continue a paused run (latest if no id). |
| `factory status` | List runs with status, phase, cost and the reason for any pause. |
| `factory gui` | Local web view of a run's live event stream. |

Useful flags: `--plain` (no dashboard; for CI and pipes), and `--answers answers.yaml` (non-interactive:
pre-recorded answers plus `autoApprove: true`).

## Where you step in

**Questions.** Interactive agents ask 1-4 multiple-choice questions per batch. The dashboard shows them
**one at a time** (`Q2/4`). Pick with the arrow or number keys, and use space to toggle in multi-select.
Every question also offers *Other (type answer)* and *Let the agent decide*. A review screen at the end
lets you change any answer before it is sent. Each phase sets its own cap on question rounds.

**Gates.** Before moving on, the run stops at each gate with a summary, the cost so far, reviewer status
and a clickable path to the artifact:

| Key | Action |
|---|---|
| `v` | View the document (rendered markdown, or `$PAGER`) |
| `d` | Diff against the previous revision |
| `e` | Edit in `$EDITOR`, then approve as edited or ask the agent to reconcile |
| `c` | Request changes: your notes go back to the **same** agent session, and a new revision comes back to the gate |
| `a` | Approve |
| `q` | Save and quit. `factory resume` returns to this exact gate |

Every revision is kept (`plan.v1.md`, `plan.v2.md`, …) in `.factory/runs/<id>/artifacts/`.

## Pause and resume

Press `p` (or Ctrl-C, then confirm) to pause. The run stops at the next **safe point**:

- between phases,
- at a gate,
- after a task's commit.

State lives in `.factory/runs/<id>/state.json`, written atomically. On `factory resume`, the run continues
from the saved phase. If it was mid-build, the worktree resets to the last task commit and that task runs
again. Planner and clarify sessions resume their SDK conversation, so context is not lost. Hitting the
run budget also pauses the run cleanly.

## Configuration

### Workflow: `.factory/workflows/<name>.yaml`

| Field | Default | Meaning |
|---|---|---|
| `name`, `description` | – | Labels |
| `budgetUsd` | `50` | Hard cap for the whole run |
| `commands.{install,build,lint,test}` | `{}` | Commands the engine runs. If empty on a new project, the planner's scaffold supplies them |
| `lockedPaths` | `tests/`, `test/`, `__tests__/`, `re:\.(test\|spec)\.[cm]?[jt]sx?$` | Paths builders may not modify. `dir/` = folder, plain = exact path, `re:` = regex |
| `sandbox.enabled` | `true` | Bash sandbox for agents |
| `sandbox.allowedDomains` | npm, PyPI, GitHub | Network allow-list inside the sandbox |
| `phases` | – | Ordered list, at least one |

Phase types (each needs a unique `id`):

| `type` | Fields (defaults) |
|---|---|
| `agent` | `agent`, `output` (artifact name), `inputs` (`[]`), `interactive` (`false`), `maxQuestionRounds` (`3`) |
| `gate` | `show` (artifact name), `title` |
| `egm` | `elephant`, `goldfish` (≥1), `inputs` (`[requirements.md, overview.md]`), `output` (`plan.md`, plus `tasks.json`), `maxRounds` (`3`) |
| `implement` | `builders` (≥1, allowed `task.agent` values), `testBuilder` (`test-builder`), `reviewers` (`[]`), `fixer` (`backend-builder`), `maxRetries` (`2`), `parallel` (`false`) |

Shipped workflows:

- **feature**: clarify → approve requirements → overview → approve overview → plan (EGM) → approve plan → build.
- **bugfix**: clarify (at most 2 rounds) → plan, whose first task is a failing reproduction test,
  reviewed by code-reviewer → approve → build. $15 budget.
- **refactor**: plan (EGM) → approve → build. Behavior must not change, and the existing suite must stay
  green. $25 budget.

### Agents: `.claude/agents/<name>.md`

These are standard Claude Code agent files: YAML frontmatter, and a markdown body that becomes the
system prompt (appended to the Claude Code preset).

| Frontmatter | Meaning |
|---|---|
| `name` | Agent name used in workflows (defaults to the file name) |
| `description` | One line, for humans |
| `tools` | Comma list or YAML list. Only these tools are allowed; everything else is denied and logged |
| `model` | `opus`, `sonnet`, `haiku`, a full model id, or `inherit` |
| `maxTurns` | Turn cap per call |
| `budgetUsd` | Cost cap per call |

The 12 default agents:

| Agent | Role | Model |
|---|---|---|
| codebase-mapper | Maps an existing repo into `project.md` (read-only) | sonnet |
| requirements | Asks questions, writes EARS acceptance criteria | opus |
| architect | Writes the overview or change proposal | opus |
| planner | The Elephant: writes the plan and the goldfish task cards | opus |
| ai-architect-reviewer | Goldfish: soundness, feasibility, decomposition | opus |
| security-reviewer | OWASP, authn/z, secrets, unsafe defaults (plans and diffs) | opus |
| code-reviewer | Correctness, edge cases, contract mismatches | sonnet |
| quality-reviewer | Maintainability, duplication, test quality | haiku |
| test-builder | Writes acceptance and regression tests first; the only agent that edits tests | sonnet |
| backend-builder | APIs, data, validation; scaffold; default fixer | sonnet |
| uiux-builder | Accessible, responsive UI | sonnet |
| infra-builder | Docker, CI, IaC; never deploys | sonnet |

Document agents return `{summary, body}`, and reviewers return `{verdict, findings[{severity, file, issue, fix}]}`.
Severity: **P0** breaks or is exploitable or loses data, **P1** must be fixed before proceeding, **P2**
should fix, **P3** nit. Only P0 and P1 block.

### Customising

- **Change a model or budget:** edit the agent's frontmatter, e.g. `model: claude-opus-5-5[1m]` on the
  planner for 1M context.
- **Change behavior:** edit the agent's prompt body. Project-wide rules belong in `CLAUDE.md`, which all
  agents read.
- **Swap an agent:** write `.claude/agents/my-reviewer.md` and put `my-reviewer` in a workflow's
  `goldfish` or `reviewers`.
- **Reorder or remove phases:** edit the YAML, e.g. drop the overview gate, or add a gate after build.
- **New workflow:** copy one to `.factory/workflows/hotfix.yaml` and run `factory run -w hotfix "..."`.

Unknown agent names fail fast when the workflow loads.

## Guardrails

- **Own branch and worktree:** every run works in `.factory/worktrees/<id>` on branch `factory/<id>`.
  Your branch and working tree are never touched.
- **Never merges or pushes:** you review and merge.
- **Test locking:** a hook denies Write/Edit on `lockedPaths`. After each task, the git diff is checked
  too, which also catches edits made through Bash. A builder that disputes a test explains why, and you
  or the test-builder decide.
- **Least-privilege tools:** each agent gets only the tools in its frontmatter.
- **Budgets:** a run-wide `budgetUsd` plus a per-call `budgetUsd` for each agent. The cost so far is
  always on screen.
- **Capped retries:** failing tests or P0/P1 findings go to the fixer up to `maxRetries` times. After
  that, you decide.
- **Sandbox:** Bash runs sandboxed, with network limited to package registries.

## Architecture

```
                         ┌──────────────────────────────┐
  user ── factory CLI ──►│         Orchestrator         │◄── .factory/workflows/*.yaml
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
        `factory gui` = web page tailing events.jsonl over SSE
```

See [docs/PLAN.md](docs/PLAN.md) for the full design and [docs/CONTRACTS.md](docs/CONTRACTS.md) for the
module contracts.

## Development

```bash
npm install
npm run dev -- run "..."     # run the CLI from source with tsx
npm test                     # vitest
npm run typecheck            # tsc --noEmit
npm run lint                 # biome
npm run build                # tsup → dist/
```

Layout: `src/cli.ts` (commands), `src/config.ts` (workflow and agent loading), `src/engine.ts` (phase loop),
`src/agent.ts` (SDK wrapper), `src/state.ts` (run state and events), `src/ui/` (dashboard and GUI),
`templates/` (what `factory init` copies).
