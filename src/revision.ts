// Pure: applies the planner's revision of a plan, which holds only what changed.
import type { PlanEdit, PlanOutput, PlanRevision, Task } from "./types.js";

const TASK_TEXT = ["title", "description", "interfaces"] as const;
const TASK_COMMANDS = ["check", "typeCheck"] as const;
const has = <T extends string>(list: readonly T[], x: string): x is T => list.includes(x as T);
const blank = (s?: string) => !s?.trim();

/** The text with `old` replaced; throws if `old` is not there exactly once. An empty field takes an empty `old`. */
function replaceOnce(text: string, { old, new: next }: PlanEdit): string {
  if (old === "" && blank(text)) return next;
  const found = old === "" ? 0 : text.split(old).length - 1;
  if (found !== 1) throw new Error(`"old" must match exactly once, but matches ${found} times`);
  return text.replace(old, () => next); // a function, so "$&" in the new text stays as written
}

/** A list with one item changed, added (empty `old`) or removed (empty `new`). */
function replaceItem(items: string[], { old, new: next }: PlanEdit): string[] {
  if (old === "") return next === "" ? items : [...items, next];
  if (items.filter((i) => i === old).length !== 1)
    throw new Error('"old" must be exactly one complete item of the list');
  return items.flatMap((i) => (i !== old ? [i] : next === "" ? [] : [next]));
}

function editTask(task: Task, e: PlanEdit): Task {
  if (has(TASK_TEXT, e.field)) return { ...task, [e.field]: replaceOnce(task[e.field] ?? "", e) };
  // Set as a whole: the factory may have dropped a blocked command the planner still remembers.
  if (has(TASK_COMMANDS, e.field)) return { ...task, [e.field]: e.new || undefined };
  if (e.field === "acceptance")
    return { ...task, acceptance: replaceItem(task.acceptance ?? [], e) };
  throw new Error(`can't edit "${e.field}"; return the whole card in "tasks"`);
}

/**
 * The base plan with a revision on top: whatever the revision leaves blank or out stays as it was.
 * Nothing is applied if any part can't be: then the problems are returned instead.
 */
export function revisePlan(base: PlanOutput, r: PlanRevision): PlanOutput | string[] {
  const problems: string[] = [];
  const plan: PlanOutput = {
    ...base,
    summary: blank(r.summary) ? base.summary : r.summary,
    body: blank(r.body) ? base.body : r.body,
    commands: {
      ...base.commands,
      ...Object.fromEntries(Object.entries(r.commands ?? {}).filter(([, v]) => v)),
    },
    branch: r.branch || base.branch,
  };

  const removed = new Set(r.removeTasks ?? []);
  for (const id of removed)
    if (!base.tasks.some((t) => t.id === id)) problems.push(`removeTasks: there is no task ${id}`);
  const cards = new Map((r.tasks ?? []).map((t) => [t.id, t]));
  for (const id of cards.keys())
    if (removed.has(id)) problems.push(`task ${id} is both in "tasks" and in "removeTasks"`);
  const known = new Set(base.tasks.map((t) => t.id));
  plan.tasks = [
    ...base.tasks.map((t) => cards.get(t.id) ?? t),
    ...[...cards.values()].filter((t) => !known.has(t.id)),
  ]
    .filter((t) => !removed.has(t.id))
    .map((t) => ({ ...t, deps: (t.deps ?? []).filter((d) => !removed.has(d)) }));

  for (const e of r.edits ?? []) {
    try {
      if (e.task) {
        const i = plan.tasks.findIndex((t) => t.id === e.task);
        if (i < 0) throw new Error("there is no such task");
        plan.tasks[i] = editTask(plan.tasks[i], e);
      } else if (e.field === "body" || e.field === "summary") {
        if (!blank(r[e.field])) throw new Error(`"${e.field}" was also returned in full`);
        plan[e.field] = replaceOnce(plan[e.field], e);
      } else throw new Error('without a "task", the field is "body" or "summary"');
    } catch (err) {
      const quote = e.old ? ` ("${e.old.slice(0, 80)}")` : "";
      problems.push(`${e.task ? `${e.task} ` : ""}${e.field}${quote}: ${(err as Error).message}`);
    }
  }

  const declined = new Map(base.declined.map((d) => [d.issue, d]));
  for (const d of r.declined ?? []) {
    if (blank(d.reason)) declined.delete(d.issue);
    else declined.set(d.issue, d);
  }
  plan.declined = [...declined.values()];
  return problems.length ? problems : plan;
}
