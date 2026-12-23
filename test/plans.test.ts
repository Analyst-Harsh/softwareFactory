import { describe, expect, it } from "vitest";
import { lengthProblems, limitText, PLAN_SECTIONS, planFormatProblems } from "../src/prompts.js";
import { errorEntry } from "../src/state.js";
import type { FactoryEvent } from "../src/types.js";
import { editorCommand } from "../src/ui/files.js";

const good = `${PLAN_SECTIONS.map((s) => `## ${s}\ntext`).join("\n\n")}\n\n\`\`\`mermaid\nflowchart LR\n\`\`\`\n`;

describe("plan format", () => {
  it("accepts every section in order with a diagram", () => {
    expect(planFormatProblems(good)).toEqual([]);
  });

  it("limits lines and words, with a little slack", () => {
    expect(lengthProblems("plan.md", "x\n".repeat(105))).toEqual([]);
    expect(lengthProblems("plan.md", "x\n".repeat(150))[0]).toMatch(/too long: 150 lines.*100/);
    expect(lengthProblems("plan.md", "word ".repeat(1500))[0]).toMatch(/1500 words.*1000/);
    expect(lengthProblems("overview.md", "x\n".repeat(100))).toHaveLength(1);
    expect(lengthProblems("requirements.md", "word ".repeat(2000))).toHaveLength(1);
    expect(lengthProblems("notes.md", "x\n".repeat(900))).toEqual([]); // no limit set
    expect(planFormatProblems(good + "x\n".repeat(150))).toHaveLength(1);
  });

  it("asks for a fifth less than it accepts, because agents run over", () => {
    expect(limitText("requirements.md")).toContain("80 lines and 960 words");
    expect(lengthProblems("requirements.md", "word ".repeat(1200))).toEqual([]);
    expect(lengthProblems("requirements.md", "word ".repeat(1400))[0]).toContain("960 words");
    expect(limitText("notes.md")).toBe("");
  });

  it("names what is missing or out of order", () => {
    expect(planFormatProblems(good.replace("## Risks\n", ""))).toEqual(['missing section "Risks"']);
    expect(planFormatProblems(good.replace("```mermaid", "```"))[0]).toContain("diagram");
    const swapped = good.replace("## Steps", "## X").replace("## Risks", "## Steps");
    expect(planFormatProblems(swapped.replace("## X", "## Risks"))).toEqual([
      "sections are out of order",
    ]);
  });
});

describe("editorCommand", () => {
  it("prefers the user's editor, then VS Code, then vi", () => {
    expect(editorCommand({ VISUAL: "nano", EDITOR: "vim" }, true)).toBe("nano");
    expect(editorCommand({ EDITOR: "vim" }, true)).toBe("vim");
    expect(editorCommand({}, true)).toBe("code --wait");
    expect(editorCommand({}, false)).toBe("vi");
  });
});

describe("errorEntry", () => {
  const ev = (e: Partial<FactoryEvent>): FactoryEvent =>
    ({ ts: "2026-01-01T00:00:00Z", runId: "r", phase: "build", ...e }) as FactoryEvent;

  it("says when, at which step and task, who and why", () => {
    const text = errorEntry(
      ev({
        type: "task",
        agent: "b",
        data: { taskId: "T2", status: "retry", attempt: 1, reason: "BOOM" },
      }),
    );
    for (const part of ["2026-01-01T00:00:00Z", "phase build", "task T2", "b", "retry", "BOOM"])
      expect(text).toContain(part);
  });

  it("includes blocking review findings, but not minor ones", () => {
    const review = (severity: string) =>
      ev({
        type: "review",
        agent: "code-reviewer",
        data: { verdict: "changes", findings: [{ severity, issue: "ISSUE", file: "a.ts" }] },
      });
    expect(errorEntry(review("P1"))).toMatch(/code-reviewer\nP1 ISSUE \(a.ts\)/);
    expect(errorEntry(review("P2"))).toBeUndefined();
  });

  it("keeps the details of a failed agent call and ignores normal events", () => {
    const failed = ev({
      type: "agent_end",
      agent: "b",
      data: { ok: false, error: "E", detail: "D" },
    });
    expect(errorEntry(failed)).toMatch(/E\nD/);
    expect(errorEntry(ev({ type: "agent_end", data: { ok: true } }))).toBeUndefined();
    expect(errorEntry(ev({ type: "log", data: { message: "fine" } }))).toBeUndefined();
    expect(errorEntry(ev({ type: "task", data: { status: "done" } }))).toBeUndefined();
  });
});
