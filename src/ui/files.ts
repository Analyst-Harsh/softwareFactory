// File helpers shared by the Ink gate panel and PlainIO: render markdown, diff revisions, run the editor.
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

let codeFound: boolean | undefined; // looked up once: the gate asks on every redraw
const hasCode = () => (codeFound ??= spawnSync("sh", ["-c", "command -v code"]).status === 0);

/** $VISUAL or $EDITOR (may contain args) if set, else VS Code if installed, else vi. */
export const editorCommand = (env: NodeJS.ProcessEnv = process.env, vsCode = hasCode()): string =>
  env.VISUAL || env.EDITOR || (vsCode ? "code --wait" : "vi");

const isVsCode = (editor: string) => /^code(\s|$)/.test(editor);

export const editLabel = () =>
  isVsCode(editorCommand()) ? "edit in VS Code (close the tab when done)" : "edit in $EDITOR";

/** Opens the editor on path and waits until it closes. Caller must release the terminal first. */
export function runEditor(path: string): void {
  spawnSync("sh", ["-c", `${editorCommand()} "$1"`, "editor", path], { stdio: "inherit" });
}

/** Shows a diff side by side in VS Code if that is the editor; false = show it in the terminal instead. */
export function openDiff(a: string, b: string): boolean {
  return isVsCode(editorCommand()) && spawnSync("code", ["--diff", a, b]).status === 0;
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
