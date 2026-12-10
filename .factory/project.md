## Stack
- Language: TypeScript, strict, ESM (`"type": "module"`, NodeNext resolution, target ES2023, `jsx: react-jsx`). Imports use `.js` extensions. (tsconfig.json)
- Runtime: Node >= 22 (package.json `engines`; tsup target node22).
- Package manager: npm (assumed; no lockfile seen at repo root). `node_modules/` is present locally.
- Key deps: `@anthropic-ai/claude-agent-sdk` (agent runtime), `commander` (CLI), `ink` + `@inkjs/ui` + `react` 19 (TUI dashboard), `zod` 4 (schemas), `yaml`, `chalk`, `ora`, `marked`/`marked-terminal`.
- Dev tooling: `tsup` (bundle), `tsx` (dev run), `vitest` (tests), `@biomejs/biome` (lint and format), `typescript`.
- Purpose: a multi-agent "software factory". A workflow YAML drives agents defined as Markdown files. Each run works in an isolated git worktree and branch.

## Layout
- `src/`: all application code (see Key modules).
- `src/ui/`: the three human-I/O front ends. `InkIO.tsx` is the Ink TUI with `Dashboard.tsx`, `GatePanel.tsx` and `QuestionPanel.tsx`. `PlainIO.ts` is plain output, `AnswersIO.ts` is for unattended runs from an answers YAML, and `gui.ts` with `guiPage.ts` is a browser GUI. Also `model.ts`, `theme.ts`, `files.ts` and `index.ts` (the `createIO` factory).
- `test/`: vitest suites `engine.test.ts`, `runtime.test.ts` and `ui.test.ts`.
- `templates/`: what `factory init` copies into a target repo. It holds `.claude/agents/*.md` (12 agents), `.factory/workflows/{feature,bugfix,refactor}.yaml` and `CLAUDE.md`. It is published via package.json `files`.
- `.claude/agents/`, `.factory/workflows/`: the repo's own installed copy of the templates (untracked in git).
- `docs/`: `PLAN.md` (design) and `CONTRACTS.md`.
- `dist/`: build output (gitignored, not present).
- `CLAUDE.md`: project rules for agents. It is still the unfilled template with `<placeholders>`.

## Key modules
- `src/cli.ts`: commander entry point. Commands are `init`, `run`, `resume`, `status` and more (I read up to line 150 and did not see the rest). It picks the IO mode (`ink`, `plain` or `answers`) and prints the run summary.
- `src/engine.ts`: the workflow executor.
  - `startRun` and `resumeRun` create the worktree and branch `factory/<id>`, then `execute` runs the phases.
  - Phase types are `agent`, `gate`, `egm` (Elephant-Goldfish plan and review loop) and `implement` (test-builder first, then builders, reviewers and a fixer, with retries).
  - A `Paused` error is thrown at safe points and turned into a resumable run.
- `src/config.ts`: zod schemas for workflows (`WorkflowSchema`, `PhaseSchema`) and agent frontmatter. It also has `loadAgents`, `loadWorkflow`, `referencedAgents` and `isLockedPath` (test locking).
- `src/agent.ts`: wraps the SDK `query()` as `runAgent`. It handles `canUseTool` and hooks, `AskUserQuestion` rounds, locked-path write denial, the sandbox, and cost tracking. `setQueryImpl` is a test seam that injects a fake SDK stream.
- `src/state.ts`: run state persisted under `.factory/runs/<id>/` (state, events, artifacts). It has `saveState`, `loadState`, `listRuns`, `appendEvent` and `writeArtifact`.
- `src/git.ts`: git and worktree helpers (`repoRootOf`, `addWorktree`, `commitAll`, `mergeBranch`, `resetHard`, `changedFiles`, `isDirty`).
- `src/init.ts`: `initProject`. It installs templates, runs the codebase-mapper, and fills `.factory/project.md` and the commands.
- `src/prompts.ts`: prompt builders for each phase.
- `src/types.ts`: shared types (`RunState`, `AgentDef`, `FactoryEvent`, `HumanIO`, `PlanOutput`, `Task`, `Finding`, `Verdict`).
- `src/ui/index.ts`: `createIO` and `startGui`.

## Entry points
- Binary `factory` → `dist/cli.js` (built from `src/cli.ts`). Dev run: `npm run dev -- <args>` (tsx).
- CLI commands (from `src/cli.ts`):
  - `factory init [--yes] [--plain]`
  - `factory run <requirement...> [-w feature|bugfix|refactor] [--plain] [--answers file]`
  - `factory resume [id]`
  - `factory status [id]`
- No server or background jobs beyond the optional local GUI in `src/ui/gui.ts`.

## Data
- No database, ORM or migrations.
- State is file-based: `.factory/runs/<id>/` plus git worktrees in `.factory/worktrees/<id>`.
- External service: the Anthropic API via the Claude Agent SDK. Auth comes from the SDK/Claude Code environment; I did not detect specific env var names.
- The sandbox network allowlist defaults to registry.npmjs.org, pypi.org, files.pythonhosted.org and github.com.

## Conventions
- Naming: camelCase functions, PascalCase types and components, files in camelCase (`guiPage.ts`) or PascalCase for React components (`Dashboard.tsx`).
- Format and lint: Biome (`biome.json`) with 2-space indent, line width 100, double quotes and trailing commas. Formatting is enforced by the linter, so don't hand-format.
- Style: small functional modules with dependency injection. Engine deps are `{ runAgent, io }`, which makes them easy to fake in tests. Config is validated with zod at load time. Markdown artifacts and agent definitions are plain files.
- Errors: plain `throw new Error(msg)` with actionable messages. The CLI sets `process.exitCode = 1` on a failed run. Control-flow exceptions use small classes such as `Paused`.
- Logging: structured `FactoryEvent`s via `emit` and `io.notify`, appended to the run's events log. There is no logger library.
- Agents and workflows are data-driven (Markdown frontmatter and YAML). Change behaviour there, not in code.
- Project rules in CLAUDE.md: tests live in `tests/` and only the test builder edits them. That conflicts with the actual `test/` directory, so fix the template when filling it in.

## Tests
- Framework: vitest. Files are `test/*.test.ts`, covering the engine, runtime pieces (agent, git, state, config) and the UI.
- Mocks: the SDK is faked with `setQueryImpl`. Real temp git repos are created with `mkdtempSync(tmpdir())`. `RunAgent` and `HumanIO` are stubbed objects.
- Coverage impression: moderate. There are three suites with broad coverage of the core engine. I found no coverage config.

## Commands
- install: `npm install` (package.json). `npm ci` only works if a lockfile exists, and I did not find one at the root.
- build: `npm run build` (package.json scripts.build, which runs `tsup`)
- lint: `npm run lint` (package.json scripts.lint, which runs `biome check src test`)
- typecheck: `npm run typecheck` (`tsc --noEmit`)
- test: `npm test` (package.json scripts.test, which runs `vitest run`)
- dev: `npm run dev -- <args>` (`tsx src/cli.ts`)
- CI: none found. There is no `.github/workflows`, Makefile or Dockerfile, so the commands above come from package.json only.

## Risks / gotchas
- There is no CI config, so nothing enforces the commands. Run lint, typecheck, build and test locally.
- `CLAUDE.md` is still the template with placeholders. `.factory/project.md` is not yet written (this map is meant to feed it).
- Dependency versions in package.json are very new (for example typescript ^7, vitest ^5, ink ^8, chalk ^6). If install fails, check version availability.
- `lockedPaths` (`tests/`, `test/`, `__tests__/` and `*.test|spec.[cm]?[jt]sx?`) block builders from editing tests, and the engine fails any task whose diff touches them. Only the test-builder may edit tests.
- Runs create git worktrees and branches (`factory/<id>`) under `.factory/worktrees/`. The repo needs at least one commit. Uncommitted changes are excluded from runs.
- The cost cap is `budgetUsd` per workflow (default 50) and per agent in its frontmatter. Session cost accounting is in-memory, so the first resume after a process restart can over-count (noted in `src/agent.ts`).
- `parallel: true` in the implement phase is marked experimental.
- `templates/` and the root `.claude/` and `.factory/` are duplicates. Keep them in sync when editing agents or workflows.
- `.claude/`, `.factory/` and `CLAUDE.md` are untracked in git at the moment.
- `node_modules` contains packages like `express` and `cors` that are not in package.json's direct dependencies. They are most likely transitive dependencies of the SDK or MCP libraries; I did not verify this.
- Env var names: none detected in the files I read.