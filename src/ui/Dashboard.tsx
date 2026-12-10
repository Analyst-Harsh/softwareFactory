import { Spinner } from "@inkjs/ui";
import { Box, Text, useInput } from "ink";
import BigText from "ink-big-text";
import Gradient from "ink-gradient";
import { type ReactNode, useEffect, useState } from "react";
import {
  type AgentView,
  agentStats,
  type DashState,
  headerStats,
  type PhaseView,
  visibleAgents,
} from "./model.js";
import { fmtClock, fmtElapsed, sym, theme } from "./theme.js";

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

function AgentRow({ a }: { a: AgentView }) {
  const roleColor = a.role ? theme[a.role] : theme.accent;
  const stats = agentStats(a);
  return (
    <Box gap={1}>
      <Box width={30}>
        <Text color={roleColor} wrap="truncate">
          {a.role === "goldfish" ? sym.goldfish : sym.elephant} {a.name}
          {a.role ? <Text color={theme.muted}> ({a.role})</Text> : null}
        </Text>
      </Box>
      <Box flexGrow={1}>
        {a.status === "running" ? (
          <Spinner label={a.activity} />
        ) : (
          <Text wrap="truncate" color={a.status === "failed" ? theme.error : undefined}>
            <Text color={a.status === "failed" ? theme.error : theme.success}>
              {a.status === "failed" ? sym.failed : sym.done}
            </Text>{" "}
            {a.activity}
          </Text>
        )}
      </Box>
      {stats ? <Text color={theme.muted}>{stats}</Text> : null}
    </Box>
  );
}

export interface DashboardProps {
  state: DashState;
  columns: number;
  /** false while a panel owns the keyboard. */
  keysActive: boolean;
  onPause: () => void;
  children?: ReactNode; // panel rendered under the dashboard
}

export function Dashboard({ state, columns, keysActive, onPause, children }: DashboardProps) {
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
  const log = state.log.slice(expanded ? -30 : -6);
  const head = ["factory", state.runId && `run ${state.runId}`, state.title]
    .filter(Boolean)
    .join(" · ");

  return (
    <Box flexDirection="column" width={columns}>
      {columns >= 90 ? (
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
        <Box gap={2} flexWrap="wrap">
          {state.phases.map((p) => (
            <Phase key={p.id} p={p} />
          ))}
        </Box>
        <Divider />
        {agents.length ? (
          agents.map((a) => <AgentRow key={a.name} a={a} />)
        ) : (
          <Text color={theme.muted}>no agents yet</Text>
        )}
        <Divider />
        {log.map((l, i) => (
          // biome-ignore lint/suspicious/noArrayIndexKey: append-only ring buffer, lines never reorder
          <Text key={`${l.ts}-${i}`} wrap="truncate">
            <Text color={theme.muted}>{fmtClock(l.ts)} </Text>
            <Text color={theme.accent}>{(l.agent ?? "").padEnd(10).slice(0, 10)} </Text>
            <Text bold>{l.label.padEnd(6)} </Text>
            <Text color={theme.muted}>{l.text}</Text>
          </Text>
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
