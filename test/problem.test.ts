import { describe, expect, it } from "vitest";
import {
  agentError,
  clean,
  failureKey,
  keyLines,
  lastWords,
  layout,
  problemText,
  rowText,
  suggestedFix,
  wrap,
} from "../src/problem.js";
import type { Problem } from "../src/types.js";

const VENV =
  "warning: `VIRTUAL_ENV=/x/.venv` does not match the project environment path `.venv` and will be ignored";

describe("keyLines finds the cause in real tool output", () => {
  it("a missing file, not the environment warning above it", () => {
    const out = `${VENV}\nE902 No such file or directory (os error 2)\n--> tests/test_a.py:1:1\n\nFound 1 error.\n`;
    expect(keyLines(out).slice(0, 2)).toEqual([
      "E902 No such file or directory (os error 2)",
      "--> tests/test_a.py:1:1",
    ]);
  });

  it("a type checker's warning that fails the check, with its place", () => {
    const out = `All checks passed!\n${VENV}\nwarning[redundant-condition]: Condition is always truthy\n  --> tests/test_b.py:48:67\n   |\n48 |  assert match is None\ninfo: ...\n   --> stdlib/re.pyi:185:1\n186 | | class Match(Generic[AnyStr]):\n`;
    const lines = keyLines(out);
    expect(lines[0]).toContain("redundant-condition");
    expect(lines[1]).toContain("tests/test_b.py:48:67");
  });

  it("a missing command", () => {
    expect(keyLines("bash: pnpm: command not found\n")).toEqual(["bash: pnpm: command not found"]);
  });

  it("the last lines when nothing looks like an error, and never a clean count", () => {
    expect(keyLines("Found 0 errors\none\ntwo\n", 2)).toEqual(["one", "two"]);
  });
});

describe("problem text", () => {
  it("clean drops colors, progress lines and control characters", () => {
    expect(clean("\u001b[31mred\u001b[0m\n10%\r50%\rdone\r\n\u0007x\ty")).toBe("red\ndone\nx  y");
  });

  it("the same failure keeps its key when lines move, and another test does not", () => {
    const key = failureKey("FAILED test_case1 a.py:10:2 in 1.2s\n1 failed, 3 passed in 1.2s");
    expect(failureKey("FAILED test_case1 a.py:99 in 0.4s\n1 failed, 9 passed in 3s")).toEqual(key);
    expect(failureKey("FAILED test_case2 a.py:10:2 in 1.2s")).not.toEqual(key);
  });

  it("agent errors and answers read like sentences", () => {
    expect(agentError("error_max_turns", { maxTurns: 60 })).toContain("steps (limit: 60)");
    expect(agentError("boom")).toBe("boom");
    expect(suggestedFix("text\nFIX: tell me the module \n")).toBe("tell me the module");
    expect(lastWords("one\n\ntwo\n\nthree\nCHECK: x\nFIX: y")).toBe("… two\nthree");
  });

  it("wrap keeps indentation and splits only words that are too long", () => {
    expect(wrap("  ab cd ef", 6)).toEqual(["  ab", "cd ef"]);
    expect(wrap("abcdefgh", 3)).toEqual(["abc", "def", "gh"]);
  });
});

const sample: Problem = {
  what: "Task T5 wrote no files",
  cause: [
    "test-builder ran out of steps (limit: 60) before it finished",
    "E902 No such file or directory (os error 2)",
    "--> tests/test_export.py:1:1",
  ],
  where: "build · T5 Tests for the export · test-builder",
  command: "ruff check tests/test_export.py",
  tried: "3 tries: the first and 2 retries",
  says: {
    agent: "test-builder",
    text: "I read the export module but could not find the date helper that the task card names, so I had not started on the test file yet.",
  },
  fixes: [
    "test-builder suggests: tell me which module holds the date helper",
    "It ran out of steps: [r] lets it carry on from where it stopped",
    "Or fix it yourself in .factory/worktrees/a1b2c3, then choose [r]",
  ],
  choices: [
    { action: "message", label: "Write a message to test-builder, then 2 fresh retries" },
    { action: "retry", label: "Let test-builder try again" },
    {
      action: "accept",
      label: "Accept: continue without T5 (T6 and T7 need it)",
      confirm: "The run continues without T5.",
    },
    { action: "pause", label: "Pause the run (T5 starts over on resume)" },
  ],
  no: "pause",
  file: "/r/problems/1.txt",
};

describe("layout", () => {
  it("shows everything in an 80x24 window", () => {
    const rows = layout(sample, 76, 21);
    expect(rows.length).toBeLessThanOrEqual(21);
    expect(rows.map(rowText).join("\n")).not.toContain("… [v]");
  });

  it.each([
    [40, 12],
    [76, 15],
    [76, 18],
    [120, 40],
  ])("fits %i columns and keeps the title, the cause and every choice", (width, height) => {
    const long = { ...sample, cause: Array.from({ length: 40 }, (_, i) => `error line ${i}`) };
    const rows = layout(long, width, height);
    const text = rows.map(rowText).join("\n");
    for (const r of rows) expect(rowText(r).length).toBeLessThanOrEqual(width);
    for (const part of ["PROBLEM · Task T5", "error line 0", "[m]", "[r]", "[a]", "[p]", "[v]"])
      expect(text).toContain(part);
    expect(text).toContain("… [v]"); // says that something was left out
    if (height >= 18) expect(rows.length).toBeLessThanOrEqual(height);
  });

  it("the plain form has the sections but no keys", () => {
    expect(problemText(sample)).toContain("Cause       test-builder ran out");
    expect(problemText(sample)).toContain("Possible fixes");
    expect(problemText(sample)).not.toContain("[a]");
  });
});
