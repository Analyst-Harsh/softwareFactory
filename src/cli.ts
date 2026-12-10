#!/usr/bin/env node
import { basename } from "node:path";
import chalk from "chalk";
import { Command } from "commander";
import { runAgent } from "./agent.js";
import { loadAgents, loadWorkflow } from "./config.js";
import { resumeRun, startRun } from "./engine.js";
import { repoRootOf } from "./git.js";
import { initProject } from "./init.js";
import { listRuns, loadState, readEvents } from "./state.js";
import type { HumanIO, RunState } from "./types.js";
import { createIO, type IOMode, startGui } from "./ui/index.js";
import { agentBreakdown, breakdownTable, runTokensCell, tokenSummary } from "./usage.js";

interface IOFlags {
  plain?: boolean;
  answers?: string;
}

const modeOf = (f: IOFlags): IOMode =>
  f.answers ? "answers" : f.plain || !process.stdout.isTTY ? "plain" : "ink";

function repoRoot(): string {
  const root = repoRootOf(process.cwd());
  if (!root) throw new Error("Not a git repository. Run `factory init` first.");
  return root;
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
  console.log(`  branch:   ${s.branch}`);
  console.log(`  worktree: ${s.worktree}`);
  console.log(`  review:   git diff ${s.baseRef.slice(0, 12)}...${s.branch}`);
  console.log(`  cost:     ${money(s.costUsd)}`);
  console.log(`  tokens:   ${tokenSummary(s.tokens)}`);
  if (s.status === "paused") console.log(chalk.dim(`  continue with: factory resume ${s.id}`));
  if (s.status === "failed") process.exitCode = 1;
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

const program = new Command("factory").description(
  "Multi-agent software factory on the Claude Agent SDK",
);

program
  .command("init")
  .description("set up the factory in this repo (agents, workflows, project map)")
  .option("--yes", "accept defaults without prompting")
  .option("--plain", "plain output instead of the dashboard")
  .action(async (f: IOFlags & { yes?: boolean }) => {
    const cwd = process.cwd();
    const io = createIO({
      mode: modeOf(f),
      title: `init ${basename(cwd)}`,
      phases: [{ id: "init", type: "agent" }],
    });
    try {
      await initProject({ cwd, yes: f.yes, io, runAgent });
    } finally {
      io.close();
    }
    console.log(chalk.green("factory init complete"));
  });

program
  .command("run")
  .description("run a workflow for a requirement")
  .argument("<requirement...>")
  .option("-w, --workflow <name>", "workflow name", "feature")
  .option("--plain", "plain output instead of the dashboard")
  .option("--answers <file>", "answers YAML for unattended runs")
  .action(async (words: string[], f: IOFlags & { workflow: string }) => {
    const root = repoRoot();
    const requirement = words.join(" ");
    const io = makeIO(root, f.workflow, requirement.slice(0, 60), f);
    await drive(io, () =>
      startRun({ cwd: root, requirement, workflow: f.workflow }, { runAgent, io }),
    );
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
        r.branch,
        r.worktree,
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

program.parseAsync().catch((e: unknown) => {
  console.error(chalk.red(e instanceof Error ? e.message : String(e)));
  process.exit(1);
});
