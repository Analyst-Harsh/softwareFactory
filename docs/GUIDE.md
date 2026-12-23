# softwareFactory guide

Everything about using and configuring the factory. For a first look, start with the [README](../README.md);
for a tour of the code, see [WALKTHROUGH.md](WALKTHROUGH.md).

- [Where you step in](#where-you-step-in)
- [Pause and resume](#pause-and-resume)
- [When something goes wrong](#when-something-goes-wrong)
- [Cleaning up](#cleaning-up)
- [Configuration](#configuration)
- [Guardrails](#guardrails)

## Where you step in

**Questions.** Interactive agents ask 1-4 multiple-choice questions per batch. The dashboard shows them
**one at a time** (`Q2/4`). Move with the arrow keys and pick with Enter; in multi-select, space toggles and Enter submits.
Every question also offers *Other (type answer)* and *Let the agent decide*. A review screen at the end
lets you change any answer before it is sent. Each phase sets its own cap on question rounds.

**Gates.** Before moving on, the run stops at each gate with a summary, the cost so far, reviewer status
and a clickable path to the artifact:

| Key | Action |
|---|---|
| `v` | View the document (rendered markdown, scrollable) |
| `d` | Diff against the previous revision, side by side in VS Code if that is your editor |
| `e` | Edit in `$VISUAL`/`$EDITOR` if set, else VS Code, else `vi`. In VS Code, save and **close the tab** to return to the gate. At the plan gate, approving an edited plan sends it back to the planner, which regenerates the tasks (and their checks), gets reviewed again and returns to the gate (`d` diffs against your edit). At other gates the edited file is approved as-is |
| `c` | Request changes: your notes go back to the **same** agent session, and a new revision comes back to the gate |
| `a` | Approve |
| `q` | Save and quit. `factory resume` returns to this exact gate |

**How a plan gets approved:** the planner asks you first if something it can't look up would change what you get (one
batch, at most 3 questions). It writes the plan, reviewers check the whole of it, then you approve, edit or request
changes. Anything you change is planned and reviewed again before it comes back to you. A plan never contains open
questions: "Choices made for you" lists what is already settled, and approving accepts it.

**Plans always look the same:** In short, How it fits together (a diagram), Choices made for you, Steps, What changes,
Risks, Not included, Technical details. Only the last section is technical. The factory checks this and sends a
plan back to the planner once if a section or the diagram is missing. Overviews are
kept to 70 lines and 700 words, plans to 100 lines and 1,000 words; a longer one is sent back once to be shortened.
Requirements may have 100 lines and 1,200 words. Agents are asked for a fifth less, because they can't count words.
Diagrams are Mermaid: in VS Code open the
preview (`Cmd+Shift+V` / `Ctrl+Shift+V`) with a Mermaid extension installed.

**Branch name:** the planner names the branch after the change (`feat/csv-export`, `fix/login-timeout`), following your
project's convention if it documents one. The plan gate shows it. A run is on `factory/<id>` until the build
starts (`factory status` marks it as temporary), and stays there if the name can't be used. If the name is taken, the run id is added.

**Where a run starts:** from the branch you are on. If that branch has commits your main branch doesn't, the factory
asks before building on top of them.

Every revision is kept (`plan.v1.md`, `plan.v2.md`, …) in `.factory/runs/<id>/artifacts/`.

## Pause and resume

Press `p` or `q` (or Ctrl-C once) to pause; a second Ctrl-C quits at once. The run stops at the next **safe point**:

- between phases,
- at a gate,
- after a task's commit.

State lives in `.factory/runs/<id>/state.json`, written atomically. On `factory resume`, the run continues
from the saved phase. If it was mid-build, the worktree resets to the last task commit and that task runs
again. Planner and clarify sessions resume their SDK conversation, so context is not lost. Hitting the
run budget also pauses the run cleanly.

If your Claude usage limit is reached or your API credits run out, the run pauses at once with Claude's own message,
which says when a limit resets. No retries are spent. Resume once you have usage again: the interrupted task runs
again, and parallel tasks that had finished are kept. If it happens during planning, the planning step starts over.

## When something goes wrong

The agents first try to fix a failure themselves. When their tries are used up, or when only you can decide, the factory
shows the problem and waits:

```
✖ PROBLEM · Task T5 wrote no files

Cause       test-builder ran out of steps before it finished
Where       build · T5 Tests for the export · test-builder
Tried       3 tries: the first and 2 more
Agent said  test-builder: I could not find the date helper that the task card names.

Possible fixes
  - test-builder suggests: tell me which module holds the date helper
  - It ran out of steps: [r] lets it carry on from where it stopped

[m] Write a message to test-builder; it then has 2 fresh retries
[r] Let test-builder try again
[a] Accept: continue without T5 (T6 needs it)
[p] Pause the run (T5 starts over on resume)
[v] View the full output
```

| Key | What happens |
|---|---|
| `m` | Your words go to the agent, and its retries start again. Do this as often as you like. A task keeps your messages for a resume |
| `r` | Checks again first, so a fix you made by hand or a tool you installed costs nothing. If it still fails, the agent tries again. After an agent error, the agent goes straight on |
| `t` | Only when the output names a test: the test builder checks whether the test is wrong |
| `c` | Only when an agent says the check is wrong: shows the old and the new command, then uses the new one |
| `a` | Asks yes or no, then leaves the failure as it is. The closing summary lists it under "left failing" |
| `p` | Pauses. `factory resume` goes on from the last safe point |
| `v` | The complete output and the agent's complete answer, also kept in `.factory/runs/<id>/problems/` |

Nothing is accepted without you. Some problems can't be accepted at all: a commit your git hooks refuse, and a planner or
document agent that failed, because the next steps need its work. A code reviewer that crashes is a problem too, so a
review is never skipped silently. Parallel tasks ask one at a time.

If you edit the worktree yourself, choose `r` before you pause: pausing discards uncommitted edits.

With `--answers`, `confirm: true` takes the corrected check, the test builder or accept, in that order. Without it, the
agents use the tries they have left and then the run pauses. A run paused at a problem ends with exit code 1.

`.factory/runs/<id>/errors.log` lists every problem of a run in order: the time, the phase, the task, the agent and
the full reason, including blocking review findings and the output of a failed check, install, commit or final command. It also keeps problems
that a retry fixed. The end of a run prints its path. `events.jsonl` beside it has everything else that happened,
including each problem you were shown and your answer. Findings the last code review left open are listed
in the closing summary.

## Cleaning up

**Auto-removal.** When a run succeeds, its worktree is removed and the run's branch is kept. The
summary says the branch is ready to review and shows `git diff <base>...<branch>`. If the worktree has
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
| `CLAUDE.md` | Your conventions. Every agent gets it, and it wins over the built-in agents' own style (create one with `claude /init`) |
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
checks:                        # how to check single files, for each part of the repo
  api:
    paths: api/
    lint: uv run --project api ruff check {files}
    types: uv run --project api mypy {files}
    test: uv run --project api pytest {files}
  web:
    paths: web/
    lint: web/node_modules/.bin/eslint {files}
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
| `checks.<part>.{paths,lint,types,test}` | none | Known-good commands for single files; add one part per project in a monorepo. The planner builds task checks from them, and reviewers use them. `{files}` stands for paths from the repo root |
| `budgetUsd` | the workflow's (`50` feature, `10` small, `15` bugfix, `25` refactor) | Hard cap for the whole run |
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
| `egm` | `elephant`, `goldfish` (≥1), `inputs` (`[requirements.md, overview.md]`), `output` (`plan.md`, plus `tasks.json`), `maxRounds` (`3`), `note` (extra text for the planner about this workflow) |
| `implement` | `builders` (≥1, allowed `task.agent` values), `testBuilder` (`test-builder`), `reviewers` (`[]`), `fixer` (`backend-builder`), `maxRetries` (`2`), `parallel` (`true`) |

Shipped workflows:

- **feature**: clarify → approve requirements → overview → approve overview → plan (EGM) → approve plan → build.
- **small**: plan, with the acceptance criteria in it and one review by code-reviewer → approve → build.
  For a change you can describe in one or two sentences: one part of the code, about 3 tasks or fewer, no new
  dependency or big design decision. If the request is bigger, the plan says so at the top. $10 budget.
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
| `canEditTests` | May change test files (the test builder) |
| `skipTests` | Code review: changed test files are listed but not shown (security reviewer) |
| `onlyNewChanges` | Code review: after the first round, show only what changed since its last review, with its earlier findings (security and quality reviewers) |

The 11 built-in agents (in the package's `.claude/agents/`):

| Agent | Role | Model |
|---|---|---|
| requirements | Asks questions, writes EARS acceptance criteria | opus |
| architect | Writes the overview or change proposal | opus |
| planner | The Elephant: writes the plan, the goldfish task cards and picks the commands | opus |
| ai-architect-reviewer | Goldfish: soundness, feasibility, decomposition | opus |
| security-reviewer | OWASP, authn/z, secrets, unsafe defaults (plans and diffs) | sonnet |
| code-reviewer | Correctness, edge cases, contract mismatches, broken project guidelines | sonnet |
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
- **Model versions:** `opus`, `sonnet` and `haiku` mean whatever the installed Agent SDK says, so updating the SDK is how
  you get newer models. A run tells you when yours is about two weeks behind; it never updates by itself. `factory status <id>`
  shows the exact version each agent used. To fix a version, write its full id.
- **Change behavior:** edit the agent's prompt body. Project-wide rules belong in `CLAUDE.md`, which all
  agents read.
- **Swap an agent:** write `.claude/agents/my-reviewer.md` and put `my-reviewer` in a workflow's
  `goldfish` or `reviewers`.
- **Reorder or remove phases:** edit the YAML, e.g. drop the overview gate, or add a gate after build.
- **New workflow:** copy a built-in one (from `.factory/workflows/` in the package) to your
  `.factory/workflows/hotfix.yaml` and run `factory run -w hotfix "..."`.

Unknown agent names fail fast when the workflow loads.

## Guardrails

- **Own branch and worktree:** every run works in `.factory/worktrees/<id>` on its own branch.
  Your branch and working tree are never touched.
- **Never merges or pushes:** you review and merge.
- **Test locking:** a hook denies Write/Edit on `lockedPaths`. After each task, the git diff is checked
  too, which also catches edits made through Bash. A builder that disputes a test explains why, and you
  or the test-builder decide.
- **Least-privilege tools:** each agent gets only the tools in its frontmatter (all tools if it has no `tools:` line).
- **Guardrails file: [`.claude/guardrails.json`](../.claude/guardrails.json).** It's a normal Claude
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

  This repo's own [`.claude/settings.json`](../.claude/settings.json) holds the same deny rules, so a Claude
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
- **No account connectors:** agents do not load the connectors of your claude.ai account. To allow them, start the
  factory with `ENABLE_CLAUDEAI_MCP_SERVERS=true`.
- **Short cache:** agents use the 5-minute prompt cache, because they finish in minutes and the 1-hour cache costs 60%
  more to write. `FORCE_PROMPT_CACHING_5M=0` goes back to Claude Code's default.
- **Budgets:** a run-wide `budgetUsd` plus a per-call `budgetUsd` for each agent. The cost so far is
  always on screen.
- **Capped retries:** a failing task check goes back to its builder, and a failing final command or P0/P1
  review finding goes to the fixer (or the owning task's builder), up to `maxRetries` times. After
  that, you decide ([how](#when-something-goes-wrong)). A commit your repo's git hooks refuse is retried the same way;
  the factory never skips hooks.
- **Small plan revisions:** after a review, the planner returns only its changes and the factory puts them on the plan. If
  one doesn't fit, none are applied and the planner is asked again; after that, you decide.
- **Smaller code reviews:** lock files are listed for every reviewer, not shown. The code reviewer sees everything else in
  every round. Your own reviewers do too, unless their agent file sets `skipTests` or `onlyNewChanges`.
- **Long tests are split, not cut:** the planner splits test files that would pass about 400 lines by behaviour, and test
  builders never remove a test to reach a line count.
- **Checks after review fixes:** the final commands run again after every round of review fixes, before the next review.
  If the builders changed nothing, you decide instead of paying for another review. A failure you accept isn't
  fixed again in that session, but a new error in the same command is.
- **A wrong check:** the planner writes each task's check without running it, so it can be mistaken. A builder can
  suggest a corrected command; you see both and decide. Retries also stop as soon as one changes nothing.
- **Plan review rounds:** only blocking findings start another round. Before you see the plan, the planner settles every
  finding that is left, small ones too: it fixes it, asks you, or turns it down with a reason shown at the gate. That last
  revision is not reviewed again. A reviewer that passed isn't asked again in later rounds.
- **Types in tests:** tests are written before the code, so their own check only lints. Once all code is written, the factory
  type-checks them. Errors go straight to the test builder; if it changes nothing useful, the fixer looks at the code, and then you decide.
- **A wrong test:** builders can't edit tests, so a mistake in one would block them. If a builder is out of retries,
  or a final command fails, and the failure names a test file, you can let the test builder check it. Do that only if the
  message points at the test itself. The test builder is told never to weaken a test, and its change is listed
  under "edits outside their task".
- **Sandbox:** Bash runs sandboxed, with network limited to package registries. Outside the worktree it may
  also write uv's cache (`~/.cache/uv`), which every `uv` command needs. It **fails closed**: on a
  machine without sandbox support (native Windows, WSL1, Linux without `bubblewrap` and `socat`) agent calls
  fail with an error instead of running unsandboxed. Opt out explicitly with `sandbox.enabled: false` in `.factory/config.yaml`.
