<div align="center">

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/media/banner-dark.svg">
  <img src="docs/media/banner-light.svg" alt="softwareFactory: a dev team of Claude agents in your terminal" width="100%">
</picture>

**Turn a one-line requirement into a reviewed, tested branch — with you approving every expensive step.**

[![license](https://img.shields.io/badge/license-MIT-8b6cf6?style=flat-square)](LICENSE)
[![node](https://img.shields.io/badge/node-%E2%89%A5%2022-3fb67a?style=flat-square&logo=nodedotjs&logoColor=white)](https://nodejs.org)
[![TypeScript](https://img.shields.io/badge/TypeScript-ESM-4aa8f0?style=flat-square&logo=typescript&logoColor=white)](src/)
[![Claude Agent SDK](https://img.shields.io/badge/Claude%20Agent%20SDK-powered-d97757?style=flat-square&logo=anthropic&logoColor=white)](https://docs.claude.com/en/api/agent-sdk/overview)
[![stars](https://img.shields.io/github/stars/Analyst-Harsh/softwareFactory?style=flat-square&color=e0a33a&logo=github)](https://github.com/Analyst-Harsh/softwareFactory/stargazers)

[Install](#install) · [Quickstart](#quickstart) · [Use cases](#use-cases) · [How it works](#how-it-works) · [Guide](docs/GUIDE.md)

</div>

softwareFactory is a CLI that runs a team of [Claude Agent SDK](https://docs.claude.com/en/api/agent-sdk/overview)
agents through a real development process: clarify → design → plan → build → review. You answer a few
questions, approve the plan, and get a git branch with code, tests and a clean commit per task.

<div align="center">
<img src="docs/media/demo.gif" alt="softwareFactory building a todo CLI from an empty folder: questions, plan approval, parallel builders, 110 passing tests" width="100%">

<sub>A real run, sped up where the agents work ([MP4](docs/media/demo.mp4)): questions → design → plan → build → 110 passing tests.</sub>
</div>

```bash
factory run "todo CLI in node"     # in an empty folder: ~10 min, ~$3.40, 10 tasks, 110 passing tests
```

## Why not just ask a coding agent?

A single agent session works well for small changes. For anything bigger it drifts, forgets the plan,
edits the tests until they pass, and leaves you a large diff to trust. The factory adds the process a team
would use:

- **Spec first.** A requirements agent asks you multiple-choice questions and writes acceptance criteria.
- **Plans reviewed by fresh eyes.** One long-context planner (the *Elephant*) writes the plan; reviewers
  with no prior context (the *Goldfish*) check it until no blocking findings remain.
- **You approve at gates.** Requirements, design and plan each stop for your approval, so the expensive
  build only starts on a plan you agreed to.
- **Tests first, and locked.** Acceptance tests are written before the code, and builders can't edit them.
- **Small, focused builders.** Each task runs in a fresh agent that sees only its own task card, verified
  by its own scoped check, with a commit per task. Independent tasks build in parallel.
- **Reviewed at the end.** Code, quality and security reviewers check the full diff; blocking findings go
  back to the builder that wrote the code.
- **Safe by default.** Its own git worktree and branch, never merges or pushes, a sandbox, secret-free
  environment, blocked cloud and publish commands, and a hard budget.

## Install

Requires Node ≥ 22 and git. Not on npm yet, so install from source:

```bash
git clone https://github.com/Analyst-Harsh/softwareFactory.git softwareFactory && cd softwareFactory
corepack enable                   # provides pnpm
pnpm install && pnpm build        # builds dist/cli.js
```

Then add a `factory` alias to your shell, so it works from any folder (`~/.zshrc`, or `~/.bashrc` for bash):

```bash
echo "alias factory='node \"$(pwd)/dist/cli.js\"'" >> ~/.zshrc
source ~/.zshrc
factory --help                    # check it works
```

To update later: `git pull && pnpm install && pnpm build` in the clone. The alias keeps working.

**Auth:** set `ANTHROPIC_API_KEY`, or be logged in with Claude Code (run `claude` once and log in). The SDK picks
up whichever is available. `run` and `resume` first check login, git identity and sandbox support, and
stop with a clear message if something is missing.

## Quickstart

```bash
mkdir todo-cli && cd todo-cli          # an empty folder for a new project, or cd into an existing repo
factory run "todo CLI in node"
```

1. **Clarify:** answer a few multiple-choice questions (arrow keys + Enter), then approve `requirements.md`.
2. **Overview:** approve the architecture (new project) or change proposal (existing repo).
3. **Plan:** approve the plan, the tasks, and the install/build/lint/test commands the planner picked.
4. **Build:** watch the dashboard: tests first, then the code, task by task. Press `p` to pause any time
   and `factory resume` later.
5. **Merge:** you get a branch to review: `git diff main...<branch>`, then `git merge` it yourself.

At every gate: `[v]` view, `[d]` diff, `[e]` edit in VS Code (or your `$EDITOR`), `[c]` request changes, `[a]` approve, `[q]` save & quit.
See the [guide](docs/GUIDE.md) for questions, gates, pause/resume and cleanup.

**Tip:** agents work best with a `CLAUDE.md` describing your conventions (`claude /init` creates one).

## Use cases

| You want to… | Run | What happens |
|---|---|---|
| **Start a new project** | `factory run "todo CLI in node"` in an empty folder | Scaffold first (manifest, linter, test runner), then tests, then code. The folder becomes a git repo |
| **Add a feature to your repo** | `factory run "add password reset via email"` | A change proposal names the files it will touch; your existing tests run first as a baseline and must stay green |
| **Make a small change** | `factory run -w small "add a --json flag to list"` | One plan with its acceptance criteria, one review, one approval, then the full build and code review |
| **Fix a bug** | `factory run -w bugfix "deleting a missing todo crashes"` | Shorter flow: the first task is a failing test that reproduces the bug, then the fix |
| **Refactor safely** | `factory run -w refactor "split storage into its own module"` | No new behaviour; the existing suite must stay green |
| **Fit your team's process** | add `.factory/workflows/hotfix.yaml`, run `-w hotfix` | Reorder or drop phases, add gates, swap agents or models, all in YAML and Markdown |
| **Run unattended** | `factory run --answers answers.yaml "…"` | Pre-recorded answers and `autoApprove: true`, plain log output |

It works on any language the agents can build and test: the planner reads your CI config and manifests
to pick the commands (`npm test`, `pytest`, `go test ./...`, …) and shows them for approval.

## Workflows

```
feature (default)  clarify ─► ✋ ─► overview ─► ✋ ─► plan (Elephant ⇄ Goldfish) ─► ✋ ─► build ─► you merge
small              plan with acceptance criteria (one review) ─► ✋ ─► build ─► you merge
bugfix             clarify ─► plan: reproduction test first ─► ✋ ─► build ─► you merge
refactor           plan ─► ✋ ─► build (behaviour unchanged, suite green) ─► you merge

build = tests written & locked ─► tasks (parallel where independent), each verified by its own check
        ─► build/lint/test once ─► code, quality & security review ─► fixes ─► branch feat/<topic>
```

✋ = a gate where you approve, edit or request changes. Workflows are plain YAML in
[`.factory/workflows/`](.factory/workflows); copy one into your project to change it.

## What it costs

Real runs, on Claude API pricing (budgets cap every run; the default feature budget is $50):

| Run | Result | Cost |
|---|---|---|
| New project: `todo CLI in node` (the demo above, TypeScript) | 10 tasks, 110 passing tests, all reviewers pass | $3.39 |
| New project: `todo CLI in node` (an earlier run, JavaScript) | 9 tasks, 91 passing tests, lint clean, 0 retries | $3.28 |
| This repo: per-task check commands (TypeScript, ~170 tests) | 9 tasks, 15 files, +554 lines | $5.40 |
| This repo: regenerate the plan after an edit at the gate | 4 tasks, 7 files, +274 lines | $3.60 |

The cost so far is always on screen, and `factory status` lists cost and tokens per run.
When a run ends it shows the cost of each step, what caused extra review rounds, repeated tasks and how often you were asked;
`factory status <id>` shows the same later.

## Commands

| Command | What it does |
|---|---|
| `factory run "<requirement>"` | Start a run using the `feature` workflow. |
| `factory run -w <workflow> "<req>"` | Use `.factory/workflows/<workflow>.yaml` or the built-in one, e.g. `-w small`, `-w bugfix`, `-w refactor`. |
| `factory resume [id]` | Continue a paused run (latest if no id). |
| `factory config [-w name]` | Show the effective settings for a workflow: built-in or project file, commands, sandbox, guardrails, agents. |
| `factory status` | List runs with status, phase, cost and the reason for any pause. |
| `factory gui` | Local web view of a run's live event stream. |
| `factory clean [id] [--all] [--yes]` | Remove finished runs: worktree, branch and run record. See [Cleaning up](docs/GUIDE.md#cleaning-up). |

Useful flags: `--plain` (no dashboard; for CI and pipes), and `--answers answers.yaml` (non-interactive:
pre-recorded answers plus `autoApprove: true`).

## Safety

Every run works in its own git worktree and branch (named after the change, e.g. `feat/csv-export`), so your branch and working tree are never
touched, and the factory never merges or pushes. Agents get only the tools their role needs, run Bash in a
sandbox with network limited to package registries, start with secrets removed from the environment, and
can't read `.env` or cloud credentials or run cloud, deploy or publish commands. Locked tests, capped retries
and a hard budget keep a run from going in circles. Details: [Guardrails](docs/GUIDE.md#guardrails).

## How it works

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/media/pipeline-dark.svg">
  <img src="docs/media/pipeline-light.svg" alt="Six steps: clarify, design, plan, build, review, merge. You approve after clarify, design and plan, and you merge the branch." width="100%">
</picture>

Under the hood:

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
   4 Build       scaffold task first → tasks in order on the run's branch
                 (independent tasks: parallel worktrees, ≤ maxParallel, merged back)
                 [test-builder] writes acceptance tests → tests are locked
                 [uiux | backend | infra builder] task card only → task check → commit
                     └─► fail → same builder retries (max 2) → escalate to user
                 end: build → lint → test once → review [code, quality, security]
                         P0/P1 → owning builder or fixer (max 2) → escalate to user
   5 Deliver     summary + branch name → user merges
   ────────────────────────────────────────────────────────────────────────
                             ▼ every event
        .factory/runs/<id>/  state.json · events.jsonl · errors.log · artifacts/
                             ▲
        `factory gui` = web page tailing events.jsonl over SSE
```



## Docs

- [Guide](docs/GUIDE.md): questions and gates, pause and resume, cleanup, configuration, agents, guardrails
- [Walkthrough](docs/WALKTHROUGH.md): a guided tour of the code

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

## License

[MIT](LICENSE)

<div align="center">

**If softwareFactory saves you time, a ⭐ helps others find it.**

[![Star on GitHub](https://img.shields.io/badge/Star%20on%20GitHub-181717?style=for-the-badge&logo=github&logoColor=white)](https://github.com/Analyst-Harsh/softwareFactory)
[![Share on LinkedIn](https://img.shields.io/badge/Share%20on%20LinkedIn-0A66C2?style=for-the-badge&logo=linkedin&logoColor=white)](https://www.linkedin.com/sharing/share-offsite/?url=https%3A%2F%2Fgithub.com%2FAnalyst-Harsh%2FsoftwareFactory)
[![Share on X](https://img.shields.io/badge/Share%20on%20X-000000?style=for-the-badge&logo=x&logoColor=white)](https://twitter.com/intent/tweet?text=softwareFactory%3A%20a%20dev%20team%20of%20Claude%20agents%20that%20clarifies%2C%20plans%2C%20builds%2C%20tests%20and%20reviews%20from%20one%20command&url=https%3A%2F%2Fgithub.com%2FAnalyst-Harsh%2FsoftwareFactory)
[![Follow @Analyst-Harsh](https://img.shields.io/github/followers/Analyst-Harsh?label=Follow%20%40Analyst-Harsh&style=for-the-badge&logo=github&color=8b6cf6)](https://github.com/Analyst-Harsh)

<sub>MIT © Harshit Goyal</sub>

</div>
