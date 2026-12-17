// Task state of the Loom Code app, derived from Loom's records (pure; the app never keeps a second copy):
//   queued = a `task` record no action record and no live run names; running = a live lease whose run's task
//   matches; done = an `action` record names it. A task is matched by its text, oldest first, one record each.
export interface TaskRecord { id: string; task: string; at: string }
export interface Usage { input_tokens?: number; output_tokens?: number; total_tokens?: number }
export interface ActionRecord { task: string; outcome: "success" | "failure"; session: string | null; leaseId: string; usage: Usage | null; error?: string }
export interface RunInfo { leaseId: string; task: string | null; session: string | null; live: boolean }
export type TaskState = "queued" | "running" | "done"
export interface TaskView {
  key: string
  text: string
  state: TaskState
  outcome?: "success" | "failure"
  session?: string
  leaseId?: string
  usage?: Usage
  error?: string
}

/** The record that drops a queued task (pushed through the bundle's run-record adapter; Loom stores it once by `key`). */
export const dropRecord = (task: TaskRecord) => ({ type: "task_dropped", task: task.task, key: `drop:${task.id}` })
/** The task observation ids the `task_dropped` records name (`drop:<id>`). */
export const droppedIds = (keys: readonly string[]) => new Set(keys.flatMap((k) => (k.startsWith("drop:") ? [k.slice(5)] : [])))

/** A task dropped before it ran is gone: a task an action names, or a run holds, still shows. */
export function deriveTasks(records: readonly TaskRecord[], actions: readonly ActionRecord[], runs: readonly RunInfo[], dropped: ReadonlySet<string> = new Set()): TaskView[] {
  const sorted = [...records].sort((a, b) => a.at.localeCompare(b.at) || a.id.localeCompare(b.id))
  const doneBy = new Map<string, ActionRecord[]>()
  for (const a of actions) doneBy.set(a.task, [...(doneBy.get(a.task) ?? []), a])
  const liveBy = new Map<string, RunInfo[]>()
  for (const r of runs) if (r.live && r.task !== null) liveBy.set(r.task, [...(liveBy.get(r.task) ?? []), r])
  const out: TaskView[] = []
  for (const t of sorted) {
    const a = doneBy.get(t.task)?.shift()
    if (a) {
      out.push({ key: t.id, text: t.task, state: "done", outcome: a.outcome, session: a.session ?? undefined, leaseId: a.leaseId, usage: a.usage ?? undefined, error: a.error })
      continue
    }
    const r = liveBy.get(t.task)?.shift()
    if (!r && dropped.has(t.id)) continue
    if (r) out.push({ key: t.id, text: t.task, state: "running", session: r.session ?? undefined, leaseId: r.leaseId })
    else out.push({ key: t.id, text: t.task, state: "queued" })
  }
  // A live run whose text matches no task record (the model reworded it) is still shown, as running.
  for (const list of liveBy.values()) for (const r of list) out.push({ key: `run:${r.leaseId}`, text: r.task ?? "", state: "running", session: r.session ?? undefined, leaseId: r.leaseId })
  return out
}
