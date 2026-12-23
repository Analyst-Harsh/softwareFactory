import { ConfirmInput } from "@inkjs/ui";
import { Box, type Instance, render, Text, useInput, useWindowSize } from "ink";
import { useRef, useSyncExternalStore } from "react";
import type {
  FactoryEvent,
  GateDecision,
  GateRequest,
  HumanIO,
  Problem,
  ProblemAnswer,
  Question,
} from "../types.js";
import { Dashboard } from "./Dashboard.js";
import { GatePanel } from "./GatePanel.js";
import { type Action, type DashState, initialState, reduce } from "./model.js";
import { ProblemPanel } from "./ProblemPanel.js";
import { QuestionPanel } from "./QuestionPanel.js";
import { theme } from "./theme.js";

type Pending =
  | { kind: "ask"; questions: Question[]; resolve: (a: Record<string, string>) => void }
  | { kind: "gate"; req: GateRequest; resolve: (d: GateDecision) => void }
  | { kind: "problem"; problem: Problem; resolve: (a: ProblemAnswer) => void }
  | { kind: "confirm"; message: string; resolve: (b: boolean) => void };

interface Snapshot {
  dash: DashState;
  queue: Pending[]; // first item is shown; the rest wait
}

/** Tiny external store for useSyncExternalStore. */
class Store {
  snap: Snapshot;
  private subs = new Set<() => void>();
  constructor(dash: DashState) {
    this.snap = { dash, queue: [] };
  }
  subscribe = (fn: () => void) => {
    this.subs.add(fn);
    return () => this.subs.delete(fn);
  };
  get = () => this.snap;
  set(s: Partial<Snapshot>) {
    this.snap = { ...this.snap, ...s };
    for (const f of this.subs) f();
  }
  dispatch = (a: Action) => this.set({ dash: reduce(this.snap.dash, a) });
  enqueue = (p: Pending) => this.set({ queue: [...this.snap.queue, p] });
  /** Wraps a resolver so finishing it also removes the panel. */
  finish =
    <T,>(p: Pending, resolve: (v: T) => void) =>
    (v: T) => {
      this.set({ queue: this.snap.queue.filter((x) => x !== p) });
      resolve(v);
    };
}

function App({ store, onExit }: { store: Store; onExit: () => void }) {
  const { dash, queue } = useSyncExternalStore(store.subscribe, store.get);
  const { columns, rows } = useWindowSize();
  const ctrlC = useRef(0);
  useInput((input, key) => {
    if (!(key.ctrl && input === "c")) return;
    if (++ctrlC.current >= 2) onExit();
    else store.dispatch({ type: "pause" });
  });
  const p = queue[0];
  // A problem gets the whole window: the dashboard would push its fixes off a small one.
  if (p?.kind === "problem")
    return (
      <ProblemPanel
        key={p.problem.file}
        problem={p.problem}
        pausing={dash.pausing}
        onDone={store.finish(p, p.resolve)}
      />
    );
  let panel = null;
  if (p?.kind === "ask")
    panel = (
      <QuestionPanel
        key={queue.length}
        questions={p.questions}
        onDone={store.finish(p, p.resolve)}
      />
    );
  else if (p?.kind === "gate")
    panel = <GatePanel req={p.req} onDone={store.finish(p, p.resolve)} />;
  else if (p?.kind === "confirm")
    panel = (
      <Box borderStyle="round" borderColor={theme.warn} paddingX={1} gap={1}>
        <Text bold>{p.message}</Text>
        <ConfirmInput
          onConfirm={() => store.finish(p, p.resolve)(true)}
          onCancel={() => store.finish(p, p.resolve)(false)}
        />
      </Box>
    );
  return (
    <Dashboard
      state={dash}
      columns={columns}
      rows={rows}
      keysActive={!p}
      onPause={() => store.dispatch({ type: "pause" })}
    >
      {panel}
    </Dashboard>
  );
}

export class InkIO implements HumanIO {
  private store: Store;
  private ink: Instance;
  constructor(opts: { title: string; runId?: string; phases: { id: string; type: string }[] }) {
    this.store = new Store(initialState(opts));
    this.ink = render(
      <App
        store={this.store}
        onExit={() => {
          this.close();
          process.exit(130);
        }}
      />,
      { exitOnCtrlC: false },
    );
  }
  ask(questions: Question[]) {
    return new Promise<Record<string, string>>((resolve) =>
      this.store.enqueue({ kind: "ask", questions, resolve }),
    );
  }
  gate(req: GateRequest) {
    return new Promise<GateDecision>((resolve) =>
      this.store.enqueue({ kind: "gate", req, resolve }),
    );
  }
  confirm(message: string) {
    return new Promise<boolean>((resolve) =>
      this.store.enqueue({ kind: "confirm", message, resolve }),
    );
  }
  problem(problem: Problem) {
    return new Promise<ProblemAnswer>((resolve) =>
      this.store.enqueue({ kind: "problem", problem, resolve }),
    );
  }
  notify(e: FactoryEvent) {
    this.store.dispatch(e);
  }
  pauseRequested() {
    return this.store.snap.dash.pausing;
  }
  close() {
    this.ink.unmount();
  }
}
