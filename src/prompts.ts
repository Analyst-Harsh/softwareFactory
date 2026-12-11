import { readArtifact } from "./state.js";
import type { Commands, Finding, PlanOutput, RunState, Task } from "./types.js";

// ---------- JSON schemas for structured output (mirror src/types.ts) ----------

const str = { type: "string" } as const;
const strArr = { type: "array", items: str } as const;

export const DOC_SCHEMA = {
  type: "object",
  properties: { summary: str, body: str },
  required: ["summary", "body"],
  additionalProperties: false,
};

const TASK_SCHEMA = {
  type: "object",
  properties: {
    id: str,
    title: str,
    agent: str,
    deps: strArr,
    files: strArr,
    description: str,
    interfaces: str,
    check: str,
    acceptance: strArr,
  },
  required: ["id", "title", "agent", "deps", "files", "description", "acceptance"],
  additionalProperties: false,
};

export const PLAN_SCHEMA = {
  type: "object",
  properties: {
    summary: str,
    body: str,
    tasks: { type: "array", items: TASK_SCHEMA },
    declined: {
      type: "array",
      items: {
        type: "object",
        properties: { issue: str, reason: str },
        required: ["issue", "reason"],
        additionalProperties: false,
      },
    },
    commands: {
      type: "object",
      properties: { install: str, build: str, lint: str, test: str },
      additionalProperties: false,
    },
  },
  required: ["summary", "body", "tasks", "declined", "commands"],
  additionalProperties: false,
};

export const VERDICT_SCHEMA = {
  type: "object",
  properties: {
    verdict: { type: "string", enum: ["pass", "changes"] },
    findings: {
      type: "array",
      items: {
        type: "object",
        properties: {
          severity: { type: "string", enum: ["P0", "P1", "P2", "P3"] },
          issue: str,
          file: str,
          fix: str,
        },
        required: ["severity", "issue"],
        additionalProperties: false,
      },
    },
  },
  required: ["verdict", "findings"],
  additionalProperties: false,
};

// ---------- shared sections ----------

function context(state: RunState, inputs: string[] = []): string {
  const parts = [`# Requirement\n${state.requirement}`];
  for (const name of inputs) {
    const text = readArtifact(state, name);
    if (text !== undefined) parts.push(`# ${name}\n${text}`);
  }
  return parts.join("\n\n");
}

const DOC_OUTPUT = `Return structured output: "summary" (5-10 short lines for the approval screen) and "body" (the complete markdown document). Do not write the document to disk yourself.`;

const VERDICT_OUTPUT = `Return structured output: "verdict" ("pass" or "changes") and "findings" [{severity, issue, file?, fix?}].
Severity: P0 = broken/unsafe, P1 = must fix before shipping, P2 = should fix, P3 = nit. Only P0/P1 block, so be precise: no P0/P1 for style or taste.`;

const findingLines = (fs: (Finding & { agent?: string })[]) =>
  fs
    .map(
      (f) =>
        `- ${f.severity}${f.agent ? ` ${f.agent}` : ""}: ${f.issue}${f.file ? ` (${f.file})` : ""}${f.fix ? ` — fix: ${f.fix}` : ""}`,
    )
    .join("\n");

// ---------- document phases ----------

export function docPrompt(state: RunState, output: string, inputs: string[]): string {
  return `${context(state, inputs)}\n\n# Your job\nWrite ${output} for this requirement.\n${DOC_OUTPUT}`;
}

export function revisePrompt(notes: string): string {
  return `The user requested changes:\n\n${notes}\n\nProduce the full revised document (not a diff). ${DOC_OUTPUT}`;
}

// ---------- Elephant-Goldfish ----------

const PLAN_OUTPUT = `Return structured output: "summary" (5-10 lines), "body" (full plan markdown), "tasks" (ordered build tasks: id, title, agent, deps, files, description, interfaces?, check?, acceptance[]; the scaffold task first; acceptance tests by the test builder before the code that satisfies them), "declined" (review findings you deliberately did not apply, each with a reason; [] if none) and "commands" (install/build/lint/test: for an existing repo what its CI and manifests actually run, checking CI config first; for a new project what the scaffold will set up; omit a key the project has no step for).
Give each task a "check": one cheap shell command scoped to that task's files or package, which the factory runs after the task (e.g. \`pnpm --filter api build\`, \`eslint src/auth/*.ts\`, \`go build ./auth/...\`, \`pytest tests/test_auth.py\`). A test-builder task's check must not depend on code from later tasks: it may compile or collect the tests (e.g. \`tsc --noEmit -p test\`, \`pytest --collect-only tests/test_auth.py\`) but must not require them to pass. The "commands" run once at the end of the build; in big repos and monorepos choose ones that stay scoped and affordable (affected packages, not the whole world).`;

export function planPrompt(state: RunState, inputs: string[], pinned: Commands = {}): string {
  const cmds = Object.entries(pinned).filter(([, v]) => v);
  const pin = cmds.length
    ? `\n\n# Pinned commands (.factory/config.yaml)\nThese are fixed and are how this project runs its tools here:\n${cmds.map(([k, v]) => `- ${k}: \`${v}\``).join("\n")}\nWrite every task's "check" the same way (same runner and prefix, e.g. \`corepack pnpm …\` if the commands use it).`
    : "";
  return `${context(state, inputs)}\n\n# Your job\nWrite the implementation plan and split it into small tasks a fresh builder can do from its task card alone.\n${PLAN_OUTPUT}${pin}`;
}

export function planFixPrompt(findings: (Finding & { agent?: string })[]): string {
  return `Independent reviewers raised these blocking findings:\n${findingLines(findings)}\n\nFix each one in the plan, or decline it with a reason in "declined". Produce the full revised plan.\n${PLAN_OUTPUT}`;
}

export function planNotesPrompt(notes: string): string {
  return `The user requested changes to the plan:\n\n${notes}\n\nProduce the full revised plan.\n${PLAN_OUTPUT}`;
}

export function planEditPrompt(edited: string): string {
  return `The user edited the plan directly at the approval gate. The text below is the new source of truth. Regenerate the tasks (each with its check) and the commands to match it. Keep the user's text unless consistency requires a change, and mention any change in "summary". Produce the full plan.\n\n# Edited plan\n${edited}\n\n${PLAN_OUTPUT}`;
}

export function planReviewPrompt(state: RunState, inputs: string[], plan: PlanOutput): string {
  const declined = plan.declined.length
    ? `# Declined findings\nThese were deliberately declined with reasons — don't re-raise unless you believe the reason is wrong, then mark P0/P1 and explain.\n${plan.declined.map((d) => `- ${d.issue} — reason: ${d.reason}`).join("\n")}`
    : "";
  return `${context(state, inputs)}\n\n# Plan\n${plan.body}\n\n# Tasks\n${JSON.stringify(plan.tasks, null, 2)}\n\n${declined}\n\n# Your job\nReview the plan and tasks against the requirement. You have no history with this plan: judge only what is written.\n${VERDICT_OUTPUT}`;
}

// ---------- build ----------

/** Goldfish task card: the builder sees only its task, never the full plan. */
export function taskCard(
  task: Task,
  planSummary: string,
  commands: Commands,
  isTestBuilder = false,
): string {
  const tests = isTestBuilder
    ? "- You own the tests: write them in the project's test locations; builders cannot change them later."
    : "- Do not modify locked test paths; if a test seems wrong, say so in your final text instead of editing it.";
  const cmds = Object.entries(commands)
    .filter(([, v]) => v)
    .map(([k, v]) => `- ${k}: \`${v}\``)
    .join("\n");
  const check = task.check
    ? `Verify your work only with: \`${task.check}\``
    : "No check command: verify by reading your change.";
  return `# Task card\n\`\`\`json\n${JSON.stringify(task, null, 2)}\n\`\`\`\n\n# Plan summary\n${planSummary}\n\n# Check\n${check}\n\n# Project commands (run by the factory once at the end; do not run them yourself)\n${cmds || "(none configured)"}\n\n# Rules\n- Do only this task; stay within its files where possible.\n- Do not run the full build, lint or test suite.\n${tests}\n- Do not commit, merge or push; the factory commits for you.\n- Finish with a short summary of what you changed.`;
}

export function retryPrompt(failure: string, isTestBuilder = false, taskId?: string): string {
  const task = taskId ? `Task "id": "${taskId}"\n\n` : "";
  return `${task}Your change did not pass the factory checks:\n\n${failure}\n\nFix it.${isTestBuilder ? "" : " Do not modify locked test paths."}`;
}

export function commandFixPrompt(name: string, cmd: string, output: string): string {
  return `\`${name}\` (\`${cmd}\`) fails on this branch:\n\n${output}\n\nFix the code so it passes, and rerun only that command to verify. Do not modify locked test paths; if a test seems wrong, say so in your final text instead of editing it.`;
}

export function codeReviewPrompt(state: RunState, diff: string): string {
  return `${context(state, ["plan.md"])}\n\n# Diff under review\n\`\`\`diff\n${diff}\n\`\`\`\n\n# Your job\nReview this change for correctness and the concerns of your role.\n${VERDICT_OUTPUT}`;
}

export function reviewFixPrompt(findings: (Finding & { agent?: string })[]): string {
  return `Code reviewers raised these blocking findings:\n${findingLines(findings)}\n\nFix them. Do not modify locked test paths; if a finding is wrong, say why in your final text.`;
}
