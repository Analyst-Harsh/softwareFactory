import { Spinner } from "@inkjs/ui";
import { Box, Text, useInput } from "ink";
import BigText from "ink-big-text";
import Gradient from "ink-gradient";
import { type ReactNode, useEffect, useState } from "react";
import {
  type AgentView,
  agentStats,
  type DashState,
  fitLog,
  headerStats,
  type PhaseView,
  visibleAgents,
} from "./model.js";
import { fmtClock, fmtElapsed, modelBadge, sym, theme } from "./theme.js";

const Divider = () => (
  <Box
    borderStyle="single"
    borderColor={theme.muted}
    borderTop
    borderBottom={false}
    borderLeft={false}
    borderRight={false}
  />
);

function Phase({ p }: { p: PhaseView }) {
  const [s, color] = {
    done: [sym.done, theme.success],
    running: [sym.running, theme.accent],
    failed: [sym.failed, theme.error],
    pending: [sym.pending, theme.muted],
  }[p.status];
  const name = p.id.charAt(0).toUpperCase() + p.id.slice(1);
  const round =
    p.round && p.status === "running" ? ` r${p.round}${p.maxRounds ? `/${p.maxRounds}` : ""}` : "";
  return (
    <Text color={color} bold={p.status === "running"}>
      {s} {name}
      {round}
    </Text>
  );
}

function AgentRow({ a, wide }: { a: AgentView; wide: boolean }) {
  const roleColor = a.role ? theme[a.role] : theme.accent;
  const stats = agentStats(a);
  const model = a.model ? modelBadge(a.model) : undefined;
  return (
    <Box gap={1}>
      <Box width={wide ? 36 : 28} flexShrink={0}>
        <Text color={roleColor} wrap="truncate">
          {a.role === "goldfish" ? sym.goldfish : sym.elephant} {a.name}
          {a.role && wide ? <Text color={theme.muted}> ({a.role})</Text> : null}
        </Text>
      </Box>
      <Box width={11} flexShrink={0}>
        <Text color={model?.color} wrap="truncate">
          {model?.label ?? ""}
        </Text>
      </Box>
      <Box flexGrow={1} flexShrink={1} gap={1}>
        {a.status === "running" ? (
          <>
            <Spinner />
            <Text wrap="truncate">{a.activity}</Text>
          </>
        ) : (
          <Text wrap="truncate" color={a.status === "failed" ? theme.error : undefined}>
            <Text color={a.status === "failed" ? theme.error : theme.success}>
              {a.status === "failed" ? sym.failed : sym.done}
            </Text>{" "}
            {a.activity}
          </Text>
        )}
      </Box>
      {stats ? (
        <Box flexShrink={0}>
          <Text color={theme.muted}>{stats}</Text>
        </Box>
      ) : null}
    </Box>
  );
}

export interface DashboardProps {
  state: DashState;
  columns: number;
  rows: number;
  /** false while a panel owns the keyboard. */
  keysActive: boolean;
  onPause: () => void;
  children?: ReactNode; // panel rendered under the dashboard
}

export function Dashboard({ state, columns, rows, keysActive, onPause, children }: DashboardProps) {
  const [expanded, setExpanded] = useState(false);
  const [now, setNow] = useState(Date.now());
  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(t);
  }, []);
  useInput(
    (input) => {
      if (input === "p" || input === "q") onPause();
      if (input === "l") setExpanded((x) => !x);
    },
    { isActive: keysActive },
  );

  const agents = visibleAgents(state);
  const hs = headerStats(state);
  // Log text wraps, so it is never cut off. The whole view must stay shorter than the window, or Ink redraws badly.
  const nameWidth = Math.max(0, ...state.log.map((l) => l.agent?.length ?? 0));
  const labelWidth = Math.max(6, ...state.log.map((l) => l.label.length));
  const textWidth = Math.max(20, columns - 4 - 8 - nameWidth - labelWidth - 5);
  const banner = columns >= 90 && rows >= 40;
  const phaseLines = Math.ceil(
    state.phases.reduce((n, p) => n + p.id.length + 10, 0) / Math.max(1, columns - 24),
  );
  // 8: borders, title, dividers, keys, one spare
  const free = rows - 8 - (banner ? 6 : 0) - phaseLines - Math.max(1, agents.length);
  const room = Math.min(children ? 6 : expanded ? free : 12, free);
  const log = fitLog(state.log, textWidth, Math.max(4, room));
  const head = ["factory", state.runId && `run ${state.runId}`, state.title]
    .filter(Boolean)
    .join(" · ");

  return (
    <Box flexDirection="column" width={columns}>
      {banner ? (
        <Gradient name="vice">
          <BigText text="factory" font="tiny" />
        </Gradient>
      ) : null}
      <Box flexDirection="column" borderStyle="round" borderColor={theme.accent} paddingX={1}>
        <Box justifyContent="space-between">
          <Text bold color={theme.accent} wrap="truncate">
            {head}
          </Text>
          <Text>
            <Text color={theme.warn}>{hs.cost}</Text>
            <Text color={theme.muted}>
              {" "}
              · {hs.tokens} · {fmtElapsed(now - state.startedAt)}
            </Text>
          </Text>
        </Box>
        <Box columnGap={2} flexWrap="wrap">
          {state.phases.map((p) => (
            <Phase key={p.id} p={p} />
          ))}
        </Box>
        <Divider />
        {agents.length ? (
          agents.map((a) => <AgentRow key={a.name} a={a} wide={columns >= 110} />)
        ) : (
          <Text color={theme.muted}>no agents yet</Text>
        )}
        <Divider />
        {log.map((l, i) => (
          // biome-ignore lint/suspicious/noArrayIndexKey: append-only ring buffer, lines never reorder
          <Box key={`${l.ts}-${i}`} gap={1}>
            <Box flexShrink={0}>
              <Text>
                <Text color={theme.muted}>{fmtClock(l.ts)} </Text>
                <Text color={theme.accent}>{(l.agent ?? "").padEnd(nameWidth)} </Text>
                <Text bold>{l.label.padEnd(labelWidth)}</Text>
              </Text>
            </Box>
            <Box width={textWidth}>
              <Text color={l.isError ? theme.error : theme.muted}>
                {l.isError ? `${sym.failed} ` : ""}
                {l.text}
              </Text>
            </Box>
          </Box>
        ))}
        <Divider />
        <Box gap={2}>
          <Text
            color={theme.muted}
          >{`[p] pause  [l] ${expanded ? "less" : "logs"}  [q] pause`}</Text>
          {state.pausing ? <Text color={theme.warn}>⏸ pausing at next safe point</Text> : null}
        </Box>
      </Box>
      {children}
    </Box>
  );
}
