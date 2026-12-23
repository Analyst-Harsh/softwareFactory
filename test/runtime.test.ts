import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import type { Options, PermissionResult, SDKMessage } from "@anthropic-ai/claude-agent-sdk";
import { afterEach, describe, expect, it, vi } from "vitest";
import { runAgent, scrubEnv, setQueryImpl } from "../src/agent.js";
import { DEFAULT_LOCKED_PATHS, isLockedPath, parseAgentFile } from "../src/config.js";
import {
  changedFiles,
  commitAll,
  git,
  hasCommits,
  mergeBranch,
  resetHard,
  sh,
} from "../src/git.js";
import {
  appendEvent,
  artifactPath,
  listRuns,
  loadState,
  readArtifact,
  readEvents,
  runDir,
  saveState,
  writeArtifact,
} from "../src/state.js";
import type { HumanIO, Question, RunState } from "../src/types.js";

const tmp = () => mkdtempSync(join(tmpdir(), "sf-rt-"));

function newState(repoRoot: string, id: string, createdAt = new Date().toISOString()): RunState {
  return {
    id,
    workflow: "feature",
    requirement: "x",
    status: "running",
    createdAt,
    repoRoot,
    worktree: "",
    branch: `factory/${id}`,
    baseRef: "",
    phaseIndex: 0,
    sessions: {},
    artifacts: {},
    costUsd: 0,
    commands: {},
    gateDetails: {},
  };
}

describe("state", () => {
  it("saves atomically, loads, lists newest first", () => {
    const root = tmp();
    const a = newState(root, "aaa111", "2026-01-01T00:00:00Z");
    const b = newState(root, "bbb222", "2026-02-01T00:00:00Z");
    saveState(a);
    saveState(b);
    expect(existsSync(join(runDir(root, "aaa111"), "state.json.tmp"))).toBe(false);
    expect(loadState(root, "aaa111")).toEqual(a);
    expect(listRuns(root).map((r) => r.id)).toEqual(["bbb222", "aaa111"]);
    appendEvent(a, { ts: "t", runId: a.id, type: "log" });
    appendEvent(a, { ts: "t", runId: a.id, type: "log" });
    expect(
      readFileSync(join(runDir(root, a.id), "events.jsonl"), "utf8")
        .trim()
        .split("\n"),
    ).toHaveLength(2);
  });

  it("writes artifact revisions and a latest copy", () => {
    const s = newState(tmp(), "ccc333");
    const r1 = writeArtifact(s, "plan.md", "one");
    expect(r1).toMatchObject({ rev: 1, prevPath: undefined });
    expect(r1.path.endsWith("artifacts/plan.v1.md")).toBe(true);
    const r2 = writeArtifact(s, "plan.md", "two");
    expect(r2.rev).toBe(2);
    expect(r2.prevPath).toBe(r1.path);
    expect(artifactPath(s, "plan.md")).toBe(r2.path);
    expect(readFileSync(r1.path, "utf8")).toBe("one");
    expect(readArtifact(s, "plan.md")).toBe("two");
    expect(writeArtifact(s, "tasks.json", "[]").path.endsWith("tasks.v1.json")).toBe(true);
    expect(readArtifact(s, "missing.md")).toBeUndefined();
  });
});

describe("git", () => {
  function repo(): string {
    const d = tmp();
    git(["init", "-q", "-b", "main"], d);
    git(["config", "user.email", "t@t"], d);
    git(["config", "user.name", "t"], d);
    git(["config", "commit.gpgsign", "false"], d);
    return d;
  }

  it("changedFiles, commitAll, resetHard", () => {
    const d = repo();
    expect(hasCommits(d)).toBe(false);
    writeFileSync(join(d, "a.txt"), "a");
    const base = commitAll(d, "init");
    expect(hasCommits(d)).toBe(true);
    expect(commitAll(d, "noop")).toBe(base);
    writeFileSync(join(d, "a.txt"), "changed");
    writeFileSync(join(d, "b.txt"), "new");
    expect(changedFiles(d, base).sort()).toEqual(["a.txt", "b.txt"]);
    const c2 = commitAll(d, "second");
    expect(c2).not.toBe(base);
    expect(changedFiles(d, base).sort()).toEqual(["a.txt", "b.txt"]);
    writeFileSync(join(d, "c.txt"), "junk");
    resetHard(d, base);
    expect(readFileSync(join(d, "a.txt"), "utf8")).toBe("a");
    expect(existsSync(join(d, "b.txt"))).toBe(false);
    expect(existsSync(join(d, "c.txt"))).toBe(false);
  });

  it("mergeBranch returns false and aborts on conflict", () => {
    const d = repo();
    writeFileSync(join(d, "f.txt"), "base");
    commitAll(d, "base");
    git(["checkout", "-q", "-b", "other"], d);
    writeFileSync(join(d, "f.txt"), "other");
    commitAll(d, "other");
    git(["checkout", "-q", "main"], d);
    writeFileSync(join(d, "f.txt"), "main");
    commitAll(d, "main");
    expect(mergeBranch(d, "other")).toBe(false);
    expect(git(["status", "--porcelain"], d)).toBe("");
    git(["checkout", "-q", "-b", "clean"], d);
    writeFileSync(join(d, "g.txt"), "g");
    commitAll(d, "g");
    git(["checkout", "-q", "main"], d);
    expect(mergeBranch(d, "clean")).toBe(true);
  });
});

describe("runAgent", () => {
  afterEach(() => setQueryImpl());

  const agent = parseAgentFile(
    "---\nname: builder\ntools: Read, Write\nmodel: sonnet\nbudgetUsd: 2\n---\nYou build.",
    "fallback",
  );

  it("streams events, routes permissions and returns structured output", async () => {
    const decisions: Record<string, PermissionResult | null> = {};
    let seen: Options | undefined;
    setQueryImpl(async function* ({ options }) {
      seen = options;
      yield { type: "system", subtype: "init", session_id: "sess-1" } as unknown as SDKMessage;
      yield {
        type: "assistant",
        message: {
          content: [
            { type: "text", text: "Working on it" },
            {
              type: "tool_use",
              id: "t1",
              name: "Write",
              input: { file_path: "src/a.ts", content: "x" },
            },
          ],
        },
      } as unknown as SDKMessage;
      const can = options!.canUseTool!;
      const sig = { signal: new AbortController().signal } as Parameters<typeof can>[2];
      decisions.read = await can("Read", { file_path: "a" }, sig);
      decisions.bash = await can("Bash", { command: "rm -rf /" }, sig);
      const questions: Question[] = [
        { question: "DB?", header: "DB", options: [{ label: "sqlite" }], multiSelect: false },
      ];
      decisions.ask1 = await can("AskUserQuestion", { questions }, sig);
      decisions.ask2 = await can("AskUserQuestion", { questions }, sig);
      yield {
        type: "assistant",
        message: { model: "claude-x-1", content: [{ type: "text", text: "hi" }] },
      } as unknown as SDKMessage;
      yield {
        type: "result",
        subtype: "success",
        is_error: false,
        result: "done",
        total_cost_usd: 0.42,
        session_id: "sess-1",
        structured_output: { summary: "s", body: "b" },
      } as unknown as SDKMessage;
    });

    const asked: Question[][] = [];
    const io = {
      ask: async (q: Question[]) => (asked.push(q), { "DB?": "sqlite" }),
    } as unknown as HumanIO;
    const events: { type: string; data?: Record<string, unknown> }[] = [];
    const res = await runAgent<{ summary: string }>({
      agent,
      prompt: "go",
      cwd: "/repo",
      runId: "r1",
      phase: "p1",
      emit: (e) => events.push(e),
      io,
      schema: { type: "object" },
      interactive: true,
      maxQuestionRounds: 1,
      sandbox: { enabled: true, allowedDomains: ["registry.npmjs.org"] },
      lockedPaths: ["tests/"],
    });

    expect(res).toMatchObject({
      ok: true,
      text: "done",
      sessionId: "sess-1",
      costUsd: 0.42,
      output: { summary: "s" },
    });
    expect(seen?.tools).toEqual(["Read", "Write", "AskUserQuestion"]);
    expect(seen?.allowedTools).toBeUndefined();
    expect(seen?.maxBudgetUsd).toBe(2);
    expect(seen?.systemPrompt).toMatchObject({
      append: expect.stringContaining("follow the project's guidelines"),
    });
    expect(seen?.sandbox).toMatchObject({
      enabled: true,
      failIfUnavailable: true, // fails closed
      network: { allowedDomains: ["registry.npmjs.org"] },
    });
    expect(seen?.sandbox?.filesystem?.denyRead).toContain("/repo/.env");
    expect(seen?.sandbox?.filesystem?.allowWrite).toEqual([join(homedir(), ".cache", "uv")]);
    const settings = seen?.settings as { permissions: { deny: string[] } };
    expect(settings.permissions.deny).toContain("Read(~/.aws/**)"); // from .claude/guardrails.json
    expect(settings.permissions.deny).toContain("Bash(kubectl:*)");
    expect(seen?.env?.PATH).toBe(process.env.PATH);
    expect(seen?.outputFormat).toEqual({ type: "json_schema", schema: { type: "object" } });

    expect(decisions.read?.behavior).toBe("allow");
    expect(decisions.bash?.behavior).toBe("deny");
    expect(decisions.ask1).toMatchObject({
      behavior: "allow",
      updatedInput: { answers: { "DB?": "sqlite" } },
    });
    expect(decisions.ask2).toMatchObject({
      behavior: "deny",
      message: expect.stringContaining("Question limit"),
    });
    expect(asked).toHaveLength(1);

    const types = events.map((e) => e.type);
    expect(types[0]).toBe("agent_start");
    expect(events[0].data?.sessionId).toBe("sess-1");
    expect(types).toContain("agent_text");
    expect(events.find((e) => e.type === "tool_use")?.data).toEqual({
      tool: "Write",
      summary: "src/a.ts",
      model: undefined, // no reply had named one yet
    });
    expect(events.at(-1)).toMatchObject({
      type: "agent_end",
      data: { ok: true, costUsd: 0.42, model: "claude-x-1" },
    });

    // locked-path hook
    const hook = seen!.hooks!.PreToolUse!.find((h) => h.matcher !== "Bash")!;
    expect(hook.matcher).toBe("Write|Edit|MultiEdit|NotebookEdit");
    const sig = { signal: new AbortController().signal };
    const denied = await hook.hooks[0](
      { tool_input: { file_path: "/repo/tests/a.test.ts" } } as never,
      "id",
      sig,
    );
    expect(denied).toMatchObject({ hookSpecificOutput: { permissionDecision: "deny" } });
    expect(
      await hook.hooks[0]({ tool_input: { file_path: "src/a.ts" } } as never, "id", sig),
    ).toEqual({});
  });

  it("starts agents with the 5-minute cache and without claude.ai connectors, unless you set them", async () => {
    const envs: Options["env"][] = [];
    setQueryImpl(async function* ({ options }) {
      envs.push(options?.env);
      yield { type: "system", subtype: "init", session_id: "s" } as unknown as SDKMessage;
    });
    const run = () =>
      runAgent({
        agent,
        prompt: "go",
        cwd: "/repo",
        runId: "r",
        phase: "p",
        emit: () => {},
        io: {} as HumanIO,
      });
    vi.stubEnv("FORCE_PROMPT_CACHING_5M", undefined);
    vi.stubEnv("ENABLE_CLAUDEAI_MCP_SERVERS", undefined);
    await run();
    vi.stubEnv("FORCE_PROMPT_CACHING_5M", "0");
    await run();
    vi.unstubAllEnvs();
    expect(envs[0]).toMatchObject({
      FORCE_PROMPT_CACHING_5M: "1",
      ENABLE_CLAUDEAI_MCP_SERVERS: "false",
    });
    expect(envs[1]).toMatchObject({ FORCE_PROMPT_CACHING_5M: "0" });
  });

  it("denies AskUserQuestion when not interactive and never throws", async () => {
    let decision: PermissionResult | null | undefined;
    setQueryImpl(async function* ({ options }) {
      decision = await options!.canUseTool!("AskUserQuestion", { questions: [] }, {
        signal: new AbortController().signal,
      } as never);
      yield { type: "system", subtype: "init", session_id: "s" } as unknown as SDKMessage;
      throw new Error("boom");
    });
    const res = await runAgent({
      agent,
      prompt: "go",
      cwd: "/repo",
      runId: "r",
      phase: "p",
      emit: () => {},
      io: {} as HumanIO,
    });
    expect(decision).toMatchObject({
      behavior: "deny",
      message: expect.stringContaining("No user is available"),
    });
    expect(res).toMatchObject({ ok: false, error: "boom", sessionId: "s" });
  });

  it.each([
    ["rate_limit", "You've hit your 5-hour limit · resets 2:50am"],
    ["billing_error", "Credit balance is too low"],
  ])("reports a %s as a limit, with Claude's own words", async (error, text) => {
    setQueryImpl(async function* () {
      yield { type: "assistant", error, message: { content: [{ type: "text", text }] } } as never;
      throw new Error(`Claude Code returned an error result: ${text}`);
    });
    const res = await runAgent({
      agent,
      prompt: "go",
      cwd: "/r",
      runId: "r",
      phase: "p",
      emit: () => {},
      io: {} as HumanIO,
    });
    expect(res).toMatchObject({ ok: false, limit: text });
  });

  it("maps error results", async () => {
    setQueryImpl(async function* () {
      yield {
        type: "result",
        subtype: "error_max_budget_usd",
        is_error: true,
        errors: ["over budget"],
        total_cost_usd: 1.5,
        session_id: "s",
      } as unknown as SDKMessage;
    });
    const res = await runAgent({
      agent,
      prompt: "go",
      cwd: "/r",
      runId: "r",
      phase: "p",
      emit: () => {},
      io: {} as HumanIO,
    });
    expect(res).toMatchObject({ ok: false, error: "error_max_budget_usd", costUsd: 1.5 });
  });

  it("counts only new spend when resuming a session (SDK totals include earlier turns)", async () => {
    let total = 1;
    setQueryImpl(async function* () {
      yield {
        type: "result",
        subtype: "success",
        is_error: false,
        result: "ok",
        total_cost_usd: total,
        session_id: "sess-resume",
      } as unknown as SDKMessage;
    });
    const base = { agent, prompt: "go", cwd: "/r", runId: "r", phase: "p", emit: () => {} };
    const first = await runAgent({ ...base, io: {} as HumanIO });
    total = 1.5;
    const second = await runAgent({ ...base, io: {} as HumanIO, resume: "sess-resume" });
    expect(first.costUsd).toBe(1);
    expect(second.costUsd).toBeCloseTo(0.5);
  });
});

describe("runAgent token capture", () => {
  afterEach(() => setQueryImpl());

  const agent = parseAgentFile("---\nname: builder\ntools: Read\n---\nYou build.", "fallback");
  const ZERO = { inputTokens: 0, outputTokens: 0, cacheCreationTokens: 0, cacheReadTokens: 0 };

  const run = async (): Promise<{
    res: Awaited<ReturnType<typeof runAgent>>;
    end?: { type: string; data?: Record<string, unknown> };
  }> => {
    const events: { type: string; data?: Record<string, unknown> }[] = [];
    const res = await runAgent({
      agent,
      prompt: "go",
      cwd: "/r",
      runId: "r",
      phase: "p",
      emit: (e) => events.push(e),
      io: {} as HumanIO,
    });
    return { res, end: events.filter((e) => e.type === "agent_end").at(-1) };
  };

  const resultMsg = (extra: Record<string, unknown>) =>
    ({
      type: "result",
      subtype: "success",
      is_error: false,
      result: "ok",
      total_cost_usd: 0.1,
      session_id: "s",
      ...extra,
    }) as unknown as SDKMessage;

  it("AC-1: captures the four usage counts on agent_end and the result", async () => {
    setQueryImpl(async function* () {
      yield { type: "system", subtype: "init", session_id: "s" } as unknown as SDKMessage;
      yield resultMsg({
        usage: {
          input_tokens: 100,
          output_tokens: 50,
          cache_creation_input_tokens: 20,
          cache_read_input_tokens: 30,
        },
      });
    });
    const { res, end } = await run();
    const expected = {
      inputTokens: 100,
      outputTokens: 50,
      cacheCreationTokens: 20,
      cacheReadTokens: 30,
    };
    expect(end?.data?.tokens).toEqual(expected);
    expect(res.tokens).toEqual(expected);
    expect(end?.data?.ok).toBe(true);
    expect(end?.data?.costUsd).toBeCloseTo(0.1);
  });

  it("AC-2a: result without usage yields all-zero tokens and ok", async () => {
    setQueryImpl(async function* () {
      yield { type: "system", subtype: "init", session_id: "s" } as unknown as SDKMessage;
      yield resultMsg({});
    });
    const { res, end } = await run();
    expect(end?.data?.tokens).toEqual(ZERO);
    expect(res.tokens).toEqual(ZERO);
    expect(res.ok).toBe(true);
  });

  it("AC-2b: stream throwing before a result yields all-zero tokens and ok:false", async () => {
    setQueryImpl(async function* () {
      yield { type: "system", subtype: "init", session_id: "s" } as unknown as SDKMessage;
      throw new Error("kaput");
    });
    const { res, end } = await run();
    expect(end?.data?.tokens).toEqual(ZERO);
    expect(res.tokens).toEqual(ZERO);
    expect(res).toMatchObject({ ok: false, error: "kaput" });
  });

  it("treats non-numeric usage fields as 0", async () => {
    setQueryImpl(async function* () {
      yield resultMsg({
        usage: {
          input_tokens: "x",
          output_tokens: 7,
          cache_creation_input_tokens: null,
          cache_read_input_tokens: {},
        },
      });
    });
    const { res, end } = await run();
    const expected = { ...ZERO, outputTokens: 7 };
    expect(end?.data?.tokens).toEqual(expected);
    expect(res.tokens).toEqual(expected);
  });
});

describe("readEvents", () => {
  it("returns the exact text written via appendEvent", () => {
    const s = newState(tmp(), "evt111");
    appendEvent(s, { ts: "t1", runId: s.id, type: "log" });
    appendEvent(s, { ts: "t2", runId: s.id, type: "agent_end", data: { ok: true } });
    const onDisk = readFileSync(join(runDir(s.repoRoot, s.id), "events.jsonl"), "utf8");
    expect(onDisk.length).toBeGreaterThan(0);
    expect(readEvents(s.repoRoot, s.id)).toBe(onDisk);
  });

  it("returns '' for a missing events file and creates nothing", () => {
    const root = tmp();
    expect(readEvents(root, "nope00")).toBe("");
    expect(existsSync(runDir(root, "nope00"))).toBe(false);
    expect(existsSync(join(root, ".factory"))).toBe(false);
  });
});

describe("config helpers", () => {
  it("parseAgentFile handles frontmatter, lists and inherit", () => {
    const a = parseAgentFile(
      "---\ntools: [Read, Grep]\nmodel: inherit\nmaxTurns: 5\ncanEditTests: true\n---\nBody\n",
      "x",
    );
    expect(a).toMatchObject({
      name: "x",
      tools: ["Read", "Grep"],
      model: undefined,
      maxTurns: 5,
      canEditTests: true,
      prompt: "Body",
    });
    expect(parseAgentFile("just a prompt", "y")).toMatchObject({
      name: "y",
      tools: undefined, // no tools: line = all tools, like Claude Code
      prompt: "just a prompt",
      canEditTests: undefined,
    });
  });

  it("default lockedPaths cover JS/TS, Go and Python test layouts", () => {
    const locked = (p: string) => isLockedPath(p, DEFAULT_LOCKED_PATHS);
    for (const p of [
      "tests/x.py",
      "src/__tests__/a.js",
      "src/a.test.ts",
      "b.spec.mjs",
      "pkg/user_test.go",
      "app/test_login.py",
      "app/login_test.py",
    ])
      expect(locked(p), p).toBe(true);
    for (const p of [
      "src/app.ts",
      "pkg/user.go",
      "app/login.py",
      "src/contest.py",
      "latest_testing.go",
    ])
      expect(locked(p), p).toBe(false);
  });

  it("isLockedPath matches dirs, regexes and exact paths", () => {
    const rules = ["tests/", "re:\\.(test|spec)\\.[cm]?[jt]sx?$", "jest.config.js"];
    expect(isLockedPath("tests/a.ts", rules)).toBe(true);
    expect(isLockedPath("pkg/tests/a.ts", rules)).toBe(true);
    expect(isLockedPath("src/a.spec.tsx", rules)).toBe(true);
    expect(isLockedPath("./jest.config.js", rules)).toBe(true);
    expect(isLockedPath("src/a.ts", rules)).toBe(false);
  });
});

describe("async sh", () => {
  it("AC-17: does not block the event loop while a command runs", async () => {
    const dir = tmp();
    const order: string[] = [];
    const p = sh("sleep 1; echo done", dir);
    setTimeout(() => order.push("timer"), 50);
    const r = await p;
    order.push("cmd");
    expect(order).toEqual(["timer", "cmd"]);
    expect(r.out).toContain("done");
  });

  it("AC-18: returns the exit code and both stdout and stderr", async () => {
    const r = await sh("echo out; echo err 1>&2; exit 3", tmp());
    expect(r.code).toBe(3);
    expect(r.out).toContain("out");
    expect(r.out).toContain("err");
  });

  it("AC-18: an unknown command gives a non-zero code and does not throw", async () => {
    const r = await sh("definitely-not-a-command-xyz", tmp());
    expect(r.code).not.toBe(0);
  });

  it("AC-18: runs with the given scrubbed env", async () => {
    const env = scrubEnv({ ...process.env, FAKE_SECRET: "shh" });
    const r = await sh('echo -n "$FAKE_SECRET"', tmp(), { env });
    expect(r.out).not.toContain("shh");
  });

  it("AC-18: a non-existent cwd resolves with a non-zero code", async () => {
    const r = await sh("echo hi", join(tmp(), "missing"));
    expect(r.code).not.toBe(0);
  });

  it("a hard exit kills a running command and its children", async () => {
    const dir = tmp();
    const pidFile = join(dir, "pid");
    const gitTs = new URL("../src/git.ts", import.meta.url).href;
    const script = `const { sh } = await import(${JSON.stringify(gitTs)});
sh(${JSON.stringify(`sleep 30 & echo $! > ${pidFile}; wait`)}, ${JSON.stringify(dir)});
await new Promise((r) => setTimeout(r, 1000));
process.exit(0);`;
    const r = spawnSync(
      process.execPath,
      ["--import", "tsx", "--input-type=module", "-e", script],
      {
        encoding: "utf8",
      },
    );
    expect(r.status, r.stderr).toBe(0);
    const pid = Number(readFileSync(pidFile, "utf8"));
    await new Promise((res) => setTimeout(res, 200));
    expect(() => process.kill(pid, 0)).toThrow();
  });
});
