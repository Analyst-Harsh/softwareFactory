import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { renderToString } from "ink";
import { createElement } from "react";
import { afterAll, describe, expect, it } from "vitest";
import type { FactoryEvent, Question } from "../src/types.js";
import { AnswersIO } from "../src/ui/AnswersIO.js";
import { Dashboard } from "../src/ui/Dashboard.js";
import { startGui } from "../src/ui/gui.js";
import {
  agentStats,
  describe as describeEvent,
  headerStats,
  initialState,
  LOG_CAP,
  reduce,
  visibleAgents,
} from "../src/ui/model.js";
import { modelBadge } from "../src/ui/theme.js";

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

  it("parallel tasks of the same builder get their own rows", () => {
    const b = (type: FactoryEvent["type"], taskId: string, data = {}) =>
      ev(type, { agent: "backend-builder", data: { taskId, ...data } });
    let s = reduce(init, b("agent_start", "T2"));
    s = reduce(s, b("agent_start", "T3"));
    s = reduce(s, b("tool_use", "T3", { tool: "Edit", summary: "src/util.js" }));
    s = reduce(s, b("agent_end", "T2", { ok: true, costUsd: 0.1 }));
    expect(s.agents["backend-builder · T2"]).toMatchObject({ status: "done", activity: "done" });
    expect(s.agents["backend-builder · T3"]).toMatchObject({
      status: "running",
      activity: "Edit src/util.js",
    });
    expect(visibleAgents(s)[0].name).toBe("backend-builder · T3"); // running first
  });

  it("caps the log and handles pause", () => {
    let s = init;
    for (let i = 0; i < LOG_CAP + 50; i++) s = reduce(s, ev("log", { data: { message: `m${i}` } }));
    expect(s.log.length).toBe(LOG_CAP);
    expect(s.log.at(-1)?.text).toBe(`m${LOG_CAP + 49}`);
    expect(reduce(s, { type: "pause" }).pausing).toBe(true);
  });
});

describe("dashboard view", () => {
  const long = Array.from({ length: 60 }, (_, i) => `word${i}`).join(" ");
  const view = (columns: number, rows: number, texts: string[]) => {
    let s = initialState({ title: "t", phases: [] });
    for (const text of texts)
      s = reduce(
        s,
        ev("agent_text", {
          agent: "ai-architect-reviewer",
          data: { role: "goldfish", model: "claude-opus-5-6", text },
        }),
      );
    const props = { state: s, columns, rows, keysActive: false, onPause: () => {} };
    return renderToString(createElement(Dashboard, props), { columns });
  };

  it.each([80, 120, 200])("shows a long log line in full at %i columns", (columns) => {
    const out = view(columns, 50, [long]);
    const log = out.slice(out.lastIndexOf("say"));
    for (const word of long.split(" ")) expect(log).toContain(word);
    for (const line of out.split("\n")) expect(line.length).toBeLessThanOrEqual(columns);
  });

  it.each([
    [80, 24],
    [90, 30],
    [100, 40],
    [130, 50],
  ])("fits a %ix%i window and keeps the newest line", (columns, rows) => {
    const names = ["clarify", "approve-requirements", "overview", "approve-overview", "plan"];
    const phases = [...names, "approve-plan", "build", "review"].map((id) => ({ id, type: "x" }));
    let s = initialState({ title: "t", phases });
    for (let i = 0; i < 30; i++)
      s = reduce(s, ev("agent_text", { agent: `agent-${i % 8}`, data: { text: long } }));
    s = reduce(s, ev("agent_text", { agent: "agent-1", data: { text: "NEWEST" } }));
    const props = { state: s, columns, rows, keysActive: false, onPause: () => {} };
    const out = renderToString(createElement(Dashboard, props), { columns });
    expect(out.split("\n").length).toBeLessThan(rows);
    expect(out.slice(out.lastIndexOf("say"))).toContain("NEWEST");
  });

  it("shows the agent's full name and its model", () => {
    const out = view(100, 40, ["hi"]);
    expect(out).toContain("Opus 5.6");
    expect(out.slice(out.lastIndexOf(":"))).toContain("ai-architect-reviewer");
  });

  it("modelBadge names the model and version", () => {
    const label = (id: string) => modelBadge(id).label;
    expect(label("claude-sonnet-5-6")).toBe("Sonnet 5.6");
    expect(label("claude-sonnet-5")).toBe("Sonnet 5");
    expect(label("claude-haiku-4-5-20251001")).toBe("Haiku 4.5");
    expect(label("claude-opus-4-20250514")).toBe("Opus 4");
    expect(label("claude-opus-4-6[1m]")).toBe("Opus 4.6");
    expect(label("my-gateway-model")).toBe("my-gateway-model");
  });
});

describe("dashboard tokens", () => {
  const tok = (i: number, o: number, cc = 0, cr = 0) => ({
    inputTokens: i,
    outputTokens: o,
    cacheCreationTokens: cc,
    cacheReadTokens: cr,
  });
  const init = () => initialState({ title: "t", phases: [] });
  const end = (agent: string, costUsd: number, tokens?: unknown, ok = true) =>
    ev("agent_end", { agent, data: { ok, costUsd, ...(tokens === undefined ? {} : { tokens }) } });

  it("AC-5: header totals sum tokens and cost across agents", () => {
    let s = init();
    s = reduce(s, end("a", 0.4, tok(10000, 5000)));
    s = reduce(s, end("b", 0.53, tok(20000, 2000, 1200, 0)));
    s = reduce(s, end("c", 0.3, tok(3000, 1000, 2000, 1000)));
    expect(s.totalTokens).toBe(45200);
    expect(headerStats(s)).toEqual({ cost: "$1.23", tokens: "45.2k tok" });
  });

  it("AC-6: per-agent tokens accumulate over multiple runs of the same agent", () => {
    let s = init();
    s = reduce(s, end("builder", 0.2, tok(6000, 2000)));
    s = reduce(s, end("builder", 0.22, tok(3000, 800, 500, 0)));
    expect(s.agents.builder.tokens).toBe(12300);
    expect(agentStats(s.agents.builder)).toBe("12.3k tok $0.42");
  });

  it("agentStats edge cases: empty, cost only, tokens only", () => {
    let s = reduce(init(), ev("agent_start", { agent: "x", data: { role: "r" } }));
    expect(s.agents.x.tokens).toBe(0);
    expect(agentStats(s.agents.x)).toBe("");
    const costOnly = reduce(s, end("x", 0.1));
    expect(agentStats(costOnly.agents.x)).toBe("$0.10");
    s = reduce(init(), ev("agent_start", { agent: "y", data: { role: "r" } }));
    s = reduce(s, end("y", 0, tok(800, 200)));
    expect(agentStats(s.agents.y)).toBe("1.0k tok");
  });

  it("missing or invalid data.tokens counts as 0", () => {
    let s = init();
    s = reduce(s, end("a", 0.1));
    s = reduce(s, end("a", 0.1, "garbage"));
    s = reduce(s, end("a", 0.1, null));
    s = reduce(s, end("a", 0.1, { inputTokens: "x" }));
    expect(s.totalTokens).toBe(0);
    expect(s.agents.a.tokens).toBe(0);
    expect(s.totalCost).toBeCloseTo(0.4);
  });

  it("FR-7: run_start seeds totals when resumed; absent fields leave 0", () => {
    let s = reduce(
      init(),
      ev("run_start", { data: { resumed: true, costUsd: 1, tokens: tok(800, 200) } }),
    );
    expect(s.totalCost).toBe(1);
    expect(s.totalTokens).toBe(1000);
    s = reduce(s, end("a", 0.5, tok(400, 100)));
    expect(headerStats(s)).toEqual({ cost: "$1.50", tokens: "1.5k tok" });

    const plain = reduce(init(), ev("run_start"));
    expect(plain.totalCost).toBe(0);
    expect(plain.totalTokens).toBe(0);
  });

  it("AC-7: describe() shows tokens and cost on agent_end", () => {
    expect(
      describeEvent(
        ev("agent_end", {
          agent: "a",
          data: { ok: true, costUsd: 0.42, tokens: tok(10000, 2300) },
        }),
      ),
    ).toEqual(["done", "12.3k tok $0.42"]);
    expect(
      describeEvent(ev("agent_end", { agent: "a", data: { ok: false, error: "boom" } })),
    ).toEqual(["failed", "boom"]);
    expect(
      describeEvent(ev("agent_end", { agent: "a", data: { ok: true, costUsd: 0.42 } })),
    ).toEqual(["done", "$0.42"]);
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
