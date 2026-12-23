import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import type { Options, SDKMessage } from "@anthropic-ai/claude-agent-sdk";
import { afterEach, describe, expect, it } from "vitest";
import {
  blockedCommand,
  denyReadPaths,
  preflight,
  runAgent,
  scrubEnv,
  setQueryImpl,
} from "../src/agent.js";
import {
  blockedCommands,
  loadAgents,
  loadGuardrails,
  loadWorkflow,
  PKG,
  parseAgentFile,
  SettingsSchema,
  workflowPath,
} from "../src/config.js";
import { addWorktree } from "../src/git.js";
import {
  commandFixPrompt,
  planFixPrompt,
  planNotesPrompt,
  planPrompt,
  taskCard,
} from "../src/prompts.js";
import type { HumanIO, RunState, Task } from "../src/types.js";

const tmps: string[] = [];
afterEach(() => {
  for (const d of tmps.splice(0)) rmSync(d, { recursive: true, force: true });
});
function dir(files: Record<string, string> = {}): string {
  const d = mkdtempSync(join(tmpdir(), "sf-setup-"));
  tmps.push(d);
  for (const [f, c] of Object.entries(files)) {
    mkdirSync(join(d, f, ".."), { recursive: true });
    writeFileSync(join(d, f), c);
  }
  return d;
}
const gate = "phases: [{id: g, type: gate, show: x.md}]\n";

describe("built-ins live in the package's own .claude/ and .factory/", () => {
  it("loads built-in agents and lets a project agent of the same name win", () => {
    const d = dir({ ".claude/agents/code-reviewer.md": "---\ntools: Read\n---\nOurs." });
    const agents = loadAgents(d);
    expect(agents.has("planner")).toBe(true);
    expect(agents.get("code-reviewer")?.prompt).toBe("Ours.");
  });
  it("uses the project's workflow file, else the built-in one", () => {
    expect(workflowPath(dir(), "feature")).toBe(join(PKG, ".factory", "workflows", "feature.yaml"));
    const d = dir({ ".factory/workflows/feature.yaml": gate });
    expect(workflowPath(d, "feature")).toBe(join(d, ".factory", "workflows", "feature.yaml"));
  });
  it("built-in workflows load and hold no settings of their own", () => {
    for (const w of ["feature", "small", "bugfix", "refactor"]) {
      const wf = loadWorkflow(dir(), w, loadAgents(dir()));
      expect(wf.commands).toEqual({});
      expect(wf.sandbox.enabled).toBe(true);
    }
  });
});

describe(".factory/config.yaml is the only settings file", () => {
  it("applies to every workflow; its budget beats the workflow's", () => {
    const d = dir({
      ".factory/config.yaml":
        "budgetUsd: 99\nsandbox: { enabled: false }\ncommands: { test: make check }\n",
    });
    const wf = loadWorkflow(d, "bugfix", loadAgents(d));
    expect(wf.budgetUsd).toBe(99);
    expect(wf.sandbox.enabled).toBe(false);
    expect(wf.commands).toEqual({ test: "make check" });
  });
  it("settings left in a workflow file are ignored", () => {
    const d = dir({ ".factory/workflows/old.yaml": `commands: { test: nope }\n${gate}` });
    expect(loadWorkflow(d, "old", loadAgents(d)).commands).toEqual({});
  });
});

describe("guardrails", () => {
  it("blocks cloud/cluster/publish commands, also inside bash -c and pipes", () => {
    const b = blockedCommands(loadGuardrails().permissions.deny);
    expect(b).toContain("kubectl"); // read from .claude/guardrails.json
    for (const cmd of [
      "aws s3 ls",
      "cd x && kubectl get pods",
      `bash -c "aws sts get-caller-identity"`,
      "/usr/local/bin/aws --version",
      "terraform apply -auto-approve",
      "echo hi | ssh host",
    ])
      expect(blockedCommand(cmd, b), cmd).toBeDefined();
    for (const cmd of [
      "npm test",
      "terraform plan",
      "git status",
      "ls .github",
      "git push origin main", // gh and git are allowed
      "gh pr create",
      "cat laws.md",
      "go test ./...",
    ])
      expect(blockedCommand(cmd, b), cmd).toBeUndefined();
  });

  it("scrubs credentials from the agent env but keeps PATH and Claude auth", () => {
    const env = scrubEnv({
      PATH: "/bin",
      HOME: "/h",
      AWS_PROFILE: "prod",
      KUBECONFIG: "/k",
      GH_TOKEN: "x",
      STRIPE_API_KEY: "x",
      DB_PASSWORD: "x",
      ANTHROPIC_API_KEY: "keep",
      CLAUDE_CODE_OAUTH_TOKEN: "keep",
    });
    expect(Object.keys(env).sort()).toEqual([
      "ANTHROPIC_API_KEY",
      "CLAUDE_CODE_OAUTH_TOKEN",
      "HOME",
      "PATH",
    ]);
  });

  it("keeps cloud credentials when Claude itself runs on Bedrock", () => {
    const env = scrubEnv({ CLAUDE_CODE_USE_BEDROCK: "1", AWS_REGION: "us-east-1", GH_TOKEN: "x" });
    expect(Object.keys(env).sort()).toEqual(["AWS_REGION", "CLAUDE_CODE_USE_BEDROCK"]);
  });

  it("guardrails.json and this repo's settings.json deny the same things", () => {
    const own = JSON.parse(readFileSync(join(PKG, ".claude", "settings.json"), "utf8"));
    expect(own.permissions.deny).toEqual(loadGuardrails().permissions.deny);
  });

  it("the sandbox denies reading the same paths as the Read rules", () => {
    const paths = denyReadPaths(loadGuardrails().permissions.deny, "/repo");
    expect(paths).toContain("/repo/.env");
    expect(paths).toContain(join(homedir(), ".aws"));
  });

  it("preflight passes with an API key and no sandbox, given git", () => {
    const problems = preflight(false, { ANTHROPIC_API_KEY: "x" });
    expect(problems.filter((p) => /logged in/.test(p))).toEqual([]);
  });

  it("an agent file without tools: gets every tool", async () => {
    let seen: Options | undefined;
    let decision: unknown;
    setQueryImpl(async function* ({ options }) {
      seen = options;
      decision = await options?.canUseTool?.("Bash", {}, {
        signal: new AbortController().signal,
      } as never);
      yield {
        type: "result",
        subtype: "success",
        is_error: false,
        result: "ok",
        session_id: "s",
        total_cost_usd: 0,
      } as unknown as SDKMessage;
    });
    try {
      await runAgent({
        agent: parseAgentFile("No tools line.", "repo-agent"),
        prompt: "p",
        cwd: "/repo",
        runId: "r",
        phase: "p",
        emit: () => {},
        io: {} as HumanIO,
      });
    } finally {
      setQueryImpl();
    }
    expect(seen?.tools).toBeUndefined();
    expect(decision).toMatchObject({ behavior: "allow" });
  });
});

describe(".worktreeinclude", () => {
  it("copies listed files that are gitignored into a new worktree, nothing else", () => {
    const d = dir({
      ".gitignore": ".env\n.env.test\n",
      ".worktreeinclude": ".env\nconfig/local.json\n",
      ".env": "A=1\n",
      ".env.test": "B=2\n",
      "config/local.json": "{}",
    });
    const g = (...a: string[]) =>
      execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...a], {
        cwd: d,
        stdio: "pipe",
      });
    g("init", "-q");
    g("add", ".gitignore", ".worktreeinclude");
    g("commit", "-q", "-m", "i");
    const wt = join(d, ".factory", "worktrees", "w1");
    addWorktree(d, wt, "factory/w1", "HEAD");
    expect(readFileSync(join(wt, ".env"), "utf8")).toBe("A=1\n");
    expect(existsSync(join(wt, ".env.test"))).toBe(false); // ignored but not listed
    expect(existsSync(join(wt, "config/local.json"))).toBe(false); // listed but not ignored
  });
});

describe("maxParallel setting", () => {
  it("AC-14: defaults to 2", () => {
    expect(SettingsSchema.parse({}).maxParallel).toBe(2);
    const d = dir({ ".factory/config.yaml": "budgetUsd: 5\n" });
    expect(loadWorkflow(d, "bugfix", loadAgents(d)).maxParallel).toBe(2);
  });

  it("AC-16: rejects non-positive and non-integer values, accepts 3", () => {
    for (const v of [0, -1, 1.5])
      expect(SettingsSchema.safeParse({ maxParallel: v }).success, String(v)).toBe(false);
    expect(SettingsSchema.parse({ maxParallel: 3 }).maxParallel).toBe(3);
    // a typo in a check must not be ignored silently
    expect(
      SettingsSchema.safeParse({ checks: { api: { paths: "api/", typse: "x" } } }).success,
    ).toBe(false);
  });
});

describe("prompts", () => {
  const task = {
    id: "T1",
    title: "t",
    agent: "backend-builder",
    deps: [],
    files: [],
    description: "d",
    acceptance: [],
    check: "pnpm vitest run test/a.test.ts",
  } as Task;

  it("AC-3: plan prompts tell the planner to set a scoped check and handle monorepos", () => {
    const p = planPrompt({ requirement: "x" } as RunState, []);
    expect(p).toContain("check");
    expect(p).toContain("scoped");
    expect(p).toContain("monorepos");
    expect(planFixPrompt([])).toContain("only what changes"); // its session has the rules already
    expect(planNotesPrompt("n")).toContain("monorepos");
  });

  it("the small workflow has one plan review and one gate, and tells the planner its rules", () => {
    const wf = loadWorkflow(dir(), "small", loadAgents(dir()));
    expect(wf.phases.map((p) => p.type)).toEqual(["egm", "gate", "implement"]);
    const plan = wf.phases[0];
    if (plan.type !== "egm") throw new Error("expected the plan phase");
    expect(plan).toMatchObject({ maxRounds: 1, inputs: [], goldfish: ["code-reviewer"] });
    const state = { requirement: "x" } as RunState;
    expect(planPrompt(state, [], {}, {}, plan.note)).toContain("## Done when");
    expect(planPrompt(state, [])).not.toContain("# This workflow");
  });

  it("plan prompt shows pinned commands so checks use the same runner", () => {
    const pinned = planPrompt({ requirement: "x" } as RunState, [], {
      build: "corepack pnpm build",
    });
    expect(pinned).toContain("corepack pnpm build");
    expect(pinned).toContain("same runner");
    expect(planPrompt({ requirement: "x" } as RunState, [])).not.toContain("Pinned commands");
  });

  it("AC-19: task card shows the check and forbids the full suite", () => {
    const c = taskCard(task, "sum", { build: "pnpm build" }, false);
    expect(c).toContain("# Check");
    expect(c).toContain("pnpm vitest run test/a.test.ts");
    expect(c).toContain("Do not run the full build, lint or test suite.");
    expect(c).toContain("Do not modify locked test paths");
    expect(c).toContain("pnpm build");
  });

  it("AC-19: task card without a check says so", () => {
    const { check: _check, ...rest } = task as Task & { check?: string };
    expect(taskCard(rest as Task, "sum", { build: "pnpm build" }, false)).toContain(
      "No check command",
    );
  });

  it("commandFixPrompt names the command, its output and the locked-test rule", () => {
    const c = commandFixPrompt("build", "pnpm build", "BOOM");
    for (const s of [
      "build",
      "pnpm build",
      "BOOM",
      "fails on this branch",
      "Do not modify locked test paths",
    ])
      expect(c).toContain(s);
  });
});

describe("builder agent docs", () => {
  it.each(["backend", "infra", "uiux", "test"])("FR-8: %s-builder mentions the check rule", (n) => {
    const text = readFileSync(join(PKG, ".claude/agents", `${n}-builder.md`), "utf8").toLowerCase();
    expect(text).toContain("check");
    expect(text).toContain("full build, lint or test suite");
  });
});
