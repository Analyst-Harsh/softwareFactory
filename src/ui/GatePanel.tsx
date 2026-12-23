import { Select, TextInput } from "@inkjs/ui";
import { Box, Text, useApp, useInput, useWindowSize } from "ink";
import Link from "ink-link";
import { useState } from "react";
import type { GateDecision, GateRequest } from "../types.js";
import {
  diffSnapshot,
  editLabel,
  gitDiff,
  openDiff,
  readOr,
  reconcileNotes,
  renderMarkdown,
  runEditor,
} from "./files.js";
import { fmtCost, theme } from "./theme.js";

/** Scrollable text viewer: ↑/↓, PgUp/PgDn, space; q/esc back. */
export function Viewer({
  title,
  text,
  onBack,
}: {
  title: string;
  text: string;
  onBack: () => void;
}) {
  const { rows } = useWindowSize();
  const height = Math.max(5, rows - 6);
  const lines = text.split("\n");
  const max = Math.max(0, lines.length - height);
  const [top, setTop] = useState(0);
  useInput((input, key) => {
    const go = (d: number) => setTop((t) => Math.min(max, Math.max(0, t + d)));
    if (input === "q" || key.escape) onBack();
    else if (key.upArrow) go(-1);
    else if (key.downArrow) go(1);
    else if (key.pageUp) go(-height);
    else if (key.pageDown || input === " ") go(height);
  });
  return (
    <Box flexDirection="column" borderStyle="round" borderColor={theme.accent} paddingX={1}>
      <Text bold color={theme.accent}>
        {title}{" "}
        <Text color={theme.muted}>
          {top + 1}-{Math.min(lines.length, top + height)}/{lines.length} · ↑↓ PgUp PgDn space · q
          back
        </Text>
      </Text>
      <Text>{lines.slice(top, top + height).join("\n")}</Text>
    </Box>
  );
}

type Mode =
  | { kind: "menu" }
  | { kind: "view"; title: string; text: string }
  | { kind: "notes"; lines: string[] }
  | { kind: "edited"; diff: string };

export function GatePanel({
  req,
  onDone,
}: {
  req: GateRequest;
  onDone: (d: GateDecision) => void;
}) {
  const [mode, setMode] = useState<Mode>({ kind: "menu" });
  const { suspendTerminal } = useApp();
  const menu = () => setMode({ kind: "menu" });

  const edit = async () => {
    const snapshot = readOr(req.path);
    await suspendTerminal(() => runEditor(req.path)); // releases raw mode + alt screen, redraws after
    if (readOr(req.path) !== snapshot)
      setMode({ kind: "edited", diff: diffSnapshot(snapshot, req.path) });
  };

  useInput(
    (input) => {
      if (input === "v") setMode({ kind: "view", title: req.path, text: renderMarkdown(req.path) });
      else if (input === "d" && req.prevPath) {
        if (!openDiff(req.prevPath, req.path))
          setMode({ kind: "view", title: "diff", text: gitDiff(req.prevPath, req.path) });
      } else if (input === "e") void edit();
      else if (input === "c") setMode({ kind: "notes", lines: [] });
      else if (input === "a") onDone({ action: "approve" });
      else if (input === "q") onDone({ action: "quit" });
    },
    { isActive: mode.kind === "menu" },
  );

  if (mode.kind === "view") return <Viewer title={mode.title} text={mode.text} onBack={menu} />;
  if (mode.kind === "edited")
    return (
      <Box flexDirection="column" borderStyle="round" borderColor={theme.warn} paddingX={1}>
        <Text bold color={theme.warn}>
          You edited {req.path}
        </Text>
        <Text>{mode.diff.split("\n").slice(0, 30).join("\n")}</Text>
        <Select
          options={[
            { label: "Approve as edited", value: "approve" },
            { label: "Ask the agent to reconcile its work with my edits", value: "reconcile" },
            { label: "Back to the gate", value: "back" },
          ]}
          onChange={(v) =>
            v === "approve"
              ? onDone({ action: "approve" })
              : v === "reconcile"
                ? onDone({ action: "changes", notes: reconcileNotes(req.path) })
                : menu()
          }
        />
      </Box>
    );

  const prevRev = req.revision - 1;
  return (
    <Box flexDirection="column" borderStyle="round" borderColor={theme.accent} paddingX={1}>
      <Text bold color={theme.accent}>
        {req.title} · revision {req.revision} · {fmtCost(req.costUsd)} so far
      </Text>
      <Text>
        <Text bold>Summary:</Text> {req.summary}
      </Text>
      {req.details?.map((d) => (
        <Text key={d}>{d}</Text>
      ))}
      <Text>
        <Text bold>File:</Text>{" "}
        <Link url={`file://${req.path}`} fallback={false}>
          <Text color={theme.accent} underline>
            {req.path}
          </Text>
        </Link>
      </Text>
      <Box
        borderStyle="single"
        borderColor={theme.muted}
        borderTop
        borderBottom={false}
        borderLeft={false}
        borderRight={false}
      />
      {mode.kind === "notes" ? (
        <Box flexDirection="column">
          <Text color={theme.muted}>
            Notes for the agent · Enter adds a line · empty line submits (cancels if nothing typed)
          </Text>
          {mode.lines.length ? <Text>{mode.lines.map((l) => `  ${l}`).join("\n")}</Text> : null}
          <Box gap={1}>
            <Text color={theme.accent}>›</Text>
            <TextInput
              key={mode.lines.length}
              onSubmit={(t) => {
                if (t.trim()) return setMode({ kind: "notes", lines: [...mode.lines, t] });
                if (mode.lines.length) onDone({ action: "changes", notes: mode.lines.join("\n") });
                else menu();
              }}
            />
          </Box>
        </Box>
      ) : (
        <>
          <Text>
            [v] view{"   "}
            {req.prevPath ? `[d] diff vs v${prevRev}   ` : ""}[e] {editLabel()}
          </Text>
          <Text>
            [c] request changes{"   "}
            <Text color={theme.success}>[a] approve</Text>
            {"   "}[q] save & quit (resumable)
          </Text>
        </>
      )}
    </Box>
  );
}
