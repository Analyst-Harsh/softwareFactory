import { describe, expect, it } from "vitest";
import type { RunState, TokenUsage } from "../src/types.js";
import { fmtTokens, NONE } from "../src/ui/theme.js";
import {
  addTokens,
  agentBreakdown,
  branchLabel,
  breakdownTable,
  runReport,
  runTokensCell,
  summaryLines,
  tokenSummary,
  tokensFromUsage,
  tokensIn,
  tokensOut,
  tokensTotal,
  worktreeCell,
} from "../src/usage.js";

const tok = (
  inputTokens: number,
  outputTokens: number,
  cacheCreationTokens = 0,
  cacheReadTokens = 0,
): TokenUsage => ({ inputTokens, outputTokens, cacheCreationTokens, cacheReadTokens });

const ZEROS = tok(0, 0, 0, 0);

const ev = (type: string, agent?: string, data?: unknown) =>
  JSON.stringify({
    ts: "2026-01-01T00:00:00.000Z",
    runId: "r1",
    type,
    ...(agent === undefined ? {} : { agent }),
    ...(data === undefined ? {} : { data }),
  });

const fixture = () =>
  [
    ev("run_start"),
    ev("phase_start"),
    ev("agent_end", "planner", { tokens: tok(100, 50), costUsd: 0.5 }),
    ev("agent_start", "builder"),
    ev("agent_end", "builder", { tokens: tok(200, 80), costUsd: 1.25 }),
    ev("agent_end", "builder", { tokens: tok(300, 20), costUsd: 0.75 }),
  ].join("\n");

describe("fmtTokens (AC-13)", () => {
  it.each([
    [950, "950"],
    [1000, "1.0k"],
    [45249, "45.2k"],
    [1250000, "1.3M"],
    [1234567, "1.2M"],
    [0, "0"],
  ])("AC-13: fmtTokens(%d) = %s", (n, expected) => {
    expect(fmtTokens(n)).toBe(expected);
  });

  it("AC-13: NONE is an em dash", () => {
    expect(NONE).toBe("—");
  });
});

describe("tokensFromUsage (FR-1)", () => {
  it("FR-1: maps SDK usage fields to TokenUsage", () => {
    expect(
      tokensFromUsage({
        input_tokens: 100,
        output_tokens: 50,
        cache_creation_input_tokens: 20,
        cache_read_input_tokens: 30,
      }),
    ).toEqual(tok(100, 50, 20, 30));
  });

  it.each([[undefined], [null], [{}]])("FR-1: %j gives zeros", (u) => {
    expect(tokensFromUsage(u)).toEqual(ZEROS);
  });

  it("FR-1: non-number values count as zero", () => {
    expect(
      tokensFromUsage({
        input_tokens: "5",
        output_tokens: null,
        cache_creation_input_tokens: 7,
        cache_read_input_tokens: {},
      }),
    ).toEqual(tok(0, 0, 7, 0));
  });
});

describe("addTokens", () => {
  it("AC-3: sums field-wise", () => {
    expect(addTokens(tok(100, 50, 20, 30), tok(10, 5, 0, 0))).toEqual(tok(110, 55, 20, 30));
  });

  it("treats undefined on either side as zero", () => {
    const a = tok(1, 2, 3, 4);
    expect(addTokens(undefined, a)).toEqual(a);
    expect(addTokens(a, undefined)).toEqual(a);
    expect(addTokens()).toEqual(ZEROS);
  });

  it("does not mutate its inputs", () => {
    const a = tok(1, 2, 3, 4);
    const b = tok(10, 20, 30, 40);
    addTokens(a, b);
    expect(a).toEqual(tok(1, 2, 3, 4));
    expect(b).toEqual(tok(10, 20, 30, 40));
  });
});

describe("tokensIn / tokensOut / tokensTotal", () => {
  const t = tok(100, 50, 20, 30);

  it("tokensIn = input + cache creation + cache read", () => {
    expect(tokensIn(t)).toBe(150);
  });

  it("tokensOut = output", () => {
    expect(tokensOut(t)).toBe(50);
  });

  it("tokensTotal = in + out", () => {
    expect(tokensTotal(t)).toBe(200);
  });

  it.each([[undefined], [null], ["x"], [42]])("return 0 for non-object %j", (v) => {
    expect(tokensIn(v)).toBe(0);
    expect(tokensOut(v)).toBe(0);
    expect(tokensTotal(v)).toBe(0);
  });

  it("treat non-number fields as 0", () => {
    const bad = {
      inputTokens: "9",
      outputTokens: 5,
      cacheCreationTokens: null,
      cacheReadTokens: 2,
    };
    expect(tokensIn(bad)).toBe(2);
    expect(tokensOut(bad)).toBe(5);
    expect(tokensTotal(bad)).toBe(7);
  });
});

describe("agentBreakdown", () => {
  it("AC-9: aggregates per agent in order of first agent_end, with total", () => {
    const b = agentBreakdown(fixture());
    expect(b.rows).toHaveLength(2);
    expect(b.rows[0]).toMatchObject({ agent: "planner", runs: 1, tokensIn: 100, tokensOut: 50 });
    expect(b.rows[0]?.costUsd).toBeCloseTo(0.5);
    expect(b.rows[1]).toMatchObject({ agent: "builder", runs: 2, tokensIn: 500, tokensOut: 100 });
    expect(b.rows[1]?.costUsd).toBeCloseTo(2);
    expect(b.total).toMatchObject({ agent: "total", runs: 3, tokensIn: 600, tokensOut: 150 });
    expect(b.total.costUsd).toBeCloseTo(2.5);
    expect(b.skipped).toBe(0);
  });

  it("AC-9: blank lines and agent-less non-agent_end events are not skipped", () => {
    const b = agentBreakdown(`\n${fixture()}\n\n`);
    expect(b.skipped).toBe(0);
    expect(b.total.runs).toBe(3);
  });

  it("AC-11: agent_end without tokens keeps cost and zero tokens", () => {
    const b = agentBreakdown(ev("agent_end", "planner", { costUsd: 0.4 }));
    expect(b.rows).toHaveLength(1);
    expect(b.rows[0]).toMatchObject({ agent: "planner", runs: 1, tokensIn: 0, tokensOut: 0 });
    expect(b.rows[0]?.costUsd).toBeCloseTo(0.4);
    expect(b.skipped).toBe(0);
  });

  it("AC-11: missing costUsd counts as 0", () => {
    const b = agentBreakdown(ev("agent_end", "planner", { tokens: tok(10, 5) }));
    expect(b.rows[0]).toMatchObject({ runs: 1, tokensIn: 10, tokensOut: 5, costUsd: 0 });
  });

  it("AC-12: malformed lines and agent-less agent_end are skipped; valid lines still count", () => {
    const jsonl = [
      "not json",
      "42",
      '{"foo":1}',
      ev("agent_end", undefined, { tokens: tok(1, 1), costUsd: 1 }),
      ev("agent_end", "planner", { tokens: tok(100, 50), costUsd: 0.5 }),
    ].join("\n");
    const b = agentBreakdown(jsonl);
    expect(b.skipped).toBe(4);
    expect(b.rows).toHaveLength(1);
    expect(b.rows[0]).toMatchObject({ agent: "planner", runs: 1, tokensIn: 100, tokensOut: 50 });
    expect(b.total.runs).toBe(1);
  });

  it("AC-12: empty input gives no rows and nothing skipped", () => {
    const b = agentBreakdown("");
    expect(b.rows).toEqual([]);
    expect(b.total.runs).toBe(0);
    expect(b.skipped).toBe(0);
  });
});

describe("breakdownTable", () => {
  it("AC-9: header, one row per agent, then total", () => {
    expect(breakdownTable(agentBreakdown(fixture()))).toEqual([
      ["agent", "model", "runs", "tokens in", "tokens out", "cost"],
      ["planner", "—", "1", "100", "50", "$0.50"],
      ["builder", "—", "2", "500", "100", "$2.00"],
      ["total", "", "3", "600", "150", "$2.50"],
    ]);
  });

  it("uses fmtTokens for token cells", () => {
    const table = breakdownTable(
      agentBreakdown(ev("agent_end", "planner", { tokens: tok(45249, 1000), costUsd: 1 })),
    );
    expect(table[1]).toEqual(["planner", "—", "1", "45.2k", "1.0k", "$1.00"]);
  });

  it("lists every exact model an agent used", () => {
    const end = (model: string) => ev("agent_end", "planner", { model, costUsd: 1 });
    const jsonl = [end("claude-a-1"), end("claude-a-1"), end("claude-a-2")].join("\n");
    expect(breakdownTable(agentBreakdown(jsonl))[1]?.[1]).toBe("claude-a-1, claude-a-2");
  });
});

describe("runReport", () => {
  const on = (phase: string, type: string, agent: string | undefined, data: object) =>
    JSON.stringify({ ts: "t", runId: "r", type, phase, agent, data });
  const end = (phase: string, agent: string, costUsd: number) =>
    on(phase, "agent_end", agent, { costUsd });
  const verdict = (phase: string, agent: string, severity?: string) =>
    on(phase, "review", agent, { findings: severity ? [{ severity, issue: "bad\nedge" }] : [] });

  it("shows cost per step, the cause of each extra round, retries and questions", () => {
    const lines = runReport(
      [
        on("plan", "question", "planner", { questions: [{}, {}] }),
        on("plan", "question", "planner", { answers: {} }),
        end("plan", "planner", 1),
        end("plan", "arch", 0.5),
        end("plan", "sec", 0.25),
        verdict("plan", "arch", "P1"),
        verdict("plan", "sec", "P1"),
        end("plan", "planner", 1),
        end("plan", "arch", 0.5),
        verdict("plan", "arch", "P2"),
        on("build", "task", "api", { taskId: "T1", status: "retry" }),
        on("build", "log", undefined, { message: "Asked: Retry?\nAnswer: yes" }),
        end("build", "api", 0.75),
        "not json",
      ].join("\n"),
    );
    expect(lines).toEqual([
      "  by step:  plan $3.25 · build $0.75",
      "  extra review rounds: 1, caused by:",
      "    plan: P1 arch: bad edge",
      "  task retries: T1 ×1",
      "  you were asked: 2 question(s) by agents, 1 by the factory",
    ]);
  });

  it("counts no extra round when the planner only settles, or the user asks for changes", () => {
    const settled = [verdict("plan", "arch", "P1"), end("plan", "planner", 1)];
    const none = "  extra review rounds: 0";
    expect(runReport(settled.join("\n"))).toContain(none);
    const changed = [
      ...settled,
      on("approve", "gate", undefined, { status: "decided", decision: "changes" }),
      end("plan", "planner", 1),
      verdict("plan", "arch"),
    ];
    expect(runReport(changed.join("\n"))).toContain(none);
  });

  it("says nothing for a run without agent calls", () => expect(runReport("")).toEqual([]));
});

describe("runTokensCell", () => {
  it("AC-8: undefined shows the placeholder", () => {
    expect(runTokensCell(undefined)).toBe("—");
  });

  it("AC-8: shows compact total tokens", () => {
    expect(runTokensCell(tok(1000000, 234567))).toBe("1.2M");
  });
});

describe("tokenSummary", () => {
  it("AC-10: undefined shows the placeholder", () => {
    expect(tokenSummary(undefined)).toBe("—");
  });

  it("AC-10: shows total with in/out split", () => {
    expect(tokenSummary(tok(30000, 5100, 5000, 5100))).toBe("45.2k (in 40.1k / out 5.1k)");
  });
});

describe("run summary and worktree cell", () => {
  const WT = "/repo/.factory/worktrees/abc123";
  const base = (over: Partial<RunState> = {}): RunState =>
    ({
      id: "abc123",
      workflow: "build",
      requirement: "x",
      status: "done",
      createdAt: "2026-01-01T00:00:00.000Z",
      repoRoot: "/repo",
      worktree: WT,
      branch: "factory/abc123",
      baseRef: "a".repeat(40),
      phaseIndex: 0,
      sessions: {},
      artifacts: {},
      costUsd: 0,
      commands: {},
      gateDetails: {},
      ...over,
    }) as RunState;

  it("AC-4: done + removed worktree shows branch, review diff and 'removed'", () => {
    const lines = summaryLines(base({ worktreeRemoved: true }));
    expect(lines).toContain("  branch:   factory/abc123  ready to review");
    expect(lines).toContain("  review:   git diff aaaaaaaaaaaa...factory/abc123");
    expect(lines).toContain("  worktree: removed");
    expect(lines.some((l) => l.includes(WT))).toBe(false);
  });

  it("AC-4: done + kept worktree shows its path and the note", () => {
    const note = "worktree kept: it has uncommitted changes";
    const lines = summaryLines(base({ note }));
    const wt = lines.find((l) => l.startsWith("  worktree:")) ?? "";
    expect(wt).toContain(WT);
    expect(lines.join("\n")).toContain("uncommitted changes");
  });

  it("AC-4: paused run shows branch (not ready), worktree path and review line", () => {
    const lines = summaryLines(base({ status: "paused" }));
    expect(lines).toContain("  branch:   factory/abc123 (temporary)");
    expect(lines.join("\n")).not.toContain("ready to review");
    expect(lines).toContain(`  worktree: ${WT}`);
    expect(lines).toContain("  review:   git diff aaaaaaaaaaaa...factory/abc123");
  });

  it("branchLabel marks the name as temporary until the build starts", () => {
    const label = (over: Partial<RunState>) => branchLabel(base({ status: "running", ...over }));
    expect(label({})).toBe("factory/abc123 (temporary)");
    expect(label({ plannedBranch: "feat/x" })).toBe("factory/abc123 → feat/x");
    expect(label({ branch: "feat/x", plannedBranch: "feat/x" })).toBe("feat/x");
    expect(label({ status: "done" })).toBe("factory/abc123");
    expect(label({ build: { taskIndex: 0, lastTaskCommit: "a" } })).toBe("factory/abc123");
  });

  it("AC-5: worktreeCell is '(removed)' or the path", () => {
    expect(worktreeCell(base({ worktreeRemoved: true }))).toBe("(removed)");
    expect(worktreeCell(base())).toBe(WT);
  });
});
