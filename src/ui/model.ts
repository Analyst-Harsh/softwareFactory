// Pure dashboard reducer: FactoryEvents -> view state. No I/O here.
import type { FactoryEvent, Finding } from "../types.js";
import { fmtCost } from "./theme.js";

export type PhaseStatus = "pending" | "running" | "done" | "failed";
export interface PhaseView {
  id: string;
  type: string;
  status: PhaseStatus;
  round?: number;
  maxRounds?: number;
}
export interface AgentView {
  name: string;
  role?: "elephant" | "goldfish";
  status: "running" | "done" | "failed";
  activity: string;
  costUsd: number;
  updatedAt: string;
}
export interface LogLine {
  ts: string;
  agent?: string;
  label: string; // tool name or event kind
  text: string;
}
export interface DashState {
  title: string;
  runId?: string;
  phases: PhaseView[];
  agents: Record<string, AgentView>;
  log: LogLine[];
  totalCost: number;
  startedAt: number;
  pausing: boolean;
}

export const LOG_CAP = 200;

export function initialState(o: {
  title: string;
  runId?: string;
  phases: { id: string; type: string }[];
  now?: number;
}): DashState {
  return {
    title: o.title,
    runId: o.runId,
    phases: o.phases.map((p) => ({ ...p, status: "pending" })),
    agents: {},
    log: [],
    totalCost: 0,
    startedAt: o.now ?? Date.now(),
    pausing: false,
  };
}

const str = (v: unknown) => (v == null ? "" : String(v));
const num = (v: unknown) => (typeof v === "number" ? v : undefined);

/** One-line description of an event: [label, text]. Shared by the dashboard log and plain/answers output. */
export function describe(e: FactoryEvent): [string, string] {
  const d = e.data ?? {};
  switch (e.type) {
    case "tool_use":
      return [str(d.tool), str(d.summary)];
    case "agent_text":
      return ["say", str(d.text).split("\n")[0]];
    case "agent_start":
      return ["start", ""];
    case "agent_end":
      return d.ok === false ? ["failed", str(d.error)] : ["done", fmtCost(num(d.costUsd) ?? 0)];
    case "phase_start":
    case "phase_end":
      return [e.type === "phase_start" ? "phase" : "phase✓", str(e.phase)];
    case "review": {
      const f = (d.findings as Finding[] | undefined) ?? [];
      return [
        "review",
        `${str(d.verdict)} · ${f.filter((x) => x.severity === "P0" || x.severity === "P1").length} blocking`,
      ];
    }
    case "task":
      return ["task", `${str(d.taskId)} ${str(d.status)}`.trim()];
    default:
      return [
        e.type,
        str(d.message ?? d.title ?? d.text ?? (e.data ? JSON.stringify(e.data) : "")),
      ];
  }
}

export type Action = FactoryEvent | { type: "pause" };

export function reduce(s: DashState, a: Action): DashState {
  if (a.type === "pause") return { ...s, pausing: true };
  const e = a;
  const d = e.data ?? {};
  const next: DashState = { ...s };
  if (e.type === "run_start") Object.assign(next, { pausing: false, runId: e.runId });

  if ((e.type === "phase_start" || e.type === "phase_end") && e.phase) {
    const failed = d.ok === false || d.status === "failed";
    const status: PhaseStatus = e.type === "phase_start" ? "running" : failed ? "failed" : "done";
    const found = s.phases.some((p) => p.id === e.phase);
    const base = found
      ? s.phases
      : [...s.phases, { id: e.phase, type: str(d.type) || "agent", status: "pending" as const }];
    next.phases = base.map((p) =>
      p.id === e.phase
        ? {
            ...p,
            status,
            round: num(d.round) ?? p.round,
            maxRounds: num(d.maxRounds) ?? p.maxRounds,
          }
        : p,
    );
  }

  if (
    e.agent &&
    ["agent_start", "tool_use", "agent_text", "agent_end", "review"].includes(e.type)
  ) {
    const prev = s.agents[e.agent];
    const [label, text] = describe(e);
    const a: AgentView = {
      name: e.agent,
      role: (d.role as AgentView["role"]) ?? prev?.role,
      status: prev?.status ?? "running",
      activity: prev?.activity ?? "",
      costUsd: prev?.costUsd ?? 0,
      updatedAt: e.ts,
    };
    if (e.type === "agent_start") Object.assign(a, { status: "running", activity: "starting…" });
    else if (e.type === "tool_use") a.activity = `${label} ${text}`.trim();
    else if (e.type === "agent_text") a.activity = text;
    else if (e.type === "review") a.activity = text;
    else if (e.type === "agent_end") {
      const cost = num(d.costUsd) ?? 0;
      a.costUsd += cost;
      next.totalCost = s.totalCost + cost;
      a.status = d.ok === false ? "failed" : "done";
      if (d.ok === false) a.activity = str(d.error) || "failed";
      else if (!a.activity.includes("blocking")) a.activity = "done";
    }
    next.agents = { ...s.agents, [e.agent]: a };
  }

  const [label, text] = describe(e);
  next.log = [...s.log, { ts: e.ts, agent: e.agent, label, text }].slice(-LOG_CAP);
  return next;
}

/** Running agents first, then most recently updated; capped. */
export function visibleAgents(s: DashState, max = 6): AgentView[] {
  return Object.values(s.agents)
    .sort(
      (a, b) =>
        Number(b.status === "running") - Number(a.status === "running") ||
        b.updatedAt.localeCompare(a.updatedAt),
    )
    .slice(0, max);
}
