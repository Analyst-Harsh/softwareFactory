// HumanIO for non-TTY / --plain: chalk timeline + readline prompts.
import { readFileSync } from "node:fs";
import { createInterface } from "node:readline/promises";
import chalk from "chalk";
import ora, { type Ora } from "ora";
import { KEYS, layout, problemText, rowText } from "../problem.js";
import type {
  FactoryEvent,
  GateDecision,
  GateRequest,
  HumanIO,
  Problem,
  ProblemAnswer,
  Question,
} from "../types.js";
import {
  diffSnapshot,
  editLabel,
  gitDiff,
  openDiff,
  readOr,
  reconcileNotes,
  renderMarkdown,
  runEditor,
} from "./files.js";
import { describe } from "./model.js";
import { DECIDE_TEXT, fmtCost, sym } from "./theme.js";

export class PlainIO implements HumanIO {
  private pausing = false;
  private spinner?: Ora;
  private onSigint = () => {
    if (this.pausing) process.exit(130);
    this.pausing = true;
    this.print(chalk.yellow("⏸ pausing at next safe point (Ctrl-C again to exit)"));
  };

  constructor() {
    process.on("SIGINT", this.onSigint);
  }

  private print(line: string) {
    if (this.spinner?.isSpinning) {
      this.spinner.clear();
      console.log(line);
      this.spinner.render();
    } else console.log(line);
  }

  /** `atEnd` is the answer if the input ends first; without it, readline would never settle. */
  private async prompt(q: string, atEnd?: string): Promise<string> {
    const rl = createInterface({ input: process.stdin, output: process.stdout });
    rl.on("SIGINT", this.onSigint);
    this.spinner?.stop();
    try {
      const ended = new Promise<string>((r) => {
        if (atEnd !== undefined) rl.once("close", () => r(atEnd));
      });
      return (await Promise.race([rl.question(q), ended])).trim();
    } finally {
      rl.close();
    }
  }

  private async askOne(q: Question, i: number, n: number): Promise<string> {
    console.log(
      `\n${chalk.dim(`Q${i + 1}/${n}`)} ${chalk.bgCyan.black(` ${q.header} `)} ${chalk.bold(q.question)}`,
    );
    for (const [k, o] of q.options.entries())
      console.log(`  ${k + 1}) ${o.label}${o.description ? chalk.dim(` — ${o.description}`) : ""}`);
    console.log(`  o) Other (type answer)\n  d) ${DECIDE_TEXT}`);
    for (;;) {
      const a = await this.prompt(q.multiSelect ? "choose (e.g. 1,3 or o/d): " : "choose: ");
      if (a.toLowerCase() === "d") return DECIDE_TEXT;
      if (a.toLowerCase() === "o") {
        const t = await this.prompt("your answer: ");
        if (t) return t;
        continue;
      }
      const picks = a.split(/[\s,]+/).map(Number);
      const labels = picks.map((k) => q.options[k - 1]?.label);
      if (labels.length && labels.every(Boolean) && (q.multiSelect || labels.length === 1))
        return labels.join(", ");
      console.log(chalk.red("invalid choice"));
    }
  }

  async ask(questions: Question[]) {
    const answers: string[] = [];
    for (const [i, q] of questions.entries())
      answers.push(await this.askOne(q, i, questions.length));
    for (;;) {
      console.log(chalk.bold("\nReview answers:"));
      for (const [i, q] of questions.entries())
        console.log(`  ${i + 1}) ${q.header}: ${chalk.green(answers[i])}`);
      const a = await this.prompt("number to change, Enter to confirm: ");
      const k = Number(a);
      if (!a) break;
      if (questions[k - 1])
        answers[k - 1] = await this.askOne(questions[k - 1], k - 1, questions.length);
    }
    return Object.fromEntries(questions.map((q, i) => [q.question, answers[i]]));
  }

  async gate(req: GateRequest): Promise<GateDecision> {
    console.log(
      chalk.cyan.bold(
        `\n◆ ${req.title} · revision ${req.revision} · ${fmtCost(req.costUsd)} so far`,
      ),
    );
    console.log(`Summary: ${req.summary}`);
    for (const d of req.details ?? []) console.log(d);
    console.log(`File: ${req.path}`);
    const menu = `[v] view  ${req.prevPath ? "[d] diff  " : ""}[e] ${editLabel()}  [c] changes  [a] approve  [q] save & quit: `;
    for (;;) {
      const a = (await this.prompt(menu)).toLowerCase();
      if (a === "v") console.log(renderMarkdown(req.path));
      else if (a === "d" && req.prevPath) {
        if (!openDiff(req.prevPath, req.path)) console.log(gitDiff(req.prevPath, req.path));
      } else if (a === "a") return { action: "approve" };
      else if (a === "q") return { action: "quit" };
      else if (a === "c") {
        console.log(chalk.dim("notes (empty line to finish):"));
        const lines: string[] = [];
        for (let l = await this.prompt("> "); l; l = await this.prompt("> ")) lines.push(l);
        if (lines.length) return { action: "changes", notes: lines.join("\n") };
      } else if (a === "e") {
        const snap = readOr(req.path);
        runEditor(req.path);
        if (readOr(req.path) === snap) continue;
        console.log(diffSnapshot(snap, req.path));
        const r = (
          await this.prompt("[a] approve as edited  [r] ask agent to reconcile  [b] back: ")
        ).toLowerCase();
        if (r === "a") return { action: "approve" };
        if (r === "r") return { action: "changes", notes: reconcileNotes(req.path) };
      }
    }
  }

  async confirm(message: string) {
    return /^y(es)?$/i.test(await this.prompt(`${message} [y/N] `));
  }

  async problem(p: Problem): Promise<ProblemAnswer> {
    const [title, ...rest] = problemText(p).split("\n");
    console.log(`\n${chalk.red.bold(title)}\n${rest.join("\n")}\nFull output: ${p.file}\n`);
    for (const r of layout(p, 100).filter((x) => x.kind === "choice")) console.log(rowText(r));
    for (;;) {
      const key = (await this.prompt("choose: ", "p")).toLowerCase();
      if (key === "v") {
        console.log(readFileSync(p.file, "utf8"));
        continue;
      }
      if (key === "n" || key === "no") return { action: p.no };
      const wanted = key === "y" || key === "yes" ? "a" : key;
      const choice = p.choices.find((c) => KEYS[c.action] === wanted);
      if (!choice) {
        if (!process.stdin.isTTY) return { action: "pause" }; // nobody there to correct it
        console.log(chalk.red("invalid choice"));
      } else if (choice.action === "message") {
        const message = await this.prompt("your message (Enter sends, empty goes back): ", "");
        if (message) return { action: "message", message };
      } else if (
        !choice.confirm ||
        !process.stdin.isTTY ||
        (await this.confirm(`${choice.label}?\n${choice.confirm}`))
      )
        return { action: choice.action };
    }
  }

  notify(e: FactoryEvent) {
    if (e.type === "problem" && e.data?.status === "open") return; // problem() prints it in full
    const [label, text] = describe(e);
    if (e.type === "phase_start") this.print(chalk.cyan(`${sym.goldfish} ${e.phase}`));
    else if (e.type === "agent_start") {
      if (process.stdout.isTTY) this.spinner = ora(`${e.agent} working…`).start();
      else this.print(chalk.dim(`  ${e.agent} started`));
    } else if (e.type === "agent_end") {
      this.spinner?.stop();
      this.print(
        e.data?.ok === false
          ? chalk.red(`  ${sym.failed} ${e.agent} ${text}`)
          : `  ${chalk.green(sym.done)} ${e.agent} ${chalk.dim(text)}`,
      );
    } else if (e.type === "tool_use" || e.type === "agent_text") {
      if (this.spinner?.isSpinning) this.spinner.text = `${e.agent} ${label} ${text}`.slice(0, 100);
      if (e.type === "tool_use") this.print(chalk.dim(`  ${e.agent} ${label} ${text}`));
    } else if (e.type !== "phase_end")
      this.print(`${e.type === "error" ? chalk.red(label) : chalk.bold(label)} ${text}`);
  }

  pauseRequested() {
    return this.pausing;
  }

  close() {
    this.spinner?.stop();
    process.off("SIGINT", this.onSigint);
  }
}
