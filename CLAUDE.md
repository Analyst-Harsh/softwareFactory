# softwareFactory: rules for working on this repo

A TypeScript CLI (`factory`) that runs Claude Agent SDK agents through a dev workflow:
clarify → overview → plan (Elephant-Goldfish) → build in git worktrees → the user merges.

## Stack
- TypeScript (ESM) on Node ≥ 22, Claude Agent SDK, Ink for the dashboard, zod + yaml for config.
- pnpm via corepack (`corepack enable` once). Never use npm here: it would create a package-lock.json.

## Commands
- Install: `pnpm install`
- Build: `pnpm build` (tsup → dist/cli.js)
- Lint: `pnpm lint` (Biome; `npx biome check --write src test` fixes formatting)
- Test: `pnpm test` (vitest). Typecheck: `pnpm typecheck`
- Run from source: `pnpm dev run "..."`

## Layout
- This repo is laid out like a project that uses the factory: the built-ins sit where a project's overrides would.
  - `.claude/agents/*.md`: built-in agents (published).
  - `.claude/guardrails.json`: deny rules + sandbox for every factory agent (published).
  - `.claude/settings.json`: the same deny rules for sessions in this repo (not published; a test keeps the lists equal).
  - `.factory/workflows/*.yaml`: built-in workflows (published). They hold phases and budget only.
- `src/engine.ts` is the orchestrator, `src/agent.ts` the only place that calls the SDK, and `src/config.ts` does all loading.
- Settings for a project live only in its `.factory/config.yaml` (`SettingsSchema`).

## Rules
- Keep it lean: delete before adding, no new dependencies or files unless needed.
- Let agents decide what they can work out (like a project's commands). Keep safety deterministic in code:
  test locking, guardrails, the scrubbed env, the sandbox, budgets, worktrees.
- Tests never call the real SDK: use `setQueryImpl` or a fake `runAgent`, and real git in temp folders.
- Update README.md, docs/GUIDE.md and docs/WALKTHROUGH.md when behaviour or layout changes.
- No commits unless the user asks.
