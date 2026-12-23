// HumanIO for unattended runs: --answers file.yaml
import { readFileSync } from "node:fs";
import { parse } from "yaml";
import { problemText } from "../problem.js";
import type {
  FactoryEvent,
  GateDecision,
  HumanIO,
  Problem,
  ProblemAnswer,
  Question,
} from "../types.js";
import { describe } from "./model.js";
import { DECIDE_TEXT } from "./theme.js";

interface AnswersFile {
  answers?: Record<string, string>;
  autoApprove?: boolean;
  confirm?: boolean;
}

export class AnswersIO implements HumanIO {
  private file: AnswersFile;
  constructor(path: string) {
    this.file = (parse(readFileSync(path, "utf8")) as AnswersFile | null) ?? {};
  }

  /** Exact question text first, then case-insensitive substring of the question. */
  match(question: string): string {
    const entries = Object.entries(this.file.answers ?? {});
    const q = question.toLowerCase();
    const hit =
      entries.find(([k]) => k === question) ?? entries.find(([k]) => q.includes(k.toLowerCase()));
    return hit ? String(hit[1]) : DECIDE_TEXT;
  }

  async ask(questions: Question[]) {
    return Object.fromEntries(questions.map((q) => [q.question, this.match(q.question)]));
  }
  async gate(): Promise<GateDecision> {
    return this.file.autoApprove ? { action: "approve" } : { action: "quit" };
  }
  async confirm() {
    return this.file.confirm ?? false;
  }
  /** Never a retry of its own accord, so an unattended run always comes to an end. */
  async problem(p: Problem): Promise<ProblemAnswer> {
    process.stdout.write(`${problemText(p)}\nFull output: ${p.file}\n`);
    if (!this.file.confirm) return { action: p.no };
    const offered = (["check", "tests", "accept"] as const).find((a) =>
      p.choices.some((c) => c.action === a),
    );
    return { action: offered ?? "pause" };
  }
  notify(e: FactoryEvent) {
    const [label, text] = describe(e);
    process.stdout.write(`${e.ts} ${e.phase ?? "-"} ${e.agent ?? "-"} ${label} ${text}\n`);
  }
  pauseRequested() {
    return false;
  }
  close() {}
}
