import { relative, resolve } from "node:path";
import {
  type CanUseTool,
  type HookCallback,
  type Options,
  type PreToolUseHookInput,
  query,
  type SDKMessage,
} from "@anthropic-ai/claude-agent-sdk";
import { isLockedPath } from "./config.js";
import type { AgentDef, FactoryEvent, HumanIO, Question, TokenUsage } from "./types.js";
import { tokensFromUsage, ZERO_TOKENS } from "./usage.js";

export interface RunAgentOptions {
  agent: AgentDef;
  prompt: string;
  cwd: string;
  runId: string;
  phase: string;
  emit: (e: Omit<FactoryEvent, "ts" | "runId">) => void;
  io: HumanIO;
  schema?: Record<string, unknown>;
  resume?: string;
  interactive?: boolean;
  maxQuestionRounds?: number;
  lockedPaths?: string[];
  sandbox?: { enabled: boolean; allowedDomains: string[] };
}

export interface AgentResult<T = unknown> {
  ok: boolean;
  output?: T;
  text: string;
  sessionId?: string;
  costUsd: number;
  tokens?: TokenUsage;
  error?: string;
}

export type RunAgent = <T = unknown>(o: RunAgentOptions) => Promise<AgentResult<T>>;

type QueryFn = (p: { prompt: string; options?: Options }) => AsyncIterable<SDKMessage>;
let queryImpl: QueryFn = query;
/** Test seam: feed a fake message stream. Call with no argument to restore the real SDK. */
export function setQueryImpl(fn?: QueryFn): void {
  queryImpl = fn ?? query;
}

const ASK = "AskUserQuestion";
/** Last total_cost_usd seen per session: a resumed session's result total includes its earlier turns. */
// ponytail: in-process only, so the first resume after a process restart over-counts once; persist in RunState if that matters
const sessionCost = new Map<string, number>();
const WRITE_TOOLS = "Write|Edit|MultiEdit|NotebookEdit";
const cut = (s: string, n: number) => (s.length > n ? `${s.slice(0, n)}…` : s);

function summarize(input: Record<string, unknown>): string {
  const v =
    input.file_path ??
    input.notebook_path ??
    input.command ??
    input.pattern ??
    input.url ??
    input.description;
  return cut(typeof v === "string" ? v : JSON.stringify(input), 120);
}

export const runAgent: RunAgent = async <T = unknown>(
  o: RunAgentOptions,
): Promise<AgentResult<T>> => {
  const { agent, cwd } = o;
  const emit = (type: FactoryEvent["type"], data?: Record<string, unknown>) =>
    o.emit({ type, phase: o.phase, agent: agent.name, data });
  const tools = agent.tools.filter((t) => t !== ASK);
  let rounds = 0;
  let sessionId: string | undefined;
  let costUsd = 0;
  let tokens: TokenUsage = { ...ZERO_TOKENS };

  const canUseTool: CanUseTool = async (name, input) => {
    if (name === ASK) {
      if (!o.interactive)
        return {
          behavior: "deny",
          message: "No user is available: decide yourself and document assumptions.",
        };
      if (rounds >= (o.maxQuestionRounds ?? 3))
        return {
          behavior: "deny",
          message:
            "Question limit reached: make reasonable assumptions and document them under 'Assumptions'.",
        };
      rounds++;
      const questions = input.questions as Question[];
      emit("question", { questions });
      const answers = await o.io.ask(questions);
      emit("question", { answers });
      return { behavior: "allow", updatedInput: { ...input, answers } };
    }
    if (tools.includes(name)) return { behavior: "allow", updatedInput: input };
    emit("log", { message: `denied tool ${name}`, tool: name });
    return { behavior: "deny", message: `Tool ${name} is not allowed for agent ${agent.name}.` };
  };

  const lockHook: HookCallback = async (input) => {
    const ti = ((input as PreToolUseHookInput).tool_input ?? {}) as Record<string, unknown>;
    const p = ti.file_path ?? ti.notebook_path;
    if (typeof p !== "string" || !o.lockedPaths?.length) return {};
    const rel = relative(cwd, resolve(cwd, p));
    if (rel.startsWith("..") || !isLockedPath(rel, o.lockedPaths)) return {};
    emit("log", { message: `blocked write to locked path ${rel}` });
    return {
      hookSpecificOutput: {
        hookEventName: "PreToolUse",
        permissionDecision: "deny",
        permissionDecisionReason: `${rel} is locked (tests are owned by the test builder). Do not modify it.`,
      },
    };
  };

  const options: Options = {
    cwd,
    systemPrompt: { type: "preset", preset: "claude_code", append: agent.prompt },
    settingSources: ["project"],
    model: agent.model,
    maxTurns: agent.maxTurns,
    maxBudgetUsd: agent.budgetUsd,
    tools: o.interactive ? [...tools, ASK] : tools,
    // No allowedTools: they would auto-approve and bypass canUseTool. canUseTool allows the agent's tools itself.
    canUseTool,
    resume: o.resume,
  };
  if (o.schema) options.outputFormat = { type: "json_schema", schema: o.schema };
  if (o.lockedPaths?.length)
    options.hooks = { PreToolUse: [{ matcher: WRITE_TOOLS, hooks: [lockHook] }] };
  if (o.sandbox?.enabled)
    options.sandbox = {
      enabled: true,
      failIfUnavailable: false,
      network: { allowedDomains: o.sandbox.allowedDomains },
    };

  let result: AgentResult<T> = {
    ok: false,
    text: "",
    costUsd: 0,
    tokens,
    error: "no result message",
  };
  try {
    for await (const msg of queryImpl({ prompt: o.prompt, options })) {
      if (msg.type === "system" && msg.subtype === "init") {
        sessionId = msg.session_id;
        emit("agent_start", { sessionId, resumed: !!o.resume });
      } else if (msg.type === "assistant") {
        for (const b of msg.message.content) {
          if (b.type === "text" && b.text.trim()) emit("agent_text", { text: cut(b.text, 300) });
          else if (b.type === "tool_use")
            emit("tool_use", {
              tool: b.name,
              summary: summarize((b.input ?? {}) as Record<string, unknown>),
            });
        }
      } else if (msg.type === "result") {
        sessionId ??= msg.session_id;
        tokens = tokensFromUsage((msg as { usage?: unknown }).usage);
        const total = msg.total_cost_usd ?? 0;
        costUsd = Math.max(0, total - (o.resume ? (sessionCost.get(o.resume) ?? 0) : 0));
        if (sessionId) sessionCost.set(sessionId, Math.max(total, sessionCost.get(sessionId) ?? 0));
        if (msg.subtype === "success") {
          const output = msg.structured_output as T | undefined;
          const missing = o.schema && output === undefined;
          result = {
            ok: !msg.is_error && !missing,
            output,
            text: msg.result,
            sessionId,
            costUsd,
            tokens,
            error: msg.is_error ? "is_error" : missing ? "no structured output" : undefined,
          };
        } else {
          result = {
            ok: false,
            text: msg.errors.join("\n"),
            sessionId,
            costUsd,
            tokens,
            error: msg.subtype,
          };
        }
      }
    }
  } catch (e) {
    result = {
      ok: false,
      text: "",
      sessionId,
      costUsd,
      tokens,
      error: e instanceof Error ? e.message : String(e),
    };
  }
  try {
    emit("agent_end", {
      ok: result.ok,
      costUsd: result.costUsd,
      tokens: result.tokens ?? ZERO_TOKENS,
      error: result.error,
    });
  } catch {}
  return result;
};
