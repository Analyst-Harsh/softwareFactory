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
  workflowPath,
} from "../src/config.js";
import { addWorktree } from "../src/git.js";
import type { HumanIO } from "../src/types.js";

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
    for (const w of ["feature", "bugfix", "refactor"]) {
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
