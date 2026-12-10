import {
  appendFileSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { parseDocument } from "yaml";
import type { RunAgent } from "./agent.js";
import { loadAgents } from "./config.js";
import { git, hasCommits, repoRootOf } from "./git.js";
import type { Commands, DocOutput, FactoryEvent, HumanIO } from "./types.js";

const TEMPLATES = fileURLToPath(new URL("../templates", import.meta.url));
const FACTORY_FILES = /^(\.factory\/|\.claude\/|CLAUDE\.md$|\.gitignore$)/;
const COMMIT_HINT = ".factory/workflows .factory/project.md .claude/agents CLAUDE.md .gitignore";

const MAP_SCHEMA = {
  type: "object",
  properties: {
    summary: { type: "string", description: "5-10 line summary shown to the user" },
    body: { type: "string", description: "full markdown project map" },
    commands: {
      type: "object",
      properties: {
        install: { type: "string" },
        build: { type: "string" },
        lint: { type: "string" },
        test: { type: "string" },
      },
    },
  },
  required: ["summary", "body"],
};

const MAP_PROMPT = `Map this existing codebase for an automated software factory. Do not modify any files.
Produce a project map in markdown covering: stack and frameworks; folder layout and key modules; conventions
(style, naming, error handling, testing); entry points; and exactly how to install, build, lint and test
(detect from package.json, Makefile, CI config, etc.). Return {summary, body, commands} where commands holds
only the shell commands you actually detected (omit unknown ones).`;

/** Copy files from templates/<sub> to <cwd>/<sub> where missing. */
function copyMissing(cwd: string, sub: string, ext: string, notify: (m: string) => void): void {
  const src = join(TEMPLATES, sub);
  if (!existsSync(src)) return;
  mkdirSync(join(cwd, sub), { recursive: true });
  for (const f of readdirSync(src).filter((f) => f.endsWith(ext))) {
    const dest = join(cwd, sub, f);
    if (existsSync(dest)) continue;
    copyFileSync(join(src, f), dest);
    notify(`added ${sub}/${f}`);
  }
}

function fillCommands(cwd: string, cmds: Commands): void {
  const dir = join(cwd, ".factory", "workflows");
  if (!existsSync(dir)) return;
  for (const f of readdirSync(dir).filter((f) => /\.ya?ml$/.test(f))) {
    const doc = parseDocument(readFileSync(join(dir, f), "utf8"));
    let changed = false;
    for (const [k, v] of Object.entries(cmds)) {
      if (!v || doc.getIn(["commands", k])) continue;
      doc.setIn(["commands", k], v);
      changed = true;
    }
    if (changed) writeFileSync(join(dir, f), doc.toString());
  }
}

export async function initProject(opts: {
  cwd: string;
  yes?: boolean;
  io: HumanIO;
  runAgent: RunAgent;
}): Promise<void> {
  const { io } = opts;
  const emit = (e: Omit<FactoryEvent, "ts" | "runId">) =>
    io.notify({ ...e, ts: new Date().toISOString(), runId: "init" });
  const log = (message: string) => emit({ type: "log", phase: "init", data: { message } });

  let cwd = repoRootOf(opts.cwd);
  if (!cwd) {
    cwd = opts.cwd;
    git(["init"], cwd);
    log("initialised git repository");
  }
  const greenfield = !hasCommits(cwd);
  const existing =
    !greenfield &&
    git(["ls-files"], cwd)
      .split("\n")
      .some((f) => f && !FACTORY_FILES.test(f));

  copyMissing(cwd, ".claude/agents", ".md", log);
  copyMissing(cwd, ".factory/workflows", ".yaml", log);

  const gi = join(cwd, ".gitignore");
  const lines = existsSync(gi) ? readFileSync(gi, "utf8").split(/\r?\n/) : [];
  const missing = [".factory/runs", ".factory/worktrees"].filter(
    (l) => !lines.includes(l) && !lines.includes(`${l}/`),
  );
  if (missing.length) {
    const prefix = lines.length && lines[lines.length - 1] !== "" ? "\n" : "";
    appendFileSync(gi, `${prefix}${missing.join("\n")}\n`);
    log(`added ${missing.join(", ")} to .gitignore`);
  }

  const claudeMd = join(cwd, "CLAUDE.md");
  if (!existsSync(claudeMd) && existsSync(join(TEMPLATES, "CLAUDE.md"))) {
    copyFileSync(join(TEMPLATES, "CLAUDE.md"), claudeMd);
    if (existing)
      appendFileSync(
        claudeMd,
        "\nSee `.factory/project.md` for the project map (stack, layout, commands).\n",
      );
    log("added CLAUDE.md");
  }

  if (greenfield) {
    git(["add", "--", ...COMMIT_HINT.split(" ").filter((p) => existsSync(join(cwd, p)))], cwd);
    git(["commit", "-m", "chore: add software factory config"], cwd);
    log("created initial commit");
    return;
  }
  if (!existing) return;

  const mapper = loadAgents(cwd).get("codebase-mapper");
  if (!mapper) throw new Error("Agent codebase-mapper not found in .claude/agents");
  const readOnly = {
    ...mapper,
    tools: mapper.tools.filter((t) => !/^(Write|Edit|MultiEdit|NotebookEdit)$/.test(t)),
  };
  const projectMd = join(cwd, ".factory", "project.md");
  let prompt = MAP_PROMPT;
  let resume: string | undefined;
  let costUsd = 0;
  for (let revision = 1; ; revision++) {
    log("mapping codebase…");
    const res = await opts.runAgent<DocOutput & { commands?: Commands }>({
      agent: readOnly,
      prompt,
      cwd,
      runId: "init",
      phase: "init",
      emit,
      io,
      schema: MAP_SCHEMA,
      resume,
    });
    costUsd += res.costUsd;
    if (!res.ok || !res.output)
      throw new Error(`codebase-mapper failed: ${res.error ?? "no output"}`);
    const { summary, body, commands = {} } = res.output;
    writeFileSync(projectMd, body);
    const details = (["install", "build", "lint", "test"] as const).map(
      (k) => `${k}: ${commands[k] || "(not detected)"}`,
    );
    const decision = opts.yes
      ? ({ action: "approve" } as const)
      : await io.gate({
          title: "Confirm project map",
          path: projectMd,
          revision,
          summary,
          details,
          costUsd,
        });
    if (decision.action === "quit") return;
    if (decision.action === "changes") {
      prompt = decision.notes;
      resume = res.sessionId;
      continue;
    }
    fillCommands(cwd, commands);
    log(
      `done. Commit the factory setup: git add ${COMMIT_HINT} && git commit -m "chore: add software factory config"`,
    );
    return;
  }
}
