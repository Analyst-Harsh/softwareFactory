import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, renameSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { describe, expect, it } from "vitest";
import { LOCK_FILE } from "../src/config.js";
import { committedFiles, diff } from "../src/git.js";
import { revisePlan } from "../src/revision.js";
import type { PlanOutput, PlanRevision, Task } from "../src/types.js";

const task = (id: string, more: Partial<Task> = {}): Task => ({
  id,
  title: `Title ${id}`,
  agent: "backend-builder",
  deps: [],
  files: [`src/${id}.ts`],
  description: `Do ${id} well.`,
  acceptance: ["first", "second"],
  ...more,
});
const base: PlanOutput = {
  summary: "SUMMARY",
  body: "one two three two",
  tasks: [task("T1"), task("T2", { deps: ["T1"], check: "lint a" }), task("T3")],
  declined: [{ issue: "OLD", reason: "why" }],
  commands: { test: "npm test", lint: "npm run lint" },
  branch: "feat/x",
};
const NOTHING: PlanRevision = {
  summary: "",
  body: "",
  tasks: [],
  declined: [],
  commands: {},
  branch: "",
};
const revise = (r: Partial<PlanRevision>) => revisePlan(base, { ...NOTHING, ...r });
const ok = (r: Partial<PlanRevision>) => {
  const p = revise(r);
  if (Array.isArray(p)) throw new Error(p.join("; "));
  return p;
};

describe("plan revisions", () => {
  it("an empty revision changes nothing", () => {
    expect(ok({})).toEqual(base);
  });

  it("a full body with only the changed cards keeps the other cards", () => {
    const p = ok({ body: "NEW", tasks: [task("T2", { title: "New T2" }), task("T4")] });
    expect(p.body).toBe("NEW");
    expect(p.tasks.map((t) => t.id)).toEqual(["T1", "T2", "T3", "T4"]);
    expect(p.tasks[1].title).toBe("New T2");
  });

  it("edits text, acceptance items and checks; the rest stays", () => {
    const p = ok({
      edits: [
        { field: "body", old: "three", new: "3 $& $1" },
        { task: "T1", field: "description", old: "well", new: "better" },
        { task: "T1", field: "interfaces", old: "", new: "f(): void" },
        { task: "T1", field: "acceptance", old: "first", new: "" },
        { task: "T1", field: "acceptance", old: "", new: "third" },
        { task: "T2", field: "check", old: "a dropped command", new: "lint b" },
      ],
    });
    expect(p.body).toBe("one two 3 $& $1 two");
    expect(p.tasks[0]).toMatchObject({
      description: "Do T1 better.",
      interfaces: "f(): void",
      acceptance: ["second", "third"],
    });
    expect(p.tasks[1].check).toBe("lint b");
    expect(p.tasks[2]).toEqual(base.tasks[2]);
    expect(base.body).toBe("one two three two"); // the held plan is not touched
  });

  it("one bad edit applies nothing and every problem is named", () => {
    const good = { field: "summary", old: "SUMMARY", new: "S" };
    for (const [bad, why] of [
      [{ field: "body", old: "two", new: "2" }, "matches 2 times"],
      [{ field: "body", old: "nine", new: "9" }, "matches 0 times"],
      [{ field: "body", old: "", new: "x" }, "matches 0 times"],
      [{ field: "title", old: "a", new: "b" }, 'the field is "body" or "summary"'],
      [{ task: "T9", field: "title", old: "a", new: "b" }, "no such task"],
      [{ task: "T1", field: "files", old: "a", new: "b" }, "whole card"],
      [{ task: "T1", field: "acceptance", old: "fir", new: "b" }, "one complete item"],
    ] as const)
      expect(revise({ edits: [good, bad] })).toEqual([expect.stringContaining(why)]);
    const both = { body: "NEW", edits: [{ field: "body", old: "one", new: "1" }] };
    expect(revise(both)).toEqual([expect.stringContaining("also returned in full")]);
  });

  it("removes a task and the deps on it; an unknown one is a problem", () => {
    const p = ok({ removeTasks: ["T1"] });
    expect(p.tasks.map((t) => [t.id, t.deps])).toEqual([
      ["T2", []],
      ["T3", []],
    ]);
    expect(revise({ removeTasks: ["T9"] })).toEqual([expect.stringContaining("no task T9")]);
    expect(revise({ removeTasks: ["T1"], tasks: [task("T1")] })).toHaveLength(1);
  });

  it("earlier declined findings, commands and the branch survive", () => {
    const p = ok({ declined: [{ issue: "NEW", reason: "r" }], commands: { lint: "eslint ." } });
    expect(p.declined.map((d) => d.issue)).toEqual(["OLD", "NEW"]);
    expect(p.commands).toEqual({ test: "npm test", lint: "eslint ." });
    expect(p.branch).toBe("feat/x");
    expect(ok({ declined: [{ issue: "OLD", reason: "" }] }).declined).toEqual([]);
  });
});

describe("the files a review diff leaves out", () => {
  it("only the named files go: odd names, similar names and renames", () => {
    const dir = mkdtempSync(join(tmpdir(), "diff-"));
    const git = (...a: string[]) => execFileSync("git", a, { cwd: dir, stdio: "pipe" }).toString();
    const put = (f: string, text: string) => {
      mkdirSync(dirname(join(dir, f)), { recursive: true });
      writeFileSync(join(dir, f), text);
    };
    git("init", "-q", "-b", "main");
    git("config", "user.email", "t@example.com");
    git("config", "user.name", "T");
    put("src/moved.ts", "MOVED one\nMOVED two\nMOVED three\n");
    git("add", "-A");
    git("commit", "-q", "-m", "a");
    const from = git("rev-parse", "HEAD").trim();
    put("tests/[id]/p.ts", "BRACKET\n");
    put("tests/i/p.ts", "PLAIN\n");
    put("tests/café.ts", "ACCENT\n");
    renameSync(join(dir, "src/moved.ts"), join(dir, "tests/moved.ts"));
    git("add", "-A");
    git("commit", "-q", "-m", "b");
    expect(committedFiles(dir, from).sort()).toEqual(
      ["src/moved.ts", "tests/[id]/p.ts", "tests/café.ts", "tests/i/p.ts", "tests/moved.ts"].sort(),
    );
    const d = diff(dir, from, ["tests/[id]/p.ts", "tests/café.ts", "tests/moved.ts"]);
    expect(d).toContain("PLAIN");
    expect(d).toContain("-MOVED one"); // the code that left src/ still shows
    expect(d).not.toMatch(/BRACKET|ACCENT|\+MOVED/);
    expect(diff(dir, from, committedFiles(dir, from))).toBe("");
    expect(diff(dir, from)).toContain("BRACKET");
  });

  it("knows lock files by their complete name", () => {
    for (const f of ["uv.lock", "web/pnpm-lock.yaml", "go.sum"])
      expect(LOCK_FILE.test(f)).toBe(true);
    for (const f of ["src/lock.ts", "my-uv.lock", "package.json", "uv.lock.md"])
      expect(LOCK_FILE.test(f)).toBe(false);
  });
});
