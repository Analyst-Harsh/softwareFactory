import { randomBytes } from "node:crypto";
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  writeFileSync,
} from "node:fs";
import { extname, join } from "node:path";
import type { FactoryEvent, Finding, RunState } from "./types.js";

export function runDir(repoRoot: string, id: string): string {
  return join(repoRoot, ".factory", "runs", id);
}

const artifactsDir = (s: RunState) => join(runDir(s.repoRoot, s.id), "artifacts");

/** "plan.md", 2 -> "plan.v2.md" */
function revName(name: string, rev: number): string {
  const ext = extname(name);
  return `${name.slice(0, name.length - ext.length)}.v${rev}${ext}`;
}

export function artifactPath(state: RunState, name: string, rev?: number): string {
  const r = rev ?? state.artifacts[name];
  return join(artifactsDir(state), r ? revName(name, r) : name);
}

export function writeArtifact(
  state: RunState,
  name: string,
  content: string,
): { path: string; rev: number; prevPath?: string } {
  const rev = (state.artifacts[name] ?? 0) + 1;
  mkdirSync(artifactsDir(state), { recursive: true });
  const path = artifactPath(state, name, rev);
  writeFileSync(path, content);
  writeFileSync(join(artifactsDir(state), name), content);
  state.artifacts[name] = rev;
  return { path, rev, prevPath: rev > 1 ? artifactPath(state, name, rev - 1) : undefined };
}

export function readArtifact(state: RunState, name: string): string | undefined {
  const p = join(artifactsDir(state), name);
  return existsSync(p) ? readFileSync(p, "utf8") : undefined;
}

/**
 * True if the user edited the current revision file. Correct because `writeArtifact` writes both
 * files with the same content and the only other writer of the unversioned copy is the gate's
 * approve copy, so until approval the unversioned copy is the producer's baseline.
 */
export function revisionEdited(state: RunState, name: string): boolean {
  if (!state.artifacts[name]) return false;
  const rev = artifactPath(state, name);
  const base = join(artifactsDir(state), name);
  if (!existsSync(rev) || !existsSync(base)) return false;
  return !readFileSync(rev).equals(readFileSync(base));
}

export function saveState(state: RunState): void {
  const dir = runDir(state.repoRoot, state.id);
  mkdirSync(dir, { recursive: true });
  const file = join(dir, "state.json");
  writeFileSync(`${file}.tmp`, JSON.stringify(state, null, 2));
  renameSync(`${file}.tmp`, file);
}

export function loadState(repoRoot: string, id: string): RunState {
  return JSON.parse(readFileSync(join(runDir(repoRoot, id), "state.json"), "utf8")) as RunState;
}

export function readEvents(repoRoot: string, id: string): string {
  const file = join(runDir(repoRoot, id), "events.jsonl");
  return existsSync(file) ? readFileSync(file, "utf8") : "";
}

export function listRuns(repoRoot: string): RunState[] {
  const dir = join(repoRoot, ".factory", "runs");
  if (!existsSync(dir)) return [];
  return readdirSync(dir)
    .filter((id) => existsSync(join(dir, id, "state.json")))
    .map((id) => loadState(repoRoot, id))
    .sort((a, b) => b.createdAt.localeCompare(a.createdAt));
}

/** An event as an errors.log entry (when, which step and task, who, why), or undefined if it is not a problem. */
export function errorEntry(ev: FactoryEvent): string | undefined {
  const d = (ev.data ?? {}) as Record<string, string | number | boolean | undefined>;
  let what: string;
  const blocking = ((ev.data?.findings ?? []) as Finding[]).filter((f) =>
    /^P[01]$/.test(f.severity),
  );
  if (ev.type === "error") what = "run failed";
  else if (ev.type === "agent_end" && d.ok === false) what = "agent call failed";
  else if (ev.type === "review" && d.verdict === "error") what = "reviewer failed";
  else if (ev.type === "review" && blocking.length) what = "blocking review findings";
  else if (ev.type === "log" && d.problem) what = "problem";
  else if (ev.type === "problem") what = d.status === "open" ? "you were asked" : "you chose";
  else if (ev.type === "task" && d.status === "retry") what = `task retry ${d.attempt}`;
  else if (ev.type === "task" && d.status === "failed") what = "task failed";
  else return undefined;
  const where = [ev.phase && `phase ${ev.phase}`, d.taskId && `task ${d.taskId}`, ev.agent];
  const found = blocking.map((f) => `${f.severity} ${f.issue}${f.file ? ` (${f.file})` : ""}`);
  const why = [d.title, d.action, d.message ?? d.reason ?? d.error, d.detail, d.file, ...found]
    .filter(Boolean)
    .join("\n");
  return `=== ${[ev.ts, what, ...where].filter(Boolean).join(" · ")}\n${why}\n\n`;
}

/** Keep a failure's complete text beside the run; the screen only shows the useful part. */
export function writeProblem(s: RunState, text: string): string {
  const dir = join(runDir(s.repoRoot, s.id), "problems");
  mkdirSync(dir, { recursive: true });
  const file = join(dir, `${readdirSync(dir).length + 1}.txt`);
  writeFileSync(file, text);
  return file;
}

export const errorLogPath = (s: RunState) => join(runDir(s.repoRoot, s.id), "errors.log");

export function appendEvent(state: RunState, ev: FactoryEvent): void {
  const dir = runDir(state.repoRoot, state.id);
  mkdirSync(dir, { recursive: true });
  appendFileSync(join(dir, "events.jsonl"), `${JSON.stringify(ev)}\n`);
  const problem = errorEntry(ev);
  if (problem) appendFileSync(errorLogPath(state), problem);
}

export function newRunId(): string {
  return randomBytes(3).toString("hex");
}
