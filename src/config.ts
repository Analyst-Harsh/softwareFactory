import { existsSync, readdirSync, readFileSync } from "node:fs";
import { basename, join } from "node:path";
import { parse as parseYaml } from "yaml";
import { z } from "zod";
import type { AgentDef } from "./types.js";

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
});

const ImplementPhase = z.object({
  id: z.string(),
  type: z.literal("implement"),
  builders: z.array(z.string()).min(1), // allowed task.agent values
  testBuilder: z.string().default("test-builder"), // runs its tasks first; only agent allowed to touch tests
  reviewers: z.array(z.string()).default([]),
  fixer: z.string().default("backend-builder"), // fixes failing tests / review findings
  maxRetries: z.number().int().min(0).default(2),
  parallel: z.boolean().default(false), // run independent, non-overlapping tasks in parallel worktrees
});

export const PhaseSchema = z.discriminatedUnion("type", [
  AgentPhase,
  GatePhase,
  EgmPhase,
  ImplementPhase,
]);

export const WorkflowSchema = z.object({
  name: z.string().optional(),
  description: z.string().optional(),
  budgetUsd: z.number().positive().default(50), // whole-run cap
  commands: z
    .object({
      install: z.string().optional(),
      build: z.string().optional(),
      lint: z.string().optional(),
      test: z.string().optional(),
    })
    .default({}),
  // Paths builders may not modify (test locking). Dirs end with "/", or a regex source in "re:...".
  lockedPaths: z
    .array(z.string())
    .default(["tests/", "test/", "__tests__/", "re:\\.(test|spec)\\.[cm]?[jt]sx?$"]),
  sandbox: z
    .object({
      enabled: z.boolean().default(true),
      allowedDomains: z
        .array(z.string())
        .default(["registry.npmjs.org", "pypi.org", "files.pythonhosted.org", "github.com"]),
    })
    .default({
      enabled: true,
      allowedDomains: ["registry.npmjs.org", "pypi.org", "files.pythonhosted.org", "github.com"],
    }),
  phases: z.array(PhaseSchema).min(1),
});

export type Phase = z.infer<typeof PhaseSchema>;
export type AgentPhaseT = z.infer<typeof AgentPhase>;
export type GatePhaseT = z.infer<typeof GatePhase>;
export type EgmPhaseT = z.infer<typeof EgmPhase>;
export type ImplementPhaseT = z.infer<typeof ImplementPhase>;
export type Workflow = z.infer<typeof WorkflowSchema>;

// ---------- agent frontmatter (.claude/agents/<name>.md) ----------

const AgentFrontmatter = z.object({
  name: z.string().optional(),
  description: z.string().default(""),
  // Claude Code style: comma-separated string, or a YAML list
  tools: z
    .union([z.string(), z.array(z.string())])
    .default([])
    .transform((t) =>
      Array.isArray(t)
        ? t
        : t
            .split(",")
            .map((s) => s.trim())
            .filter(Boolean),
    ),
  model: z.string().optional(),
  maxTurns: z.number().int().positive().optional(),
  budgetUsd: z.number().positive().optional(),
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
  };
}

/** Load all agents from <root>/.claude/agents/*.md, keyed by name. */
export function loadAgents(root: string): Map<string, AgentDef> {
  const dir = join(root, ".claude", "agents");
  const agents = new Map<string, AgentDef>();
  if (!existsSync(dir)) return agents;
  for (const f of readdirSync(dir).filter((f) => f.endsWith(".md"))) {
    const def = parseAgentFile(readFileSync(join(dir, f), "utf8"), basename(f, ".md"));
    agents.set(def.name, def);
  }
  return agents;
}

export function workflowPath(root: string, name: string): string {
  return join(root, ".factory", "workflows", `${name}.yaml`);
}

/** Load and validate a workflow; also checks every referenced agent exists. */
export function loadWorkflow(root: string, name: string, agents: Map<string, AgentDef>): Workflow {
  const path = workflowPath(root, name);
  if (!existsSync(path)) throw new Error(`Workflow not found: ${path} (run \`factory init\`)`);
  const wf = WorkflowSchema.parse(parseYaml(readFileSync(path, "utf8")));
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
