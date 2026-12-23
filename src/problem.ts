// Turns a failure into something a person can read and act on. Pure text, no I/O: engine and UI share it.
import { stripVTControlCharacters } from "node:util";
import type { Problem } from "./types.js";

/** Terminal output as plain text: no colors, no overwritten progress lines, no control characters. */
export const clean = (s: string): string =>
  stripVTControlCharacters(s)
    .split("\n")
    .map((l) =>
      l
        .replace(/\r+$/, "")
        .replace(/^[^\n]*\r/, "")
        .replaceAll("\t", "  "),
    )
    .join("\n")
    // biome-ignore lint/suspicious/noControlCharactersInRegex: removing them is the point
    .replace(/[\x00-\x09\x0b-\x1f\x7f]/g, "");

const NOISE = /^\s*(warning: `VIRTUAL_ENV|npm (warn|notice))/i;
const CLEAN_COUNT = /\b(0|no) (errors?|fail\w*|problems?)\b/i;
const isError = (l: string) =>
  !CLEAN_COUNT.test(l) &&
  (/error|fail|not found|no such|cannot|can't|denied|refused/i.test(l) ||
    /^\s*(warning\[|[✖✗×]|E\s|[A-Z]{1,3}\d{3,4}\b)/.test(l));

const usefulLines = (out: string) =>
  clean(out)
    .split("\n")
    .map((l) => l.trimEnd())
    .filter((l) => l.trim() && !NOISE.test(l));

/** The first line that looks like an error and what follows it; without one, the last lines. */
// ponytail: a guess by pattern; the complete output is always one key away
export function keyLines(out: string, n = 6): string[] {
  const lines = usefulLines(out);
  const at = lines.findIndex(isError);
  return at < 0 ? lines.slice(-n) : lines.slice(at, at + n);
}

/** What makes two failures the same: their error lines, without positions, durations and totals. */
export function failureKey(out: string): string[] {
  const lines = usefulLines(out);
  const errors = lines.filter((l) => isError(l) && !/\b\d+ (failed|passed|errors?)\b/i.test(l));
  return (errors.length ? errors : lines.slice(-6)).map((l) =>
    l.replace(/:\d+(:\d+)?\b/g, "").replace(/\b\d+(\.\d+)?\s?m?s\b/g, ""),
  );
}

/** An agent call's error in plain words; the SDK's own codes mean nothing to a reader. */
export function agentError(error = "unknown error", agent?: { maxTurns?: number }): string {
  const limit = agent?.maxTurns ? ` (limit: ${agent.maxTurns})` : "";
  const known: Record<string, string> = {
    error_max_turns: `ran out of steps${limit} before it finished`,
    error_max_budget_usd: "reached its own cost limit before it finished",
    error_max_structured_output_retries: "did not return its answer in the required form",
    "no structured output": "did not return its answer in the required form",
    error_during_execution: "stopped because of an error",
    is_error: "stopped because of an error",
  };
  return known[error] ?? clean(error).replace(/^Claude Code returned an error result: /, "");
}

/** What the agent proposes the user does, if it said so. */
export const suggestedFix = (text: string): string | undefined =>
  text.match(/^FIX: *(.+?) *$/m)?.[1];

/** The end of the agent's answer, where it says how things stand. The complete answer is in the problem file. */
export function lastWords(text: string): string {
  const body = clean(text)
    .replace(/^(CHECK|FIX):.*$/gm, "")
    .trim();
  const last = body.split(/\n\s*\n/).slice(-2);
  const words = last.join("\n");
  return words.length < body.length && words ? `… ${words}` : words;
}

/** Break text at spaces to fit `width`; longer words are split, indentation stays. */
export function wrap(text: string, width: number): string[] {
  const out: string[] = [];
  for (const part of text.split("\n")) {
    let line = part.match(/^ */)?.[0].slice(0, width - 1) ?? "";
    let empty = true;
    for (const word of part.trimStart().split(" ")) {
      if (!empty && line.length + 1 + word.length > width) {
        out.push(line);
        line = "";
        empty = true;
      }
      line += (empty ? "" : " ") + word;
      empty = false;
      while (line.length > width) {
        out.push(line.slice(0, width));
        line = line.slice(width);
      }
    }
    out.push(line);
  }
  return out;
}

export const KEYS = { message: "m", retry: "r", tests: "t", check: "c", accept: "a", pause: "p" };

interface Block {
  label: string;
  text: string[];
  min: number; // lines that stay when the window is short
}

const blocks = (p: Problem): Block[] =>
  [
    { label: "Cause", text: p.cause, min: 2 },
    { label: "Where", text: [p.where], min: 1 },
    { label: "Command", text: p.command ? [p.command] : [], min: 1 },
    { label: "Tried", text: p.tried ? [p.tried] : [], min: 1 },
    { label: "Agent said", text: p.says?.text ? [`${p.says.agent}: ${p.says.text}`] : [], min: 1 },
  ].filter((b) => b.text.length);

const LABEL = 12;
const fixLines = (p: Problem, width: number) =>
  p.fixes.flatMap((f) => wrap(f, width - 4).map((l, i) => `${i ? "    " : "  - "}${l}`));

export interface Row {
  kind: "title" | "text" | "heading" | "choice" | "note" | "gap";
  label?: string;
  text: string;
}

/**
 * The problem as rows of at most `width`, at most `height` of them. A short window first loses the blank rows,
 * then detail, and the fixes last. The title and the choices always stay.
 */
export function layout(p: Problem, width: number, height = Number.POSITIVE_INFINITY): Row[] {
  const title = wrap(`✖ PROBLEM · ${p.what}`, width);
  const choices = p.choices.flatMap((c) =>
    wrap(`[${KEYS[c.action]}] ${c.label}`, width - 4).map((l, i) => (i ? `    ${l}` : l)),
  );
  choices.push("[v] View the full output");
  const parts = blocks(p).map((b) => ({
    ...b,
    all: b.text.flatMap((t) => wrap(t, width - LABEL)),
  }));
  const fixes = { label: "", text: [], all: fixLines(p, width), min: 2 };
  const by = (label: string) => parts.find((b) => b.label === label);
  // Shortened in this order.
  const order = ["Command", "Tried", "Agent said", "Where", "Cause"].map(by).concat(fixes);
  let over = title.length + choices.length + (fixes.all.length ? 1 : 0) - height;
  for (const b of [...parts, fixes]) over += b.all.length;
  const gaps = over + 3 <= 0;
  for (const b of order) {
    if (!b || over <= 0) continue;
    const keep = Math.max(b.min, b.all.length - over);
    if (keep >= b.all.length) continue;
    over -= b.all.length - keep;
    b.all = b.all.slice(0, keep);
    const more = " … [v]";
    b.all[keep - 1] = b.all[keep - 1].slice(0, (b === fixes ? width : width - LABEL) - 6) + more;
  }
  const gap: Row[] = gaps ? [{ kind: "gap", text: "" }] : [];
  return [
    ...title.map((text): Row => ({ kind: "title", text })),
    ...gap,
    ...parts.flatMap((b) =>
      b.all.map((text, i): Row => ({ kind: "text", label: i ? "" : b.label, text })),
    ),
    ...gap,
    ...(fixes.all.length ? [{ kind: "heading", text: "Possible fixes" } as Row] : []),
    ...fixes.all.map((text): Row => ({ kind: "note", text })),
    ...gap,
    ...choices.map((text): Row => ({ kind: "choice", text })),
  ];
}

export const rowText = (r: Row) =>
  r.label === undefined ? r.text : `${r.label.padEnd(LABEL)}${r.text}`;

/** The same content as plain lines, without the choices. */
export const problemText = (p: Problem): string =>
  layout(p, 100)
    .filter((r) => r.kind !== "choice")
    .map(rowText)
    .join("\n")
    .trimEnd();
