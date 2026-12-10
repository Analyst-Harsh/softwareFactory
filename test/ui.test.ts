import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import type { FactoryEvent, Question } from "../src/types.js";
import { AnswersIO } from "../src/ui/AnswersIO.js";
import { startGui } from "../src/ui/gui.js";
import { initialState, LOG_CAP, reduce, visibleAgents } from "../src/ui/model.js";

const ev = (type: FactoryEvent["type"], extra: Partial<FactoryEvent> = {}): FactoryEvent => ({
  ts: new Date().toISOString(),
  runId: "r1",
  type,
  ...extra,
});
const tmp = mkdtempSync(join(tmpdir(), "ui-test-"));
afterAll(() => rmSync(tmp, { recursive: true, force: true }));

describe("dashboard reducer", () => {
  const init = initialState({
    title: "t",
    phases: [
      { id: "clarify", type: "agent" },
      { id: "plan", type: "egm" },
    ],
  });

  it("tracks phase status and rounds", () => {
    let s = reduce(init, ev("phase_start", { phase: "clarify" }));
    expect(s.phases[0].status).toBe("running");
    s = reduce(s, ev("phase_end", { phase: "clarify" }));
    s = reduce(s, ev("phase_start", { phase: "plan", data: { round: 2, maxRounds: 3 } }));
    expect(s.phases.map((p) => p.status)).toEqual(["done", "running"]);
    expect(s.phases[1]).toMatchObject({ round: 2, maxRounds: 3 });
    s = reduce(s, ev("phase_end", { phase: "plan", data: { ok: false } }));
    expect(s.phases[1].status).toBe("failed");
    expect(init.phases[0].status).toBe("pending"); // pure
  });

  it("tracks agents, activity and cost", () => {
    let s = reduce(init, ev("agent_start", { agent: "planner", data: { role: "elephant" } }));
    s = reduce(s, ev("tool_use", { agent: "planner", data: { tool: "Edit", summary: "plan.md" } }));
    expect(s.agents.planner).toMatchObject({
      status: "running",
      activity: "Edit plan.md",
      role: "elephant",
    });
    s = reduce(s, ev("agent_start", { agent: "architect", data: { role: "goldfish" } }));
    s = reduce(
      s,
      ev("review", {
        agent: "architect",
        data: { verdict: "pass", findings: [{ severity: "P2", issue: "x" }] },
      }),
    );
    s = reduce(s, ev("agent_end", { agent: "architect", data: { ok: true, costUsd: 0.25 } }));
    s = reduce(
      s,
      ev("agent_end", { agent: "planner", data: { ok: false, costUsd: 0.5, error: "boom" } }),
    );
    expect(s.agents.architect).toMatchObject({
      status: "done",
      activity: "pass · 0 blocking",
      costUsd: 0.25,
    });
    expect(s.agents.planner).toMatchObject({ status: "failed", activity: "boom" });
    expect(s.totalCost).toBeCloseTo(0.75);
    expect(visibleAgents(s).length).toBe(2);
  });

  it("caps the log and handles pause", () => {
    let s = init;
    for (let i = 0; i < LOG_CAP + 50; i++) s = reduce(s, ev("log", { data: { message: `m${i}` } }));
    expect(s.log.length).toBe(LOG_CAP);
    expect(s.log.at(-1)?.text).toBe(`m${LOG_CAP + 49}`);
    expect(reduce(s, { type: "pause" }).pausing).toBe(true);
  });
});

describe("AnswersIO", () => {
  const q = (question: string): Question => ({
    question,
    header: "h",
    options: [],
    multiSelect: false,
  });
  const write = (name: string, body: string) => {
    const p = join(tmp, name);
    writeFileSync(p, body);
    return p;
  };

  it("matches exact text, then case-insensitive substring, else lets the agent decide", async () => {
    const io = new AnswersIO(
      write(
        "a.yaml",
        'answers:\n  "Which database?": SQLite\n  "LANGUAGE": TypeScript\nautoApprove: true\nconfirm: true\n',
      ),
    );
    expect(
      await io.ask([q("Which database?"), q("What language should we use?"), q("Deploy where?")]),
    ).toEqual({
      "Which database?": "SQLite",
      "What language should we use?": "TypeScript",
      "Deploy where?": "Let the agent decide",
    });
    expect(await io.gate()).toEqual({ action: "approve" });
    expect(await io.confirm()).toBe(true);
  });

  it("quits gates and refuses confirms by default", async () => {
    const io = new AnswersIO(write("b.yaml", "answers: {}\n"));
    expect(await io.gate()).toEqual({ action: "quit" });
    expect(await io.confirm()).toBe(false);
  });
});

describe("gui server", () => {
  it("lists runs and streams existing events", async () => {
    const dir = join(tmp, "repo", ".factory", "runs", "abc123");
    mkdirSync(dir, { recursive: true });
    writeFileSync(
      join(dir, "state.json"),
      JSON.stringify({
        id: "abc123",
        workflow: "feature",
        requirement: "todo cli",
        status: "running",
        createdAt: "2026-01-01T00:00:00Z",
        costUsd: 1.5,
      }),
    );
    const lines = [ev("run_start"), ev("phase_start", { phase: "clarify" })].map((e) =>
      JSON.stringify(e),
    );
    writeFileSync(join(dir, "events.jsonl"), `${lines.join("\n")}\n`);

    const gui = await startGui({ repoRoot: join(tmp, "repo"), port: 0 });
    try {
      const runs = await (await fetch(`${gui.url}/api/runs`)).json();
      expect(runs).toMatchObject([{ id: "abc123", status: "running", costUsd: 1.5 }]);
      expect(await (await fetch(gui.url)).text()).toContain("<!DOCTYPE html>");

      const ac = new AbortController();
      const res = await fetch(`${gui.url}/api/events`, { signal: ac.signal });
      expect(res.headers.get("content-type")).toBe("text/event-stream");
      if (!res.body) throw new Error("no body");
      const reader = res.body.getReader();
      let text = "";
      while ((text.match(/^data: \{/gm) ?? []).length < 2)
        text += new TextDecoder().decode((await reader.read()).value);
      ac.abort();
      expect(text).toContain(`data: ${lines[0]}`);
      expect(text).toContain(`data: ${lines[1]}`);
      expect((await fetch(`${gui.url}/api/events?run=../etc`)).status).toBe(404);
    } finally {
      gui.close();
    }
  });
});
