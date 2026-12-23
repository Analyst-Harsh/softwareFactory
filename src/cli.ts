#!/usr/bin/env node
import { existsSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import { createInterface } from "node:readline/promises";
import chalk from "chalk";
import { Command } from "commander";
import { preflight, runAgent } from "./agent.js";
import { type CleanResult, cleanRuns } from "./cleanup.js";
import {
  blockedCommands,
  configPath,
  GUARDRAILS_PATH,
  loadAgents,
  loadGuardrails,
  loadWorkflow,
  PKG,
  referencedAgents,
  workflowPath,
} from "./config.js";
import { resumeRun, startRun } from "./engine.js";
import { repoRootOf } from "./git.js";
import { problemText } from "./problem.js";
import { checkSdk } from "./sdkUpdate.js";
import { errorLogPath, listRuns, loadState, readEvents } from "./state.js";
import type { HumanIO, RunState } from "./types.js";
import { createIO, type IOMode, startGui } from "./ui/index.js";
import {
  agentBreakdown,
  branchLabel,
  breakdownTable,
  runReport,
  runTokensCell,
  summaryLines,
  tokenSummary,
  worktreeCell,
} from "./usage.js";

interface IOFlags {
  plain?: boolean;
  answers?: string;
}

const modeOf = (f: IOFlags): IOMode =>
  f.answers ? "answers" : f.plain || !process.stdout.isTTY ? "plain" : "ink";

function repoRoot(): string {
  const root = repoRootOf(process.cwd());
  if (!root) throw new Error("Not a git repository (no factory runs here).");
  return root;
}

/** Stop before the first agent call if it would fail anyway (no login, no sandbox, no git identity). */
function check(root: string, workflow: string): void {
  const problems = preflight(loadWorkflow(root, workflow, loadAgents(root)).sandbox.enabled);
  if (!problems.length) return;
  for (const p of problems) console.error(chalk.red(`✗ ${p}`));
  process.exit(2);
}

function makeIO(
  root: string,
  workflow: string,
  title: string,
  f: IOFlags,
  runId?: string,
): HumanIO {
  const phases = loadWorkflow(root, workflow, loadAgents(root)).phases.map((p) => ({
    id: p.id,
    type: p.type,
  }));
  return createIO({ mode: modeOf(f), answersFile: f.answers, title, runId, phases });
}

const money = (n: number) => `$${n.toFixed(2)}`;

function printTable(rows: string[][]): void {
  const widths = rows[0].map((_, i) => Math.max(...rows.map((r) => r[i].length)));
  rows.forEach((r, n) => {
    const line = r.map((c, i) => c.padEnd(widths[i])).join("  ");
    console.log(n === 0 ? chalk.bold(line) : line);
  });
}

function summary(s: RunState): void {
  const color =
    s.status === "done" ? chalk.green : s.status === "failed" ? chalk.red : chalk.yellow;
  console.log(
    `\n${chalk.bold("Run")} ${s.id}  ${color(s.status)}${s.note ? `  ${chalk.dim(s.note)}` : ""}`,
  );
  for (const l of summaryLines(s)) console.log(l);
  console.log(`  cost:     ${money(s.costUsd)}`);
  for (const l of runReport(readEvents(s.repoRoot, s.id))) console.log(l);
  console.log(`  tokens:   ${tokenSummary(s.tokens)}`);
  const outside = Object.entries(s.build?.outOfScope ?? {});
  if (outside.length) {
    console.log(chalk.yellow("  ⚠ edits outside their task (review these):"));
    for (const [id, files] of outside) console.log(chalk.yellow(`    ${id}: ${files.join(", ")}`));
  }
  if (existsSync(errorLogPath(s))) console.log(chalk.dim(`  errors:   ${errorLogPath(s)}`));
  // Last, where the eye lands: what stopped the run, and how to go on.
  if (s.status === "paused" && s.problem) {
    const [title, ...rest] = problemText(s.problem).split("\n");
    console.log(`\n${chalk.red.bold(title)}\n${rest.join("\n")}`);
    console.log(chalk.dim(`Full output: ${s.problem.file}`));
  } else if (s.status === "failed")
    console.log(chalk.red(`\n✖ The run stopped on an unexpected error: ${s.note ?? "unknown"}`));
  else if (s.status === "paused") console.log(chalk.yellow(`\n⏸ Paused: ${s.note ?? ""}`));
  if (s.status === "paused" || s.status === "failed")
    console.log(`Continue with: ${chalk.bold(`factory resume ${s.id}`)}`);
  if (s.status === "failed" || s.problem) process.exitCode = 1;
}

async function drive(io: HumanIO, fn: () => Promise<RunState>): Promise<void> {
  let state: RunState;
  try {
    state = await fn();
  } finally {
    io.close();
  }
  summary(state);
}

// The factory works in worktrees, never in the virtualenv your shell has active; uv warns about it in every check.
delete process.env.VIRTUAL_ENV;

const program = new Command("factory").description(
  "Multi-agent software factory on the Claude Agent SDK",
);

program
  .command("run")
  .description("run a workflow for a requirement")
  .argument("<requirement...>")
  .option("-w, --workflow <name>", "workflow name", "feature")
  .option("--plain", "plain output instead of the dashboard")
  .option("--answers <file>", "answers YAML for unattended runs")
  .action(async (words: string[], f: IOFlags & { workflow: string }) => {
    const cwd = process.cwd();
    const root = repoRootOf(cwd) ?? resolve(cwd); // not a repo yet: the engine sets one up
    check(root, f.workflow);
    const notice = await checkSdk();
    if (notice) console.log(chalk.yellow(notice));
    const requirement = words.join(" ");
    const io = makeIO(root, f.workflow, requirement.slice(0, 60), f);
    await drive(io, () => startRun({ cwd, requirement, workflow: f.workflow }, { runAgent, io }));
  });

program
  .command("resume")
  .description(
    "resume a run (default: newest paused; pass an id to resume a crashed 'running' run)",
  )
  .argument("[id]")
  .option("--plain", "plain output instead of the dashboard")
  .option("--answers <file>", "answers YAML for unattended runs")
  .action(async (id: string | undefined, f: IOFlags) => {
    const root = repoRoot();
    const state = id ? loadState(root, id) : listRuns(root).find((r) => r.status === "paused");
    if (!state) throw new Error("No paused run to resume (pass an id to resume a specific run).");
    check(root, state.workflow);
    const io = makeIO(root, state.workflow, state.requirement.slice(0, 60), f, state.id);
    await drive(io, () => resumeRun(state, { runAgent, io }));
  });

program
  .command("status")
  .description("list runs")
  .argument("[id]")
  .action((id: string | undefined) => {
    const root = repoRoot();
    const runs = id ? [loadState(root, id)] : listRuns(root);
    if (!runs.length) return console.log("No runs yet.");
    const agents = loadAgents(root);
    const phase = (r: RunState) => {
      try {
        return loadWorkflow(root, r.workflow, agents).phases[r.phaseIndex]?.id ?? "end";
      } catch {
        return String(r.phaseIndex);
      }
    };
    const rows = [
      ["id", "workflow", "status", "phase", "cost", "tokens", "note", "branch", "worktree"],
      ...runs.map((r) => [
        r.id,
        r.workflow,
        r.status,
        phase(r),
        money(r.costUsd),
        runTokensCell(r.tokens),
        r.note ?? "",
        branchLabel(r),
        worktreeCell(r),
      ]),
    ];
    printTable(rows);
    if (id) {
      console.log();
      const b = agentBreakdown(readEvents(root, id));
      if (b.skipped > 0)
        console.error(`warning: skipped ${b.skipped} malformed line(s) in events.jsonl`);
      if (b.rows.length === 0) console.log(`No agent events recorded for run ${id}.`);
      else printTable(breakdownTable(b));
      for (const l of runReport(readEvents(root, id))) console.log(l);
    }
  });

program
  .command("clean")
  .description("remove worktrees, branches and records of failed and merged runs")
  .argument("[id]")
  .option("--all", "also clean paused and running runs")
  .option("-y, --yes", "delete runs with unmerged work without asking")
  .action(async (id: string | undefined, f: { all?: boolean; yes?: boolean }) => {
    const root = repoRoot();
    const rl =
      process.stdin.isTTY && process.stdout.isTTY
        ? createInterface({ input: process.stdin, output: process.stdout })
        : undefined;
    const confirm = rl
      ? async (question: string) => /^y(es)?$/i.test((await rl.question(question)).trim())
      : undefined;
    let results: CleanResult[];
    try {
      results = await cleanRuns(root, { id, all: f.all, yes: f.yes, confirm });
    } finally {
      rl?.close();
    }
    if (results.length === 0) return console.log("Nothing to clean.");
    for (const r of results) {
      const head = `${r.id} ${r.status}`;
      if (r.action === "removed") {
        console.log(`${chalk.green("✓")} ${head}  removed ${r.parts.join(", ")}`);
      } else if (r.action === "skipped") {
        const extra =
          (r.ahead && r.ahead > 0 ? ` (${r.ahead} commit(s))` : "") +
          (r.dirty ? " (uncommitted changes)" : "");
        console.log(`${chalk.dim("-")} ${head}  skipped: ${r.reason}${extra}`);
      } else {
        const done = r.parts.length ? ` (removed ${r.parts.join(", ")})` : "";
        console.log(`${chalk.red("✗")} ${head}  failed: ${r.error}${done}`);
        process.exitCode = 1;
      }
    }
  });

program
  .command("gui")
  .description("serve the web view of run events")
  .option("--port <n>", "port", "4317")
  .action(async (f: { port: string }) => {
    const { url } = await startGui({ repoRoot: repoRoot(), port: Number(f.port) });
    console.log(`factory gui: ${chalk.cyan(url)}  (Ctrl-C to stop)`);
  });

program
  .command("config")
  .description("show the effective settings for a workflow and where each comes from")
  .option("-w, --workflow <name>", "workflow name", "feature")
  .action((f: { workflow: string }) => {
    const root = repoRootOf(process.cwd()) ?? process.cwd();
    const agents = loadAgents(root);
    const wf = loadWorkflow(root, f.workflow, agents);
    const isPkg = resolve(root) === resolve(PKG);
    const where = (p: string) => (p.startsWith(PKG) && !isPkg ? "built-in" : relative(root, p));
    const hasConfig = existsSync(configPath(root));
    const dim = chalk.dim;
    const row = (k: string, v: string) => console.log(`${chalk.bold(k.padEnd(9))} ${v}`);
    row("workflow", `${f.workflow}  ${dim(where(workflowPath(root, f.workflow)))}`);
    row("config", hasConfig ? ".factory/config.yaml" : dim("none (all defaults)"));
    row("budget", `$${wf.budgetUsd}`);
    row("parallel", String(wf.maxParallel));
    console.log(chalk.bold("commands"));
    for (const k of ["install", "build", "lint", "test"] as const)
      console.log(
        `  ${k.padEnd(8)} ${wf.commands[k] ?? dim("chosen by the planner, shown at the plan gate")}`,
      );
    for (const [name, { paths, ...cmds }] of Object.entries(wf.checks)) {
      console.log(chalk.bold(`checks: ${name}`), dim(paths));
      for (const [k, v] of Object.entries(cmds)) console.log(`  ${k.padEnd(8)} ${v}`);
    }
    row(
      "sandbox",
      wf.sandbox.enabled
        ? `on, network: ${wf.sandbox.allowedDomains.join(", ")}`
        : chalk.yellow("off"),
    );
    row("guards", `${dim(GUARDRAILS_PATH)} (+ deny rules in your .claude/settings.json)`);
    row("blocked", blockedCommands(loadGuardrails().permissions.deny).join(", "));
    row("locked", wf.lockedPaths.join("  "));
    console.log(chalk.bold("agents"));
    for (const name of referencedAgents(wf)) {
      const own = !isPkg && existsSync(join(root, ".claude", "agents", `${name}.md`));
      const tools = agents.get(name)?.tools?.join(", ") ?? "all tools";
      console.log(`  ${name.padEnd(22)} ${own ? "repo" : dim("built-in")}  ${dim(tools)}`);
    }
  });

program.parseAsync().catch((e: unknown) => {
  console.error(chalk.red(e instanceof Error ? e.message : String(e)));
  process.exit(1);
});
