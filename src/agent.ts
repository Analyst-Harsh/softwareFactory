import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join, relative, resolve } from "node:path";
import {
  type CanUseTool,
  type HookCallback,
  type Options,
  type PreToolUseHookInput,
  query,
  type SDKMessage,
} from "@anthropic-ai/claude-agent-sdk";
import { blockedCommands, isLockedPath, loadGuardrails } from "./config.js";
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
  limit?: string; // Claude's words when the usage limit or the credits ran out: retrying can't help
}

export type RunAgent = <T = unknown>(o: RunAgentOptions) => Promise<AgentResult<T>>;

type QueryFn = (p: { prompt: string; options?: Options }) => AsyncIterable<SDKMessage>;
let queryImpl: QueryFn = query;
/** Added to every agent's prompt: the built-in agents are generic, the repo's own rules are not. */
const PROJECT_FIRST = `

# Project guidelines come first
Where the instructions above differ from the project's own guidelines (CLAUDE.md and the files it points to) on design, code style, naming, tests, configuration or dependencies, follow the project's guidelines. The factory's rules on your output format, scope, locked files, which commands to run, and commits always stand.`;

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

/**
 * Env vars removed from agent processes (agents and their Bash), so cloud/cluster/registry credentials
 * never reach an agent. The engine's own install/build/test commands still get the full env.
 */
export const SCRUBBED_ENV = [
  /^AWS_/,
  /^AZURE_/,
  /^ARM_/,
  /^GOOGLE_APPLICATION_CREDENTIALS$/,
  /^CLOUDSDK_/,
  /^KUBECONFIG$/,
  /^DOCKER_(AUTH_CONFIG|CONFIG)$/,
  /^VAULT_/,
  /^SSH_AUTH_SOCK$/,
  /_(TOKEN|SECRET|PASSWORD|API_KEY|ACCESS_KEY|PRIVATE_KEY)$/,
];
/** Claude's own auth stays, or the agent couldn't start (cloud credentials too when Claude runs on Bedrock/Vertex). */
const keepEnv = (env: NodeJS.ProcessEnv) =>
  new RegExp(
    [
      "^(ANTHROPIC_|CLAUDE_)",
      ...(env.CLAUDE_CODE_USE_BEDROCK ? ["^AWS_"] : []),
      ...(env.CLAUDE_CODE_USE_VERTEX ? ["^GOOGLE_APPLICATION_CREDENTIALS$", "^CLOUDSDK_"] : []),
    ].join("|"),
  );

/** Defaults for every agent; the same variable in your shell wins. */
const AGENT_ENV = {
  // Agents finish in minutes, and the 1-hour cache costs 60% more to write.
  FORCE_PROMPT_CACHING_5M: "1",
  // Agents get their own tools only, not the connectors of your claude.ai account.
  ENABLE_CLAUDEAI_MCP_SERVERS: "false",
};

export function scrubEnv(env: NodeJS.ProcessEnv): Record<string, string> {
  const keep = keepEnv(env);
  return Object.fromEntries(
    Object.entries(env).filter(
      (e): e is [string, string] =>
        e[1] !== undefined && (keep.test(e[0]) || !SCRUBBED_ENV.some((r) => r.test(e[0]))),
    ),
  );
}

/**
 * The Read(...) deny rules as absolute paths for the sandbox, so guardrails.json keeps one list:
 * "Read(./.env)" → <cwd>/.env, "Read(~/.aws/**)" → $HOME/.aws.
 */
export function denyReadPaths(deny: string[], cwd: string): string[] {
  return deny.flatMap((r) => {
    const p = r.match(/^Read\((.+)\)$/)?.[1]?.replace(/\/\*\*$/, "");
    if (!p) return [];
    return p.startsWith("~/") ? join(homedir(), p.slice(2)) : resolve(cwd, p);
  });
}

/** Problems that would make the first agent call fail; checked before a run starts. */
export function preflight(sandbox: boolean, env = process.env): string[] {
  const out: string[] = [];
  const has = (cmd: string) => spawnSync("sh", ["-c", `command -v ${cmd}`]).status === 0;
  const gitConf = (k: string) =>
    spawnSync("git", ["config", "--get", k], { encoding: "utf8" }).stdout.trim();
  if (!has("git")) out.push("git is not installed");
  else if (!gitConf("user.name") || !gitConf("user.email"))
    out.push('git has no identity: run git config --global user.name "…" and user.email "…"');
  if (sandbox) {
    const ok =
      process.platform === "darwin"
        ? has("sandbox-exec")
        : process.platform === "linux" && has("bwrap") && has("socat");
    if (!ok)
      out.push(
        process.platform === "linux"
          ? "sandbox needs bubblewrap and socat (e.g. apt install bubblewrap socat), or set sandbox.enabled: false in .factory/config.yaml"
          : `no sandbox on ${process.platform}: set sandbox.enabled: false in .factory/config.yaml`,
      );
  }
  // ponytail: on macOS a Claude login lives in the Keychain, which we can't cheaply read; the SDK reports it there
  const loggedIn =
    env.ANTHROPIC_API_KEY ||
    env.ANTHROPIC_AUTH_TOKEN ||
    env.CLAUDE_CODE_OAUTH_TOKEN ||
    env.CLAUDE_CODE_USE_BEDROCK ||
    env.CLAUDE_CODE_USE_VERTEX ||
    process.platform === "darwin" ||
    existsSync(join(homedir(), ".claude", ".credentials.json"));
  if (!loggedIn) out.push("not logged in: set ANTHROPIC_API_KEY or run `claude` and log in");
  return out;
}

/** The blocked command found in a Bash command line, if any. */
// ponytail: word match anywhere (also catches `bash -c "aws …"`, pipes, /usr/bin/aws); can false-positive
// on e.g. `echo aws`, and `git -C x push` slips through. Env scrub + sandbox are the real guarantee.
// Claude Code enforces the same Bash(...) deny rules natively; this adds `bash -c "…"`, pipes and full paths.
export function blockedCommand(cmd: string, blocked: string[]): string | undefined {
  return blocked.find((b) => {
    const words = b
      .trim()
      .split(/\s+/)
      .map((w) => w.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"));
    return new RegExp(`(^|[\\s;&|(\`'"/$])${words.join("\\s+")}($|[\\s;&|)\`'"])`).test(cmd);
  });
}

function summarize(input: Record<string, unknown>): string {
  const v =
    input.file_path ??
    input.notebook_path ??
    input.command ??
    input.pattern ??
    input.url ??
    input.description;
  return cut(typeof v === "string" ? v : JSON.stringify(input), 500);
}

export const runAgent: RunAgent = async <T = unknown>(
  o: RunAgentOptions,
): Promise<AgentResult<T>> => {
  const { agent, cwd } = o;
  const emit = (type: FactoryEvent["type"], data?: Record<string, unknown>) =>
    o.emit({ type, phase: o.phase, agent: agent.name, data });
  // undefined = every tool (no `tools:` line in the agent file), like Claude Code
  const tools = agent.tools?.filter((t) => t !== ASK);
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
    if (!tools || tools.includes(name)) return { behavior: "allow", updatedInput: input };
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

  const guard = loadGuardrails();
  const blocked = blockedCommands(guard.permissions.deny);
  const bashGuard: HookCallback = async (input) => {
    const cmd = ((input as PreToolUseHookInput).tool_input as { command?: unknown })?.command;
    const hit = typeof cmd === "string" ? blockedCommand(cmd, blocked) : undefined;
    if (!hit) return {};
    emit("log", { message: `blocked command: ${hit}`, tool: "Bash" });
    return {
      hookSpecificOutput: {
        hookEventName: "PreToolUse",
        permissionDecision: "deny",
        permissionDecisionReason: `\`${hit}\` is blocked by the factory guardrails. Work locally; the user deploys and publishes.`,
      },
    };
  };

  const options: Options = {
    cwd,
    systemPrompt: { type: "preset", preset: "claude_code", append: agent.prompt + PROJECT_FIRST },
    settingSources: ["project"],
    model: agent.model,
    maxTurns: agent.maxTurns,
    maxBudgetUsd: agent.budgetUsd,
    ...(tools && { tools: o.interactive ? [...tools, ASK] : tools }),
    // .claude/guardrails.json as an extra settings layer: its deny rules merge with the repo's
    // .claude/settings.json and can't be loosened by it
    settings: { permissions: guard.permissions },
    env: { ...AGENT_ENV, ...scrubEnv(process.env) },
    // No allowedTools: they would auto-approve and bypass canUseTool. canUseTool allows the agent's tools itself.
    canUseTool,
    resume: o.resume,
  };
  if (o.schema) options.outputFormat = { type: "json_schema", schema: o.schema };
  options.hooks = {
    PreToolUse: [
      { matcher: "Bash", hooks: [bashGuard] },
      ...(o.lockedPaths?.length ? [{ matcher: WRITE_TOOLS, hooks: [lockHook] }] : []),
    ],
  };
  // Fails closed (guardrails.json failIfUnavailable): no sandbox = the agent call errors.
  // The repo can opt out with sandbox.enabled: false in .factory/config.yaml.
  if (o.sandbox?.enabled)
    options.sandbox = {
      ...guard.sandbox,
      network: { ...guard.sandbox.network, allowedDomains: o.sandbox.allowedDomains },
      filesystem: {
        denyRead: denyReadPaths(guard.permissions.deny, cwd),
        allowWrite: [join(homedir(), ".cache", "uv")], // uv fails without its cache, even for `uv run`
      },
    };

  let limit: string | undefined;
  let model: string | undefined; // the exact version that answered, e.g. what "opus" stood for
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
        const isLimit = msg.error === "rate_limit" || msg.error === "billing_error";
        limit = isLimit
          ? msg.message.content.map((b) => (b.type === "text" ? b.text : "")).join("") || msg.error
          : undefined;
        if (msg.message.model && msg.message.model !== "<synthetic>") model = msg.message.model;
        for (const b of msg.message.content) {
          if (b.type === "text" && b.text.trim())
            emit("agent_text", { text: cut(b.text, 2000), model });
          else if (b.type === "tool_use")
            emit("tool_use", {
              tool: b.name,
              model,
              summary: summarize((b.input ?? {}) as Record<string, unknown>).replaceAll(
                `${cwd}/`,
                "",
              ),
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
  if (!result.ok && limit) result.limit = limit;
  try {
    emit("agent_end", {
      ok: result.ok,
      model,
      costUsd: result.costUsd,
      tokens: result.tokens ?? ZERO_TOKENS,
      error: result.error,
      ...(!result.ok && result.text && { detail: cut(result.text, 4000) }), // for errors.log
    });
  } catch {}
  return result;
};
