import { existsSync, readdirSync, readFileSync } from "node:fs";
import { basename, join } from "node:path";
import { fileURLToPath } from "node:url";
import { parse as parseYaml } from "yaml";
import { z } from "zod";
import type { AgentDef } from "./types.js";

/**
 * The package root. It is laid out like a project: .claude/agents, .claude/guardrails.json and
 * .factory/workflows hold the built-ins, and a project file at the same path replaces one by name.
 */
export const PKG = fileURLToPath(new URL("..", import.meta.url));

// ---------- workflow schema (.factory/workflows/<name>.yaml) ----------

const AgentPhase = z.object({
  id: z.string(),
  type: z.literal("agent"),
  agent: z.string(),
  output: z.string(), // artifact name, e.g. "requirements.md"
  inputs: z.array(z.string()).default([]), // earlier artifacts fed into the prompt
  interactive: z.boolean().default(false), // may ask the user questions (AskUserQuestion)
  maxQuestionRounds: z.number().int().positive().default(3),
});

const GatePhase = z.object({
  id: z.string(),
  type: z.literal("gate"),
  show: z.string(), // artifact name to approve
  title: z.string().optional(),
});

const EgmPhase = z.object({
  id: z.string(),
  type: z.literal("egm"),
  elephant: z.string(), // planner agent, long-lived session
  goldfish: z.array(z.string()).min(1), // reviewer agents, fresh context each round
  inputs: z.array(z.string()).default(["requirements.md", "overview.md"]),
  output: z.string().default("plan.md"), // also writes tasks.json next to it
  maxRounds: z.number().int().positive().default(3),
  note: z.string().optional(), // what the planner must know about this workflow
});

const ImplementPhase = z.object({
  id: z.string(),
  type: z.literal("implement"),
  builders: z.array(z.string()).min(1), // allowed task.agent values
  testBuilder: z.string().default("test-builder"), // may touch tests unless its agent file sets canEditTests (the agent file wins)
  reviewers: z.array(z.string()).default([]),
  fixer: z.string().default("backend-builder"), // fixes failing tests + review findings in files no task owns
  maxRetries: z.number().int().min(0).default(2),
  parallel: z.boolean().default(true), // run independent, non-overlapping tasks in parallel worktrees (false = one at a time)
});

/** Test files in common layouts: test folders, JS/TS *.test|spec.*, Go *_test.go, Python test_*.py / *_test.py. */
export const DEFAULT_LOCKED_PATHS = [
  "tests/",
  "test/",
  "__tests__/",
  "re:\\.(test|spec)\\.[cm]?[jt]sx?$",
  "re:_test\\.go$",
  "re:(^|/)test_[^/]+\\.py$",
  "re:_test\\.py$",
];

/** Written by package managers: long, and nobody reviews them line by line. */
export const LOCK_FILE =
  /(^|\/)(package-lock\.json|npm-shrinkwrap\.json|pnpm-lock\.yaml|yarn\.lock|bun\.lockb?|deno\.lock|uv\.lock|poetry\.lock|pdm\.lock|Pipfile\.lock|Cargo\.lock|Gemfile\.lock|composer\.lock|mix\.lock|go\.sum)$/;

/** .claude/guardrails.json: Claude settings (deny rules + sandbox) applied to every factory agent. */
export interface Guardrails {
  permissions: { deny: string[] };
  sandbox: { enabled: boolean; failIfUnavailable: boolean; network: { allowedDomains: string[] } };
}
export const GUARDRAILS_PATH = join(PKG, ".claude", "guardrails.json");
export const loadGuardrails = (): Guardrails => JSON.parse(readFileSync(GUARDRAILS_PATH, "utf8"));

/** "Bash(git push:*)" deny rules → ["git push"], for the hook that also looks inside `bash -c`. */
export const blockedCommands = (deny: string[]): string[] =>
  deny.flatMap((r) => r.match(/^Bash\((.+?)(?::\*)?\)$/)?.[1] ?? []);

export const PhaseSchema = z.discriminatedUnion("type", [
  AgentPhase,
  GatePhase,
  EgmPhase,
  ImplementPhase,
]);

const CommandsSchema = z.object({
  install: z.string().optional(),
  build: z.string().optional(),
  lint: z.string().optional(),
  test: z.string().optional(),
});

/** Commands for one part of the repo. "{files}" is replaced with paths from the repo root. */
const ChecksSchema = z.strictObject({
  paths: z.string(), // the part's folder, e.g. "web/"
  lint: z.string().optional(),
  types: z.string().optional(),
  test: z.string().optional(),
});
export type Checks = Record<string, z.infer<typeof ChecksSchema>>;

export const WorkflowSchema = z.object({
  name: z.string().optional(),
  description: z.string().optional(),
  budgetUsd: z.number().positive().default(50), // whole-run cap
  phases: z.array(PhaseSchema).min(1),
});

/** .factory/config.yaml: the project's settings, shared by every workflow. All optional. */
export const SettingsSchema = z.object({
  budgetUsd: z.number().positive().optional(), // beats the workflow's budget
  maxParallel: z.number().int().positive().default(2), // the most tasks that build in parallel at once
  commands: CommandsSchema.default({}), // pinned commands; the planner fills in the rest
  checks: z.record(z.string(), ChecksSchema).default({}), // how to check single files, per part of the repo
  // Paths builders may not modify (test locking). Dirs end with "/", or a regex source in "re:...".
  lockedPaths: z.array(z.string()).default(DEFAULT_LOCKED_PATHS),
  // Sandbox switch and network list; the default list comes from .claude/guardrails.json.
  sandbox: z
    .object({
      enabled: z.boolean().default(true),
      allowedDomains: z
        .array(z.string())
        .default(() => loadGuardrails().sandbox.network.allowedDomains),
    })
    .default(() => ({
      enabled: true,
      allowedDomains: loadGuardrails().sandbox.network.allowedDomains,
    })),
});

export type Phase = z.infer<typeof PhaseSchema>;
export type AgentPhaseT = z.infer<typeof AgentPhase>;
export type GatePhaseT = z.infer<typeof GatePhase>;
export type EgmPhaseT = z.infer<typeof EgmPhase>;
export type ImplementPhaseT = z.infer<typeof ImplementPhase>;
export type Settings = z.infer<typeof SettingsSchema>;
/** A workflow file merged with the project's settings. */
export type Workflow = z.infer<typeof WorkflowSchema> & Omit<Settings, "budgetUsd">;

// ---------- agent frontmatter (.claude/agents/<name>.md) ----------

const AgentFrontmatter = z.object({
  name: z.string().optional(),
  description: z.string().default(""),
  // Claude Code style: comma-separated string, or a YAML list. No `tools:` line = all tools.
  tools: z
    .union([z.string(), z.array(z.string())])
    .optional()
    .transform((t) =>
      t === undefined || Array.isArray(t)
        ? t
        : t
            .split(",")
            .map((s) => s.trim())
            .filter(Boolean),
    ),
  model: z.string().optional(),
  maxTurns: z.number().int().positive().optional(),
  budgetUsd: z.number().positive().optional(),
  canEditTests: z.boolean().optional(),
  skipTests: z.boolean().optional(),
  onlyNewChanges: z.boolean().optional(),
});

/** Split "---\nyaml\n---\nbody" frontmatter. */
export function parseAgentFile(text: string, fallbackName: string): AgentDef {
  const m = text.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/);
  const fm = AgentFrontmatter.parse(m ? (parseYaml(m[1]) ?? {}) : {});
  return {
    name: fm.name ?? fallbackName,
    description: fm.description,
    prompt: (m ? m[2] : text).trim(),
    tools: fm.tools,
    model: fm.model === "inherit" ? undefined : fm.model,
    maxTurns: fm.maxTurns,
    budgetUsd: fm.budgetUsd,
    canEditTests: fm.canEditTests,
    skipTests: fm.skipTests,
    onlyNewChanges: fm.onlyNewChanges,
  };
}

/** Built-in agents, then <root>/.claude/agents/*.md on top (same name: the repo's wins). */
export function loadAgents(root: string): Map<string, AgentDef> {
  const agents = new Map<string, AgentDef>();
  for (const dir of [join(PKG, ".claude", "agents"), join(root, ".claude", "agents")]) {
    if (!existsSync(dir)) continue;
    for (const f of readdirSync(dir).filter((f) => f.endsWith(".md"))) {
      const def = parseAgentFile(readFileSync(join(dir, f), "utf8"), basename(f, ".md"));
      agents.set(def.name, def);
    }
  }
  return agents;
}

/** The repo's .factory/workflows/<name>.yaml, else the built-in one. */
export function workflowPath(root: string, name: string): string {
  const own = join(root, ".factory", "workflows", `${name}.yaml`);
  return existsSync(own) ? own : join(PKG, ".factory", "workflows", `${name}.yaml`);
}

// ---------- optional repo config (.factory/config.yaml) ----------

export const configPath = (root: string) => join(root, ".factory", "config.yaml");

export const loadSettings = (root: string): Settings => {
  const path = configPath(root);
  return SettingsSchema.parse(
    existsSync(path) ? (parseYaml(readFileSync(path, "utf8")) ?? {}) : {},
  );
};

const MOVED = ["commands", "lockedPaths", "sandbox"];
const warned = new Set<string>();

/** Load and validate a workflow; also checks every referenced agent exists. */
export function loadWorkflow(root: string, name: string, agents: Map<string, AgentDef>): Workflow {
  const path = workflowPath(root, name);
  if (!existsSync(path)) throw new Error(`Workflow not found: ${name} (no ${path})`);
  const raw = parseYaml(readFileSync(path, "utf8")) ?? {};
  const moved = MOVED.filter((k) => k in raw);
  if (moved.length && !warned.has(path)) {
    warned.add(path);
    process.stderr.write(
      `warning: ${path}: ${moved.join(", ")} moved to .factory/config.yaml; ignored here\n`,
    );
  }
  const { budgetUsd, ...settings } = loadSettings(root);
  const file = WorkflowSchema.parse(raw);
  const wf: Workflow = { ...file, ...settings, budgetUsd: budgetUsd ?? file.budgetUsd };
  const missing = referencedAgents(wf).filter((a) => !agents.has(a));
  if (missing.length)
    throw new Error(`Workflow "${name}" references unknown agents: ${missing.join(", ")}`);
  return wf;
}

export function referencedAgents(wf: Workflow): string[] {
  const names = wf.phases.flatMap((p) => {
    switch (p.type) {
      case "agent":
        return [p.agent];
      case "egm":
        return [p.elephant, ...p.goldfish];
      case "implement":
        return [...p.builders, p.testBuilder, p.fixer, ...p.reviewers];
      default:
        return [];
    }
  });
  return [...new Set(names)];
}

/** Test locking: is this repo-relative path protected from builders? */
export function isLockedPath(relPath: string, lockedPaths: string[]): boolean {
  const p = relPath.replace(/\\/g, "/").replace(/^\.\//, "");
  return lockedPaths.some((rule) =>
    rule.startsWith("re:")
      ? new RegExp(rule.slice(3)).test(p)
      : rule.endsWith("/")
        ? p.startsWith(rule) || p.includes(`/${rule}`)
        : p === rule,
  );
}
