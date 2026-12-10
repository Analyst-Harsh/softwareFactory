import { configDefaults, defineConfig } from "vitest/config";

// .factory/worktrees holds full copies of this repo during factory runs: don't test those.
export default defineConfig({ test: { exclude: [...configDefaults.exclude, ".factory/**"] } });
