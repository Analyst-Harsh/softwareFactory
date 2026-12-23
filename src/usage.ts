import type { RunState, TokenUsage } from "./types.js";
import { fmtCost, fmtTokens, NONE } from "./ui/theme.js";

export const ZERO_TOKENS: TokenUsage = Object.freeze({
  inputTokens: 0,
  outputTokens: 0,
  cacheCreationTokens: 0,
  cacheReadTokens: 0,
});

export interface AgentUsageRow {
  agent: string;
  models: string[]; // exact versions
  runs: number;
  tokensIn: number;
  tokensOut: number;
  costUsd: number;
}

const isObj = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

const num = (v: unknown): number => (typeof v === "number" && Number.isFinite(v) ? v : 0);

export function tokensFromUsage(u: unknown): TokenUsage {
  if (!isObj(u)) return { ...ZERO_TOKENS };
  return {
    inputTokens: num(u.input_tokens),
    outputTokens: num(u.output_tokens),
    cacheCreationTokens: num(u.cache_creation_input_tokens),
    cacheReadTokens: num(u.cache_read_input_tokens),
  };
}

export function addTokens(a?: TokenUsage, b?: TokenUsage): TokenUsage {
  const x = a ?? ZERO_TOKENS;
  const y = b ?? ZERO_TOKENS;
  return {
    inputTokens: x.inputTokens + y.inputTokens,
    outputTokens: x.outputTokens + y.outputTokens,
    cacheCreationTokens: x.cacheCreationTokens + y.cacheCreationTokens,
    cacheReadTokens: x.cacheReadTokens + y.cacheReadTokens,
  };
}

export function tokensIn(t?: unknown): number {
  if (!isObj(t)) return 0;
  return num(t.inputTokens) + num(t.cacheCreationTokens) + num(t.cacheReadTokens);
}

export function tokensOut(t?: unknown): number {
  return isObj(t) ? num(t.outputTokens) : 0;
}

export function tokensTotal(t?: unknown): number {
  return tokensIn(t) + tokensOut(t);
}

export function agentBreakdown(jsonl: string): {
  rows: AgentUsageRow[];
  total: AgentUsageRow;
  skipped: number;
} {
  const byAgent = new Map<string, AgentUsageRow>();
  let skipped = 0;
  for (const line of jsonl.split("\n")) {
    if (line.trim() === "") continue;
    let ev: unknown;
    try {
      ev = JSON.parse(line);
    } catch {
      skipped++;
      continue;
    }
    if (!isObj(ev) || typeof ev.type !== "string") {
      skipped++;
      continue;
    }
    if (ev.type !== "agent_end") continue;
    if (typeof ev.agent !== "string" || ev.agent === "") {
      skipped++;
      continue;
    }
    const data = isObj(ev.data) ? ev.data : {};
    let row = byAgent.get(ev.agent);
    if (!row) {
      row = { agent: ev.agent, models: [], runs: 0, tokensIn: 0, tokensOut: 0, costUsd: 0 };
      byAgent.set(ev.agent, row);
    }
    row.runs += 1;
    if (typeof data.model === "string" && !row.models.includes(data.model))
      row.models.push(data.model);
    row.tokensIn += tokensIn(data.tokens);
    row.tokensOut += tokensOut(data.tokens);
    row.costUsd += typeof data.costUsd === "number" ? data.costUsd : 0;
  }
  const rows = [...byAgent.values()];
  const total: AgentUsageRow = {
    agent: "total",
    models: [],
    runs: 0,
    tokensIn: 0,
    tokensOut: 0,
    costUsd: 0,
  };
  for (const r of rows) {
    total.runs += r.runs;
    total.tokensIn += r.tokensIn;
    total.tokensOut += r.tokensOut;
    total.costUsd += r.costUsd;
  }
  return { rows, total, skipped };
}

export function breakdownTable(b: { rows: AgentUsageRow[]; total: AgentUsageRow }): string[][] {
  const fmt = (r: AgentUsageRow) => [
    r.agent,
    r === b.total ? "" : r.models.join(", ") || NONE, // older runs did not record it
    String(r.runs),
    fmtTokens(r.tokensIn),
    fmtTokens(r.tokensOut),
    fmtCost(r.costUsd),
  ];
  return [
    ["agent", "model", "runs", "tokens in", "tokens out", "cost"],
    ...b.rows.map(fmt),
    fmt(b.total),
  ];
}

/** Where the money went and what made the run longer, from its events. */
export function runReport(jsonl: string): string[] {
  const cost = new Map<string, number>();
  const reviewers = new Set<string>();
  const open = new Map<string, { why: string; revised: boolean }>(); // phase -> its last blocking finding
  const rounds: string[] = [];
  const retries = new Map<string, number>();
  let byAgents = 0;
  let byFactory = 0;
  for (const line of jsonl.split("\n")) {
    let ev: unknown;
    try {
      ev = JSON.parse(line);
    } catch {
      continue;
    }
    if (!isObj(ev)) continue;
    const data = isObj(ev.data) ? ev.data : {};
    const phase = String(ev.phase ?? "");
    const agent = String(ev.agent ?? "");
    const last = open.get(phase);
    if (ev.type === "agent_end") {
      cost.set(phase, (cost.get(phase) ?? 0) + num(data.costUsd));
      if (last && !reviewers.has(`${phase}:${agent}`)) last.revised = true;
    } else if (ev.type === "review") {
      reviewers.add(`${phase}:${agent}`);
      if (last?.revised) {
        rounds.push(`    ${phase}: ${last.why}`);
        open.delete(phase);
      }
      const findings = Array.isArray(data.findings) ? data.findings.filter(isObj) : [];
      const f = findings.find((x) => x.severity === "P0" || x.severity === "P1");
      if (f && !open.has(phase)) {
        const issue = String(f.issue).replace(/\s+/g, " ");
        const short = issue.length > 140 ? `${issue.slice(0, 139)}…` : issue;
        open.set(phase, { why: `${f.severity} ${agent}: ${short}`, revised: false });
      }
    } else if (ev.type === "gate" && data.decision === "changes") {
      open.clear(); // the next round is the user's request, not a finding
    } else if (ev.type === "task" && data.status === "retry") {
      const id = String(data.taskId);
      retries.set(id, (retries.get(id) ?? 0) + 1);
    } else if (ev.type === "question" && Array.isArray(data.questions)) {
      byAgents += data.questions.length;
    } else if (
      (ev.type === "problem" && data.status === "answered") ||
      (ev.type === "log" && String(data.message).startsWith("Asked: ")) // runs before problem events
    ) {
      byFactory++;
    }
  }
  if (!cost.size) return [];
  const steps = [...cost].map(([p, c]) => `${p} ${fmtCost(c)}`).join(" · ");
  const again = [...retries].map(([id, n]) => `${id} ×${n}`).join(", ");
  return [
    `  by step:  ${steps}`,
    `  extra review rounds: ${rounds.length}${rounds.length ? ", caused by:" : ""}`,
    ...rounds,
    ...(again ? [`  task retries: ${again}`] : []),
    `  you were asked: ${byAgents} question(s) by agents, ${byFactory} by the factory`,
  ];
}

export function runTokensCell(t?: unknown): string {
  return isObj(t) ? fmtTokens(tokensTotal(t)) : NONE;
}

export function tokenSummary(t?: unknown): string {
  if (!isObj(t)) return NONE;
  return `${fmtTokens(tokensTotal(t))} (in ${fmtTokens(tokensIn(t))} / out ${fmtTokens(tokensOut(t))})`;
}

/** The run's branch; until the build starts it only has a temporary name. */
export function branchLabel(s: RunState): string {
  if (s.branch !== `factory/${s.id}` || s.build || s.status === "done") return s.branch;
  return s.plannedBranch ? `${s.branch} → ${s.plannedBranch}` : `${s.branch} (temporary)`;
}

export function summaryLines(s: RunState): string[] {
  const open = s.openFindings ?? [];
  const notes = open.length ? ["  review notes (not fixed):", ...open.map((f) => `    ${f}`)] : [];
  const unfinished = Object.entries(s.build?.unfinished ?? {});
  if (unfinished.length)
    notes.unshift("  ⚠ left failing:", ...unfinished.map(([id, why]) => `    ${id}: ${why}`));
  const review = `  review:   git diff ${s.baseRef.slice(0, 12)}...${s.branch}`;
  if (s.status === "done") {
    return [
      `  branch:   ${s.branch}  ready to review`,
      review,
      s.worktreeRemoved
        ? "  worktree: removed"
        : `  worktree: ${s.worktree}${s.note ? `  (${s.note})` : ""}`,
      ...notes,
    ];
  }
  return [`  branch:   ${branchLabel(s)}`, `  worktree: ${s.worktree}`, review, ...notes];
}

export function worktreeCell(s: RunState): string {
  return s.worktreeRemoved ? "(removed)" : s.worktree;
}
