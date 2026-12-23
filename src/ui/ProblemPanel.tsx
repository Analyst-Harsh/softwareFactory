import { readFileSync } from "node:fs";
import { TextInput } from "@inkjs/ui";
import { Box, Text, useInput, useWindowSize } from "ink";
import { useState } from "react";
import { KEYS, layout, type Row, wrap } from "../problem.js";
import type { Problem, ProblemAnswer, ProblemChoice } from "../types.js";
import { Viewer } from "./GatePanel.js";
import { theme } from "./theme.js";

type Mode =
  | { kind: "menu" }
  | { kind: "view" }
  | { kind: "message" }
  | { kind: "sure"; choice: ProblemChoice };

function Line({ row }: { row: Row }) {
  if (row.kind === "title")
    return (
      <Text bold color={theme.error}>
        {row.text}
      </Text>
    );
  if (row.kind === "heading")
    return (
      <Text bold color={theme.accent}>
        {row.text}
      </Text>
    );
  if (row.kind === "choice")
    return (
      <Text>
        <Text bold color={theme.accent}>
          {row.text.slice(0, 3)}
        </Text>
        {row.text.slice(3)}
      </Text>
    );
  // An empty <Text> would take no line.
  return (
    <Text>
      {row.label === undefined ? null : <Text bold>{row.label.padEnd(12)}</Text>}
      {row.text || " "}
    </Text>
  );
}

/** A failure and what can be done about it. Enter does nothing in the menu, so nothing is accepted by accident. */
export function ProblemPanel({
  problem: p,
  pausing,
  onDone,
}: {
  problem: Problem;
  pausing: boolean;
  onDone: (a: ProblemAnswer) => void;
}) {
  const { columns, rows } = useWindowSize();
  const [mode, setMode] = useState<Mode>({ kind: "menu" });
  const width = Math.max(30, columns - 4);
  const menu = () => setMode({ kind: "menu" });

  useInput(
    (input, key) => {
      if (mode.kind === "sure") {
        if (input === "y") onDone({ action: mode.choice.action });
        else if (input === "n" || key.escape) menu();
        return;
      }
      if (input === "v") return setMode({ kind: "view" });
      const choice = p.choices.find((c) => KEYS[c.action] === input);
      if (!choice) return;
      if (choice.action === "message") setMode({ kind: "message" });
      else if (choice.confirm) setMode({ kind: "sure", choice });
      else onDone({ action: choice.action });
    },
    { isActive: mode.kind === "menu" || mode.kind === "sure" },
  );
  useInput((_, key) => key.escape && menu(), { isActive: mode.kind === "message" });

  if (mode.kind === "view") {
    const text = wrap(readFileSync(p.file, "utf8"), width).join("\n");
    return <Viewer title="Full output" text={text} onBack={menu} />;
  }

  // 4: borders, and Ink needs a spare line. Writing a message takes 2 lines more than the menu it replaces.
  const room = rows - 4 - (pausing ? 1 : 0);
  let body = layout(p, width, room);
  if (mode.kind === "message")
    body = layout({ ...p, choices: [] }, width, room - 2).filter((r) => r.kind !== "choice");
  if (mode.kind === "sure") body = body.filter((r) => r.kind === "title");
  return (
    <Box
      flexDirection="column"
      borderStyle="round"
      borderColor={theme.error}
      paddingX={1}
      width={columns}
    >
      {body.map((row, i) => (
        // biome-ignore lint/suspicious/noArrayIndexKey: rows are recomputed as a whole
        <Line key={i} row={row} />
      ))}
      {mode.kind === "message" ? (
        <>
          <Text color={theme.muted}>Your message · Enter sends · Esc goes back</Text>
          <Box gap={1}>
            <Text color={theme.accent}>›</Text>
            <TextInput
              onSubmit={(t) => (t.trim() ? onDone({ action: "message", message: t }) : menu())}
            />
          </Box>
        </>
      ) : null}
      {mode.kind === "sure" ? (
        <>
          <Text> </Text>
          <Text bold>{mode.choice.label}?</Text>
          <Text>{mode.choice.confirm}</Text>
          <Text> </Text>
          <Text>[y] yes{"    "}[n] no, go back</Text>
        </>
      ) : null}
      {pausing ? (
        <Text color={theme.warn}>⏸ pausing once you have answered (Ctrl-C again to exit)</Text>
      ) : null}
    </Box>
  );
}
