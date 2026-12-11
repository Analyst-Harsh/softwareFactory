# softwareFactory

A TypeScript CLI that takes a one-line requirement to a reviewed, tested implementation on its own git
branch. It runs a team of [Claude Agent SDK](https://docs.claude.com/en/api/agent-sdk/overview) agents:

**clarify → overview → you approve → Elephant-Goldfish plan → you approve → build with reviewers → you merge**

- Phased, spec-first flow with a human gate before every expensive step.
- **Elephant-Goldfish** planning: one long-context planner writes the plan, and fresh-context reviewers
  check it until no blocking findings remain.
- **Goldfish builders**: each task runs in a fresh agent that sees only its own task card.
- Acceptance tests are written first and **locked**, so builders can't edit them.
- Nothing to set up: built-in agents and workflows. Override any of them per project with a file of the same name.
- Live terminal dashboard, plus a plain mode for CI.

## Install

```bash
npm i -g softwarefactory          # provides the `factory` command
# or from source
git clone <this repo> && cd softwareFactory && corepack enable && pnpm install && pnpm build && pnpm link --global
```

Requires Node ≥ 22 and git.

**Auth:** set `ANTHROPIC_API_KEY`, or be logged in with Claude Code (`claude login`). The SDK picks
up whichever is available. `run` and `resume` first check login, git identity and sandbox support, and
stop with a clear message if something is missing.

## Quickstart

```bash
cd ~/code/my-app                  # any project, or an empty folder for a new one
factory run "add password reset via email"
factory resume                    # if you paused
git merge factory/7f3a            # you review and merge when ready
```

There is no setup step. An empty folder becomes a git repo automatically. A folder with files but no git
history asks before committing them. The factory never touches your `.gitignore`: its runtime folders are
ignored through git's local exclude file.

1. **Clarify:** answer a few multiple-choice questions, one at a time, then approve `requirements.md`.
2. **Overview:** the architect proposes an architecture (new project) or a change proposal (affected files,
   migrations, risks). Approve it or request changes.
3. **Plan:** the planner writes `plan.md` and `tasks.json` naming real files, and picks the project's
   `install/build/lint/test` commands (CI config first). Goldfish reviewers loop with it until it passes.
   Each task gets an optional `check`: one scoped, cheap command (for example a single test file) that the
   planner picks. The plan gate shows them as `Checks:` (`(no check)` for a task without one). A check the
   guardrails would block is dropped: the task is kept and a log line is written. Commands pinned in
   `.factory/config.yaml` are shown to the planner, so checks use the same runner (e.g. `corepack pnpm …`).
   You approve the plan, the commands and the checks on one screen.
4. **Build:** in a new project the scaffold task runs first. Acceptance tests are written and locked, then
   the feature tasks run, with a commit per task. Reviewers check every wave. In an existing project the suite runs once first as a **baseline**, so old failures aren't blamed
   on builders, and a **regression gate** at the end requires everything to pass.

   After a task, only its `check` runs. If it fails, the same builder is resumed with the command and the
   tail of its output, up to `maxRetries`. A check whose command can't be found (exit 127) isn't retried:
   you're asked straight away whether to skip it. At the end, `build` → `lint` → `test` run once each; a failure goes
   to the fixer, up to `maxRetries`. The baseline-test exemption is unchanged. Project commands run
   asynchronously, so the dashboard and pause keep working; a pause takes effect after the running command finishes.
   Independent tasks build in parallel waves of at most `maxParallel` tasks.
5. **Deliver:** you get a summary and a branch name: `git diff main...factory/<id>`, then merge it yourself.

**Tip:** agents work best with a `CLAUDE.md` describing your conventions. If you don't have one, run
`claude /init` and commit it. Agents work from the last commit, so uncommitted changes aren't seen.

## Commands

| Command | What it does |
|---|---|
| `factory run "<requirement>"` | Start a run using the `feature` workflow. |
| `factory run -w <workflow> "<req>"` | Use `.factory/workflows/<workflow>.yaml` or the built-in one, e.g. `-w bugfix`, `-w refactor`. |
| `factory resume [id]` | Continue a paused run (latest if no id). |
| `factory config [-w name]` | Show the effective settings for a workflow: built-in or project file, commands, sandbox, guardrails, agents. |
| `factory status` | List runs with status, phase, cost and the reason for any pause. |
| `factory gui` | Local web view of a run's live event stream. |
| `factory clean [id] [--all] [--yes]` | Remove finished runs: worktree, branch and run record. See [Cleaning up](#cleaning-up). |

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
| `e` | Edit in `$EDITOR`. At the plan gate, approving an edited plan sends it back to the planner, which regenerates the tasks (and their checks), gets reviewed again and returns to the gate (`d` diffs against your edit). At other gates the edited file is approved as-is |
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

## Cleaning up

**Auto-removal.** When a run succeeds, its worktree is removed and the branch `factory/<id>` is kept. The
summary says the branch is ready to review and shows `git diff <base>...factory/<id>`. If the worktree has
uncommitted changes it is kept, and the summary says why. `factory status` shows `(removed)` for removed
worktrees. Paused and failed runs keep their worktree.

**`factory clean [id] [--all] [--yes]`** picks failed runs and runs whose branch is merged (an ancestor of
the current HEAD). Paused and running runs are picked only with `--all`; `clean <id>` on one of them also
needs `--all`. For each run it removes the worktree, the branch, any leftover `factory/<id>-*` task
worktrees and branches, and the run record, so the run disappears from `status` and `gui`.

Unmerged work (commits not on HEAD, or uncommitted changes) is never deleted silently: `clean` asks in a
terminal, skips the run without one, and deletes it with `--yes`.

Caveats:
- Squash- or rebase-merged branches count as unmerged. Use `--yes` or `clean <id>`.
- Run `clean` from the main checkout, not from inside a worktree.

## Configuration

Nothing is required. Everything below is an optional file in **your project**; the built-ins ship in the
package at the same paths, so a file of the same name replaces one:

| File in your project | Effect |
|---|---|
| `CLAUDE.md` | Your conventions. Every agent reads it (create one with `claude /init`) |
| `.factory/config.yaml` | **The** settings file, for every workflow: `commands`, `budgetUsd`, `maxParallel`, `lockedPaths`, `sandbox` |
| `.claude/agents/<name>.md` | Same name replaces a built-in agent; a new name adds one for your workflows |
| `.factory/workflows/<name>.yaml` | Same name replaces a built-in workflow; a new name adds one (`factory run -w <name>`) |
| `.claude/settings.json` | Your own deny rules; they add to the factory's guardrails |
| `.worktreeinclude` | Gitignored local files (like `.env`) to copy into each run's worktree |

Run `factory config` to see what a run will use.

```yaml
# .factory/config.yaml (all keys optional)
commands:                      # pin any of these; the planner picks the rest and shows them for approval
  install: pnpm install --frozen-lockfile
  test: pnpm test
budgetUsd: 30                  # beats the workflow's budget
maxParallel: 3                 # most tasks built in parallel per wave (default 2)
lockedPaths: [spec/, "re:Test\\.java$"]    # only if your tests live outside the default layout
sandbox:
  enabled: true                # false = opt out (not recommended)
  allowedDomains: [registry.npmjs.org, npm.my-company.dev]
```

| Key | Default | Meaning |
|---|---|---|
| `commands.{install,build,lint,test}` | chosen by the planner | Commands the engine runs. Pinned keys win over the planner's, one by one |
| `budgetUsd` | the workflow's (`50` feature, `15` bugfix, `25` refactor) | Hard cap for the whole run |
| `maxParallel` | `2` | The most tasks that build at once in one wave. The phase's `parallel: false` still forces one at a time |
| `lockedPaths` | `tests/`, `test/`, `__tests__/`, JS/TS `*.test\|spec.*`, Go `*_test.go`, Python `test_*.py` / `*_test.py` | Paths builders may not modify. `dir/` = folder, plain = exact path, `re:` = regex. Agents with `canEditTests: true` (the test-builder) are exempt |
| `sandbox.enabled` | `true` | Bash sandbox for agents. Fails closed: if it can't start, the run stops |
| `sandbox.allowedDomains` | npm, PyPI, GitHub (from `.claude/guardrails.json`) | Network allow-list inside the sandbox; replaces the default list |

### Worktree files: `.worktreeinclude`

Each run works in a fresh git worktree, so gitignored local files (`.env`, local config) aren't there.
List them in `.worktreeinclude` (gitignore syntax, same as Claude Code). A file is copied only if it is
listed **and** gitignored. Keep it to small files: dependencies are installed by the `install` command.

```
.env
config/local.json
```

The engine's install, build and test commands can read these files. Agents can't: their reads of `.env`
are denied (see Guardrails).

### Workflow: `.factory/workflows/<name>.yaml`

| Field | Default | Meaning |
|---|---|---|
| `name`, `description` | – | Labels |
| `budgetUsd` | `50` | Hard cap for the whole run (`.factory/config.yaml` wins) |
| `phases` | – | Ordered list, at least one |

A workflow holds only its phases and budget. `commands`, `lockedPaths` or `sandbox` left in a workflow file
are ignored with a warning: they belong in `.factory/config.yaml`.

Phase types (each needs a unique `id`):

| `type` | Fields (defaults) |
|---|---|
| `agent` | `agent`, `output` (artifact name), `inputs` (`[]`), `interactive` (`false`), `maxQuestionRounds` (`3`) |
| `gate` | `show` (artifact name), `title` |
| `egm` | `elephant`, `goldfish` (≥1), `inputs` (`[requirements.md, overview.md]`), `output` (`plan.md`, plus `tasks.json`), `maxRounds` (`3`) |
| `implement` | `builders` (≥1, allowed `task.agent` values), `testBuilder` (`test-builder`), `reviewers` (`[]`), `fixer` (`backend-builder`), `maxRetries` (`2`), `parallel` (`true`) |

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
| `tools` | Comma list or YAML list. Only these tools are allowed; everything else is denied and logged. No `tools:` line = all tools (as in Claude Code) |
| `model` | `opus`, `sonnet`, `haiku`, a full model id, or `inherit` |
| `maxTurns` | Turn cap per call |
| `budgetUsd` | Cost cap per call |

The 11 built-in agents (in the package's `.claude/agents/`):

| Agent | Role | Model |
|---|---|---|
| requirements | Asks questions, writes EARS acceptance criteria | opus |
| architect | Writes the overview or change proposal | opus |
| planner | The Elephant: writes the plan, the goldfish task cards and picks the commands | opus |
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

- **Change a model or budget:** put your own copy of the agent in `.claude/agents/` and edit its frontmatter, e.g. `model: claude-opus-5-5[1m]` on the
  planner for 1M context.
- **Change behavior:** edit the agent's prompt body. Project-wide rules belong in `CLAUDE.md`, which all
  agents read.
- **Swap an agent:** write `.claude/agents/my-reviewer.md` and put `my-reviewer` in a workflow's
  `goldfish` or `reviewers`.
- **Reorder or remove phases:** edit the YAML, e.g. drop the overview gate, or add a gate after build.
- **New workflow:** copy a built-in one (from `.factory/workflows/` in the package) to your
  `.factory/workflows/hotfix.yaml` and run `factory run -w hotfix "..."`.

Unknown agent names fail fast when the workflow loads.

## Guardrails

- **Own branch and worktree:** every run works in `.factory/worktrees/<id>` on branch `factory/<id>`.
  Your branch and working tree are never touched.
- **Never merges or pushes:** you review and merge.
- **Test locking:** a hook denies Write/Edit on `lockedPaths`. After each task, the git diff is checked
  too, which also catches edits made through Bash. A builder that disputes a test explains why, and you
  or the test-builder decide.
- **Least-privilege tools:** each agent gets only the tools in its frontmatter (all tools if it has no `tools:` line).
- **Guardrails file: [`.claude/guardrails.json`](.claude/guardrails.json).** It's a normal Claude
  settings file, given to every factory agent as an extra settings layer:
  - `permissions.deny` blocks reading secret files (`.env`, `~/.aws`, `~/.ssh`, `~/.npmrc`…) and Bash
    commands that touch the cloud or publish (`aws`, `gcloud`, `az`, `kubectl`, `helm`,
    `terraform apply`, `docker push`, `npm publish`, `ssh`…). `git` and `gh` are allowed.
  - `sandbox` turns the Bash sandbox on, fails closed and limits the network. It blocks reading the same
    secret paths as the `Read(...)` rules.

  Deny rules from every layer combine, so **to add your own, put them in your project's normal
  `.claude/settings.json`**, e.g. `"permissions": {"deny": ["Bash(./deploy.sh:*)"]}`. Your project can add
  rules but can't remove these. A hook also applies the `Bash(...)` rules inside `bash -c "…"`, pipes and
  full paths, which Claude Code's own matching misses. It's a word match, so the scrubbed environment and
  the sandbox are the real guarantee. `factory config` prints the active list.

  This repo's own [`.claude/settings.json`](.claude/settings.json) holds the same deny rules, so a Claude
  Code session working on the factory follows them too (a test keeps the two lists identical). It isn't
  published, and it has no sandbox block.
- **Scrubbed environment:** agent processes (and their Bash) start without these variables:
  - `AWS_*`, `AZURE_*`, `ARM_*`, `CLOUDSDK_*`, `VAULT_*`
  - `GOOGLE_APPLICATION_CREDENTIALS`, `KUBECONFIG`, `DOCKER_CONFIG`, `DOCKER_AUTH_CONFIG`, `SSH_AUTH_SOCK`
  - anything ending in `_TOKEN`, `_SECRET`, `_PASSWORD`, `_API_KEY`, `_ACCESS_KEY` or `_PRIVATE_KEY`

  `ANTHROPIC_*` and `CLAUDE_*` are kept so the agent can authenticate, plus `AWS_*` when Claude runs on
  Bedrock (`CLAUDE_CODE_USE_BEDROCK`) or Google credentials on Vertex. The engine's build, lint and test
  commands get the same scrubbed environment, because they run code the builders wrote. Only an `install`
  command you pinned in `.factory/config.yaml` gets your full environment, since private registries need a
  token (`SCRUBBED_ENV` in `src/agent.ts`).
- **Budgets:** a run-wide `budgetUsd` plus a per-call `budgetUsd` for each agent. The cost so far is
  always on screen.
- **Capped retries:** failing tests or P0/P1 findings go to the fixer up to `maxRetries` times. After
  that, you decide.
- **Sandbox:** Bash runs sandboxed, with network limited to package registries. It **fails closed**: on a
  machine without sandbox support (native Windows, WSL1, Linux without `bubblewrap` and `socat`) agent calls
  fail with an error instead of running unsandboxed. Opt out explicitly with `sandbox.enabled: false` in `.factory/config.yaml`.

## Architecture

```
                         ┌──────────────────────────────┐
  user ── factory CLI ──►│         Orchestrator         │◄── .factory/workflows/*.yaml  (built-in or yours)
   ▲  (Ink dashboard)    │  (phase loop, plain TS code) │◄── .claude/agents/*.md        (built-in or yours)
   │                     └──┬──────────┬──────────┬─────┘◄── .factory/config.yaml, CLAUDE.md (optional)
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

See [docs/WALKTHROUGH.md](docs/WALKTHROUGH.md) for a guided tour of the code.

## Development

```bash
corepack enable             # once: provides the pinned pnpm (package.json "packageManager")
pnpm install
pnpm dev run "..."           # run the CLI from source with tsx
pnpm test                    # vitest
pnpm typecheck               # tsc --noEmit
pnpm lint                    # biome
pnpm build                   # tsup → dist/
```

Layout: this repo is laid out like a project using the factory, so the built-ins sit where a project's
overrides would:

```
.claude/agents/*.md        built-in agents (also usable as subagents when you work on this repo)
.claude/guardrails.json    deny rules + sandbox for every factory agent (published)
.claude/settings.json      the same deny rules for Claude Code sessions in this repo (not published)
.factory/workflows/*.yaml  built-in workflows
src/                       cli.ts commands · config.ts loading · engine.ts phase loop · agent.ts SDK wrapper
                           git.ts · state.ts · prompts.ts · ui/ dashboard and GUI
test/                      vitest: fake SDK stream, fake HumanIO, real git in temp repos
```
