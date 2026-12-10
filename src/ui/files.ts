// File helpers shared by the Ink gate panel and PlainIO: render markdown, diff revisions, run $EDITOR.
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { Marked, type MarkedExtension } from "marked";
import { markedTerminal } from "marked-terminal";

const md = new Marked(markedTerminal() as unknown as MarkedExtension);

export function renderMarkdown(path: string): string {
  try {
    return (md.parse(readFileSync(path, "utf8")) as string).trimEnd();
  } catch (err) {
    return `Cannot read ${path}: ${(err as Error).message}`;
  }
}

export function gitDiff(a: string, b: string): string {
  const r = spawnSync("git", ["diff", "--no-index", "--color=always", a, b], { encoding: "utf8" });
  return (r.stdout || r.stderr || "(no differences)").trimEnd();
}

/** Diff old content (a snapshot string) against the current file. */
export function diffSnapshot(snapshot: string, path: string): string {
  const dir = mkdtempSync(join(tmpdir(), "factory-"));
  const before = join(dir, `before-${basename(path)}`);
  writeFileSync(before, snapshot);
  try {
    return gitDiff(before, path);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/** Opens $VISUAL/$EDITOR (may contain args, e.g. "code -w") on path. Caller must release the terminal first. */
export function runEditor(path: string): void {
  const editor = process.env.VISUAL || process.env.EDITOR || "vi";
  spawnSync("sh", ["-c", `${editor} "$1"`, "editor", path], { stdio: "inherit" });
}

export const readOr = (path: string) => {
  try {
    return readFileSync(path, "utf8");
  } catch {
    return "";
  }
};

export const reconcileNotes = (path: string) =>
  `The user edited ${path} directly. Treat the edited file as the source of truth and reconcile the rest of your work with it.`;
