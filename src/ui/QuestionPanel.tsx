import { Badge, MultiSelect, Select, TextInput } from "@inkjs/ui";
import { Box, Text } from "ink";
import { useState } from "react";
import type { Question } from "../types.js";
import { DECIDE_TEXT, theme } from "./theme.js";

export const OTHER = "__other";
export const DECIDE = "__decide";

type Mode = { kind: "pick" } | { kind: "other"; picked: string[] } | { kind: "review" };

export function QuestionPanel({
  questions,
  onDone,
}: {
  questions: Question[];
  onDone: (a: Record<string, string>) => void;
}) {
  const [idx, setIdx] = useState(0);
  const [answers, setAnswers] = useState<string[]>([]);
  const [mode, setMode] = useState<Mode>({ kind: "pick" });
  const [fromReview, setFromReview] = useState(false);
  const q = questions[idx];

  const commit = (answer: string) => {
    const next = [...answers];
    next[idx] = answer;
    setAnswers(next);
    if (fromReview || idx === questions.length - 1) setMode({ kind: "review" });
    else {
      setIdx(idx + 1);
      setMode({ kind: "pick" });
    }
  };
  const handlePicked = (values: string[]) => {
    if (values.includes(DECIDE)) return commit(DECIDE_TEXT);
    const labels = values.filter((v) => v !== OTHER);
    if (values.includes(OTHER)) setMode({ kind: "other", picked: labels });
    else if (labels.length) commit(labels.join(", "));
  };

  if (mode.kind === "review") {
    const opts = [
      { label: "✔ Confirm answers", value: "confirm" },
      ...questions.map((x, i) => ({
        label: `Change ${x.header}: ${answers[i]}`,
        value: String(i),
      })),
    ];
    return (
      <Box flexDirection="column" borderStyle="round" borderColor={theme.accent} paddingX={1}>
        <Text bold>Review answers</Text>
        {questions.map((x, i) => (
          <Text key={x.question} wrap="truncate">
            <Text color={theme.muted}>{x.question} </Text>→{" "}
            <Text color={theme.success}>{answers[i]}</Text>
          </Text>
        ))}
        <Select
          key={`review-${answers.join("|")}`}
          visibleOptionCount={opts.length}
          options={opts}
          onChange={(v) => {
            if (v === "confirm")
              return onDone(Object.fromEntries(questions.map((x, i) => [x.question, answers[i]])));
            setIdx(Number(v));
            setFromReview(true);
            setMode({ kind: "pick" });
          }}
        />
      </Box>
    );
  }

  const options = [
    ...q.options.map((o) => ({
      label: o.description ? `${o.label} — ${o.description}` : o.label,
      value: o.label,
    })),
    { label: "Other (type answer)", value: OTHER },
    { label: DECIDE_TEXT, value: DECIDE },
  ];
  return (
    <Box flexDirection="column" borderStyle="round" borderColor={theme.accent} paddingX={1}>
      <Box gap={1}>
        <Text color={theme.muted}>
          Q{idx + 1}/{questions.length}
        </Text>
        <Badge color={theme.accent}>{q.header}</Badge>
      </Box>
      <Text bold>{q.question}</Text>
      {mode.kind === "other" ? (
        <Box gap={1}>
          <Text color={theme.accent}>›</Text>
          <TextInput
            placeholder="type your answer, Enter to submit"
            onSubmit={(t) => {
              const all = [...mode.picked, t.trim()].filter(Boolean);
              if (all.length) commit(all.join(", "));
              else setMode({ kind: "pick" });
            }}
          />
        </Box>
      ) : q.multiSelect ? (
        <>
          <Text color={theme.muted}>space toggles · enter submits</Text>
          <MultiSelect
            key={`m${idx}`}
            visibleOptionCount={options.length}
            options={options}
            onSubmit={handlePicked}
          />
        </>
      ) : (
        <Select
          key={`s${idx}`}
          visibleOptionCount={options.length}
          options={options}
          onChange={(v) => handlePicked([v])}
        />
      )}
    </Box>
  );
}
