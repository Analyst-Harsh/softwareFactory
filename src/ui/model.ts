// Pure dashboard reducer: FactoryEvents -> view state. No I/O here.
import type { FactoryEvent, Finding } from "../types.js";
import { tokensTotal } from "../usage.js";
import { fmtCost, fmtTokens } from "./theme.js";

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
  tokens: number;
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
  totalTokens: number;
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
    totalTokens: 0,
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
      if (d.ok === false) return ["failed", str(d.error)];
      if (d.tokens && typeof d.tokens === "object")
        return ["done", `${fmtTokens(tokensTotal(d.tokens))} tok ${fmtCost(num(d.costUsd) ?? 0)}`];
      return ["done", fmtCost(num(d.costUsd) ?? 0)];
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
  if (e.type === "run_start") {
    Object.assign(next, { pausing: false, runId: e.runId });
    if (typeof d.costUsd === "number") next.totalCost = d.costUsd;
    if (d.tokens && typeof d.tokens === "object") next.totalTokens = tokensTotal(d.tokens);
  }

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
    // One row per agent, or per agent + task when builders run tasks in parallel.
    const key = d.taskId ? `${e.agent} · ${str(d.taskId)}` : e.agent;
    const prev = s.agents[key];
    const [label, text] = describe(e);
    const a: AgentView = {
      name: key,
      role: (d.role as AgentView["role"]) ?? prev?.role,
      status: prev?.status ?? "running",
      activity: prev?.activity ?? "",
      costUsd: prev?.costUsd ?? 0,
      tokens: prev?.tokens ?? 0,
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
      const t = tokensTotal(d.tokens);
      a.tokens += t;
      next.totalTokens = s.totalTokens + t;
      a.status = d.ok === false ? "failed" : "done";
      if (d.ok === false) a.activity = str(d.error) || "failed";
      else if (!a.activity.includes("blocking")) a.activity = "done";
    }
    next.agents = { ...s.agents, [key]: a };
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

export function headerStats(s: DashState): { cost: string; tokens: string } {
  return { cost: fmtCost(s.totalCost), tokens: `${fmtTokens(s.totalTokens)} tok` };
}

export function agentStats(a: AgentView): string {
  return [a.tokens > 0 ? `${fmtTokens(a.tokens)} tok` : "", a.costUsd > 0 ? fmtCost(a.costUsd) : ""]
    .filter(Boolean)
    .join(" ");
}
