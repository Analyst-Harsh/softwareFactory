# Project rules

> softwareFactory agents (planner, builders, reviewers) read this file on every run, as does Claude Code.
> Keep it short and true. Replace the placeholders below with your project's real conventions.

## Stack
- Language / runtime: <e.g. TypeScript on Node 22>
- Framework: <e.g. Express, Next.js, FastAPI>
- Package manager: <e.g. npm, pnpm, uv>

## Commands
- Install: `<npm ci>`
- Build: `<npm run build>`
- Lint: `<npm run lint>`
- Test: `<npm test>`

## Coding conventions
- <Naming: e.g. camelCase functions, PascalCase types, kebab-case files>
- <Error handling: e.g. throw typed errors, map to HTTP status in one middleware>
- <Logging: e.g. use src/lib/logger.ts, never console.log in app code>
- <Formatting is enforced by the linter; do not hand-format>

## Rules
- Never commit secrets. Read them from environment variables; list new names in `.env.example`.
- Keep changes small and focused on the task. No drive-by refactors.
- Reuse existing helpers before adding new code or dependencies.
- Tests live in `tests/`. Only the test builder edits them.
- Validate all input at trust boundaries (HTTP, CLI args, files, external APIs).

See `.factory/project.md` for the project map (stack, layout, commands).
