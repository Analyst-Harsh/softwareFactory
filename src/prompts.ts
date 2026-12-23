import type { Checks } from "./config.js";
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
    typeCheck: str,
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
    branch: str,
    // For revisions only. Here from the first call, because a changed schema throws away the prompt cache.
    edits: {
      type: "array",
      items: {
        type: "object",
        properties: { task: str, field: str, old: str, new: str },
        required: ["field", "old", "new"],
        additionalProperties: false,
      },
    },
    removeTasks: strArr,
  },
  required: ["summary", "body", "tasks", "declined", "commands", "branch"],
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
Severity: P0 = broken/unsafe, P1 = must fix before shipping, P2 = should fix, P3 = nit. Only P0/P1 block, so be precise: no P0/P1 for style or taste. "file" is one repo-relative path and nothing else; put line numbers in "issue".
Never predict what a linter, type checker or test will report: such a finding is P0/P1 only if you ran the command, and "issue" must quote the command and its output. If you can't run it, make it P3.`;

/** The project's own check commands, so nobody has to invent one. */
function checksText(checks: Checks): string {
  const parts = Object.entries(checks);
  if (!parts.length) return "";
  const lines = parts.flatMap(([name, { paths, ...cmds }]) => [
    `- ${name} (${paths})`,
    ...Object.entries(cmds).map(([kind, cmd]) => `  - ${kind}: \`${cmd}\``),
  ]);
  return `\n\n# Check commands (.factory/config.yaml)\nThese are known to work. Run them from the repo root, replacing {files} with paths from the repo root:\n${lines.join("\n")}`;
}

const findingLines = (fs: (Finding & { agent?: string })[]) =>
  fs
    .map(
      (f) =>
        `- ${f.severity}${f.agent ? ` ${f.agent}` : ""}: ${f.issue}${f.file ? ` (${f.file})` : ""}${f.fix ? ` — fix: ${f.fix}` : ""}`,
    )
    .join("\n");

// ---------- document phases ----------

export function docPrompt(state: RunState, output: string, inputs: string[]): string {
  return `${context(state, inputs)}\n\n# Your job\nWrite ${output} for this requirement.${limitText(output) && ` Keep it to ${limitText(output)}.`}\n${DOC_OUTPUT}`;
}

export function revisePrompt(notes: string): string {
  return `The user requested changes:\n\n${notes}\n\nProduce the full revised document (not a diff). ${DOC_OUTPUT}`;
}

// ---------- Elephant-Goldfish ----------

/** Every plan has these headings, in this order, so the user always finds things in the same place. */
export const PLAN_SECTIONS = [
  "In short",
  "How it fits together",
  "Choices made for you",
  "Steps",
  "What changes",
  "Risks",
  "Not included",
  "Technical details",
];

/** The most a document may run to, so the user can read it before approving. Other documents have no limit. */
const LIMITS: Record<string, { lines: number; words: number }> = {
  "requirements.md": { lines: 100, words: 1200 },
  "overview.md": { lines: 70, words: 700 },
  "plan.md": { lines: 100, words: 1000 },
};

/** What an agent is asked for: a fifth less than the limit, because it can't count its words and runs over. */
export const limitText = (doc: string) => {
  const l = LIMITS[doc];
  return l
    ? `at most ${l.lines * 0.8} lines and ${l.words * 0.8} words, tables and diagram included`
    : "";
};

/** Too long by more than 10%? A small overrun is not worth paying for a rewrite. */
export function lengthProblems(doc: string, body: string): string[] {
  const l = LIMITS[doc];
  if (!l) return [];
  const lines = body.trimEnd().split("\n").length;
  const words = body.split(/\s+/).filter(Boolean).length;
  if (lines <= l.lines * 1.1 && words <= l.words * 1.1) return [];
  return [
    `too long: ${lines} lines and ${words} words; the limit is ${l.lines} lines and ${l.words} words, so aim for ${limitText(doc)}`,
  ];
}

export function shortenPrompt(problems: string[]): string {
  return `The document is ${problems.join("; ")}. Return the full document again within the limit. Cut repetition, detail that later steps work out anyway, and minor risks. Keep every decision.\n${DOC_OUTPUT}`;
}

/** What a plan's markdown lacks against the fixed format; [] if it follows it. */
export function planFormatProblems(body: string): string[] {
  const at = PLAN_SECTIONS.map((s) => body.search(new RegExp(`^## ${s}\\s*$`, "im")));
  const problems = PLAN_SECTIONS.filter((_, i) => at[i] < 0).map((s) => `missing section "${s}"`);
  if (!problems.length && at.some((pos, i) => i > 0 && pos < at[i - 1]))
    problems.push("sections are out of order");
  if (!/^```mermaid\s*$/m.test(body)) problems.push("no ```mermaid architecture diagram");
  return [...problems, ...lengthProblems("plan.md", body)];
}

export function planFormatPrompt(problems: string[]): string {
  return `The plan does not follow the fixed format:\n${problems.map((p) => `- ${p}`).join("\n")}\n\nReturn "summary" and the full corrected "body". The tasks, declined findings, commands and branch stay as they are, so leave those empty ([], [], {} and "") and keep every decision; if it is too long, shorten the wording and leave detail to the task cards.\n\n${PLAN_FORMAT}`;
}

const PLAN_FORMAT = `The user reads "body" to decide whether to approve, and may not know this code. Use exactly these "## " headings, in this order. Everything before "Technical details" is in plain English: short sentences, everyday words, no function names, and any needed technical term explained in a few words. Write "None." in a section with nothing to say. The whole body is ${limitText("plan.md")}.
## In short — what we are building and why, in 3-5 sentences, then what the user will have when it is done.
## How it fits together — one \`\`\`mermaid flowchart of the parts involved, at most about 10 boxes, with "NEW" or "CHANGED" in the label of each part this plan touches. Quote every label, e.g. A["Order form - NEW"]. Connect every box; leave out docs, settings and lock files. Then 1-3 sentences explaining it.
## Choices made for you — start with "Approving the plan accepts these. To change one, request changes." Then at most 5 bullets: what you chose and why, in one or two sentences, with the user's own answers marked "(you chose this)". Only settled choices that change what the user gets; never a question. Leave out details only a developer would notice.
## Steps — a table: task id, what it does in plain words, how it is checked.
## What changes — a table: file, new / changed / deleted, what it does in one plain sentence. Put the test files of one folder in a single row.
## Risks — what could go wrong, how the user would notice, and what the plan does about it.
## Not included — what is deliberately left out.
## Technical details — for the reviewers, in 30 lines at most: approach, main signatures, test strategy, declined findings. Do not repeat the task cards; reviewers see those too.`;

/** Questions come before the plan, so an answer never means planning twice. */
const PLAN_QUESTIONS = `Before you write the plan, decide whether you need the user. If a choice would change what they get, and neither the documents nor the code settle it, ask with AskUserQuestion: one batch of at most 3 questions, in plain words, your recommended option first with " (Recommended)" after its label. If they leave it to you, use your recommendation. Do not ask about technical details, or anything already answered. Usually there is nothing to ask.
`;

const ASK_IF_USERS_CHOICE =
  "If settling one is really the user's choice, because it changes what they get, ask with AskUserQuestion: one batch of at most 3 questions, in plain words, recommended option first. Otherwise decide yourself.";

const PLAN_OUTPUT = `Return structured output: "summary" (5-10 lines), "body" (full plan markdown), "tasks" (ordered build tasks: id, title, agent, deps, files, description, interfaces?, check?, typeCheck?, acceptance[]; the scaffold task first; acceptance tests by the test builder before the code that satisfies them), "declined" (review findings you deliberately did not apply, each with a reason; [] if none) and "commands" (install/build/lint/test: for an existing repo what its CI and manifests actually run, checking CI config first; for a new project what the scaffold will set up; omit a key the project has no step for). Leave out "edits" and "removeTasks"; they are for later revisions.
Also return "branch": a short name that says what this change delivers, as <type>/<topic> in lower case with dashes, e.g. "feat/csv-export" or "fix/login-timeout". Follow the project's documented branch convention if it has one; else the type is feat, fix, refactor, test, docs or chore. Keep it unchanged when you revise the plan.
${PLAN_FORMAT}
Give each task a "check": one cheap shell command scoped to that task's files or package, which the factory runs after the task (e.g. \`pnpm --filter api build\`, \`eslint src/auth/*.ts\`, \`go build ./auth/...\`, \`pytest tests/test_auth.py\`). A test-builder task's "check" only lints and format-checks its files (e.g. \`ruff check tests/test_auth.py\`), because the code they import does not exist yet. If the project has a type checker, put the type check of those files in its "typeCheck" (e.g. \`mypy tests/test_auth.py\`), with nothing ignored: the factory runs it once all the code is written and sends errors to the test builder. A code task's check type-checks its own source files only, not tests, even if the requirement says otherwise. The "commands" run once at the end of the build; in big repos and monorepos choose ones that stay scoped and affordable (affected packages, not the whole world).`;

export function planPrompt(
  state: RunState,
  inputs: string[],
  pinned: Commands = {},
  checks: Checks = {},
  note?: string,
): string {
  const cmds = Object.entries(pinned).filter(([, v]) => v);
  const pin = cmds.length
    ? `\n\n# Pinned commands (.factory/config.yaml)\nThese are fixed and are how this project runs its tools here:\n${cmds.map(([k, v]) => `- ${k}: \`${v}\``).join("\n")}\nWrite every task's "check" the same way (same runner and prefix, e.g. \`corepack pnpm …\` if the commands use it).`
    : "";
  const known = checksText(checks);
  const use = known
    ? `${known}\nBuild every "check" and "typeCheck" from these, joined with &&. Add no options. Use each part's commands only for its own files. If a task needs a check that is not listed, choose one yourself.`
    : "";
  return `${context(state, inputs)}\n\n# Your job\nWrite the implementation plan and split it into tasks a fresh builder can do from its task card alone.\n${PLAN_QUESTIONS}${PLAN_OUTPUT}${pin}${use}${note ? `\n\n# This workflow\n${note}` : ""}`;
}

/** Rewriting a whole plan to change a few sentences is slow, and output is the most expensive kind of token. */
const REVISION_OUTPUT = `Return only what changes, in the same structured output. Whatever you leave blank ("", [] or {}) stays exactly as it is, so never repeat unchanged text.
- "edits": small changes, each {task?, field, old, new}. Without "task", "field" is "body" or "summary"; with a task id it is "title", "description", "interfaces", "acceptance", "check" or "typeCheck".
  - Text: "old" is copied exactly from the current text and long enough to occur only once; "new" replaces it. To add text, quote the sentence before it and repeat that in "new". "old" is "" only if the field is empty.
  - "acceptance": "old" is one complete item; "" adds an item, and an empty "new" removes one.
  - "check" and "typeCheck": "new" is the complete command; "old" is ignored.
- "tasks": complete cards, only for a new task, or one whose agent, deps or files change or that changes almost entirely. The same id replaces the old card.
- "removeTasks": ids of tasks to drop.
- "declined": only findings you decline now. To take back an earlier entry, repeat its "issue" with an empty "reason".
- "summary", "body", "commands", "branch": blank, unless you replace one completely.
Keep the plan and its cards consistent: a changed fact may appear in the body, the summary and several cards. The body keeps its fixed headings and its limit of ${limitText("plan.md")}.`;

export function revisionFailedPrompt(problems: string[]): string {
  return `Your last answer could not be applied, so nothing of it was:\n${problems.map((p) => `- ${p}`).join("\n")}\n\nReturn the complete revision again, relative to the plan before that answer. For each part that failed, return the whole card in "tasks", or the full "body", instead of an edit.\n${REVISION_OUTPUT}`;
}

export function planFixPrompt(
  findings: (Finding & { agent?: string })[],
  minor: (Finding & { agent?: string })[] = [],
): string {
  const also = minor.length
    ? `\n\nThey also noted these smaller points:\n${findingLines(minor)}`
    : "";
  return `Independent reviewers raised these blocking findings:\n${findingLines(findings)}${also}\n\nFix each one in the plan and its task cards, or decline it with a reason in "declined". ${ASK_IF_USERS_CHOICE}\n${REVISION_OUTPUT}`;
}

/** The last revision: the user gets a plan with nothing left hanging. */
export function planSettlePrompt(findings: (Finding & { agent?: string })[]): string {
  return `The reviews are over; the user sees your next version. Settle every remaining point:\n${findingLines(findings)}\n\nFor each one, make the smallest fix in the plan and the task cards it affects, or decline it with a reason in "declined" if it is wrong or out of scope. ${ASK_IF_USERS_CHOICE} Change nothing else, and never undo what the user wrote or asked for. List a choice that changes what the user gets under "Choices made for you".\n${REVISION_OUTPUT}`;
}

export function planNotesPrompt(notes: string): string {
  return `The user requested changes to the plan:\n\n${notes}\n\nProduce the full revised plan.\n${PLAN_QUESTIONS}${PLAN_OUTPUT}`;
}

export function planEditPrompt(edited: string): string {
  return `The user edited the plan directly at the approval gate. The text below is the new source of truth. Regenerate the tasks (each with its check) and the commands to match it. Keep the user's text unless consistency requires a change, and mention any change in "summary". Produce the full plan.\n\n# Edited plan\n${edited}\n\n${PLAN_QUESTIONS}${PLAN_OUTPUT}`;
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
    ? `Verify your work only with: \`${task.check}\`\n${WRONG_CHECK}`
    : "No check command: verify by reading your change.";
  return `# Task card\n\`\`\`json\n${JSON.stringify(task, null, 2)}\n\`\`\`\n\n# Plan summary\n${planSummary}\n\n# Check\n${check}\n\n# Project commands (run by the factory once at the end; do not run them yourself)\n${cmds || "(none configured)"}\n\n# Rules\n- Do only this task; stay within its files where possible.\n- Print at most about 25,000 characters per command, e.g. when you read several files at once: longer output is cut off and you would have to read it again.\n- Do not run the full build, lint or test suite.\n${tests}\n- Do not commit, merge or push; the factory commits for you.\n- ${CANT_FIX}\n- Finish with a short summary of what you changed.`;
}

/** The planner writes checks without being able to run them, so one can be wrong. */
const WRONG_CHECK = `If the check command itself is broken (e.g. an unknown or renamed option), do not work around it: end your final text with one line "CHECK: <corrected command>". Repair only the mistake; never make it check less. The user decides.`;

/** The corrected check an agent suggests, if any. */
export const suggestedCheck = (text: string): string | undefined =>
  text.match(/^CHECK: *`?(.+?)`? *$/m)?.[1];

/** The user decides what happens to a failure, so the agent says what would help instead of working around it. */
const CANT_FIX = `If you cannot fix it, do not work around it: end your final text with one line "FIX: <what the user could tell you, decide or do>", in plain words.`;

/** What the user wrote at a failure. */
export const userNote = (text: string): string =>
  `The user looked at this failure and wrote:\n\n${text}\n\nFollow this over your earlier approach. The rules about locked tests and silenced checks still hold.`;

export const CARRY_ON = "Carry on from where you stopped, and return your complete answer.";

/** Making a check pass by switching it off is not a fix. */
const NO_SILENCING = `Do not silence, ignore or loosen a lint, type or test rule, or its settings, to get a pass; if only that would help, change nothing and say so in your final text. ${CANT_FIX}`;

export function retryPrompt(failure: string, isTestBuilder = false, taskId?: string): string {
  const task = taskId ? `Task "id": "${taskId}"\n\n` : "";
  return `${task}Your change did not pass the factory checks:\n\n${failure}\n\nFix it. ${NO_SILENCING} ${WRONG_CHECK}${isTestBuilder ? "" : " Do not modify locked test paths."}`;
}

export function testFixPrompt(files: string[], failure: string): string {
  return `A builder cannot pass its check, and it may not edit tests. Decide whether the test itself is wrong:\n\n${failure}\n\nYou may change only: ${files.join(", ")}.\n- Fix a test only for its own mistake, e.g. a type or lint error, a wrong import or path, or an expectation that contradicts the requirement.\n- Do not weaken, skip or delete a test, and do not silence a rule, to get a pass.\n- If the code is wrong and the test is right, change nothing and say so in your final text.\n- ${CANT_FIX}`;
}

export function typeFixPrompt(files: string[], cmd: string, output: string): string {
  return `The code is written, and type-checking your tests against it (\`${cmd}\`) fails:\n\n${output}\n\nFix the type errors that are the tests' own mistake, in: ${files.join(", ")}. Rerun only that command to verify.\n- Do not weaken, skip or delete a test. A suppression is only for a test that breaks a type on purpose, with the reason on the same line.\n- If a test is right and the code does not match its card's interfaces, leave that test alone and say so in your final text.\n- ${CANT_FIX}`;
}

export function commandFixPrompt(name: string, cmd: string, output: string): string {
  return `\`${name}\` (\`${cmd}\`) fails on this branch:\n\n${output}\n\nFix the code so it passes, and rerun only that command to verify. ${NO_SILENCING} Do not modify locked test paths; if a test seems wrong, say so in your final text instead of editing it.`;
}

export interface ReviewScope {
  leftOut?: string[]; // changed files the diff does not show
  earlier?: { files: string[]; findings: Finding[] }; // set if the diff starts at this role's last review
}

export function codeReviewPrompt(
  state: RunState,
  diff: string,
  checks: Checks = {},
  passed: string[] = [],
  scope: ReviewScope = {},
): string {
  const { leftOut = [], earlier } = scope;
  const out = leftOut.length
    ? `\n\n# Changed files left out of the diff\nTo save space. Open one if your role needs it.\n${leftOut.map((f) => `- ${f}`).join("\n")}`
    : "";
  const again = earlier
    ? `\n\n# This is a later round\nYour role already reviewed the rest of this change. The diff holds only what changed since then; the worktree has all of it. Files of the whole change:\n${earlier.files.map((f) => `- ${f}`).join("\n")}\n\nFindings of your role in the last round:\n${findingLines(earlier.findings) || "(none)"}\nCheck each one in the current code. Return those that are still true again, with the same severity unless it changed, and leave out the fixed ones.`
    : "";
  const done = passed.length
    ? `\n\n# Commands that already passed on exactly this code\n${passed.join("\n")}\nDo not rerun them in full. Spend your time on what tools cannot find.`
    : "";
  return `${context(state, ["plan.md"])}\n\n# Diff under review\n\`\`\`diff\n${diff}\n\`\`\`${out}${again}${checksText(checks)}${done}\n\n# Your job\nReview this change for correctness and the concerns of your role.\n${VERDICT_OUTPUT}`;
}

export function reviewFixPrompt(findings: (Finding & { agent?: string })[]): string {
  return `Code reviewers raised these blocking findings:\n${findingLines(findings)}\n\nFix them. ${NO_SILENCING} Do not modify locked test paths; if a finding is wrong, say why in your final text.`;
}
