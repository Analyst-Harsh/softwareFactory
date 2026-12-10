import type { HumanIO } from "../types.js";
import { AnswersIO } from "./AnswersIO.js";
import { InkIO } from "./InkIO.js";
import { PlainIO } from "./PlainIO.js";

export { startGui } from "./gui.js";
export type IOMode = "ink" | "plain" | "answers";

export function createIO(opts: {
  mode: IOMode;
  answersFile?: string;
  title: string;
  runId?: string;
  phases: { id: string; type: string }[];
}): HumanIO {
  if (opts.mode === "answers") {
    if (!opts.answersFile) throw new Error("answers mode needs answersFile");
    return new AnswersIO(opts.answersFile);
  }
  // Ink needs a real terminal both ways; otherwise fall back to plain output.
  if (opts.mode === "plain" || !process.stdout.isTTY || !process.stdin.isTTY) return new PlainIO();
  return new InkIO(opts);
}
