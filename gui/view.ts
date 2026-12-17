// Pure view helpers for the Loom panel: grouping tasks by urgency, summarising model calls, shaping the bundle's facts.
import type { LedgerRow, State } from "./contract"

type S = (typeof State.Type)["projects"][number]
type Task = S["tasks"][number]
type Call = S["calls"][number]

/** Running first, then the queue in order (display only: Loom's model picks which task to hand over), then what is done (newest first). */
export function groupTasks(tasks: readonly Task[]) {
  return {
    running: tasks.filter((t) => t.state === "running"),
    queued: tasks.filter((t) => t.state === "queued"),
    done: tasks.filter((t) => t.state === "done").reverse(),
  }
}

export function summarizeCalls(calls: readonly Call[], task: string) {
  const own = calls.filter((c) => c.task === task)
  return { calls: own, count: own.length, input: own.reduce((n, c) => n + c.inputTokens, 0), output: own.reduce((n, c) => n + c.outputTokens, 0) }
}

export const bundleName = (path: string) => path.replace(/\/+$/, "").split(/[\\/]/).pop()?.replace(/\.ya?ml$/i, "").replace(/^bundle\./, "") || path

/** The held call's input as readable JSON; text that is not JSON stays as it is. */
export function prettyJson(text: string) {
  try {
    return JSON.stringify(JSON.parse(text), null, 2)
  } catch {
    return text
  }
}

/** The bundle's key facts from Loom's `GET /definition`; tolerant, since it is data from outside. */
export function bundleFacts(def: unknown) {
  const d = (def && typeof def === "object" ? def : {}) as Record<string, unknown>
  const inf = (d.inference && typeof d.inference === "object" ? d.inference : {}) as Record<string, unknown>
  const caps = (Array.isArray(d.capabilities) ? d.capabilities : []).flatMap((c) => {
    const x = c as Record<string, unknown>
    return typeof x?.method === "string" ? [{ method: x.method, risk: String(x.risk ?? ""), approval: String(x.approval ?? "") }] : []
  })
  const names = (v: unknown) => (v && typeof v === "object" ? Object.keys(v) : [])
  return {
    name: typeof d.name === "string" ? d.name : undefined,
    provider: typeof inf.provider === "string" ? inf.provider : undefined,
    model: typeof inf.model === "string" ? inf.model : undefined,
    capabilities: caps,
    objectives: names(d.objectives),
  }
}

/** ADR/contract ApprovalMode: only `human` waits for the maintainer (`parent` is the supervising agent). */
export const needsApproval = (approval: string) => approval === "human"

type Run = S["runs"][number]
type Held = S["held"][number]

/** A task's text as a chat name: one line, short. */
export const taskTitle = (text: string, max = 60) => {
  const t = text.replace(/\s+/g, " ").trim()
  return t.length > max ? `${t.slice(0, max - 1)}…` : t || "Task"
}

/**
 * The chats the sidebar lists: one per run (a task with a lease, or a run no task record names), then the queued
 * tasks (no run yet). A run's chat is reachable (`url`) only while its server, or its viewer, serves.
 */
export function chatEntries(s: Pick<S, "tasks" | "runs">, project?: string) {
  const runs = new Map(s.runs.map((r) => [r.leaseId, r]))
  const out: { id: string; name: string; kind: "run" | "queued"; key?: string; leaseId?: string; url?: string; password?: string }[] = []
  const seen = new Set<string>()
  const run = (leaseId: string, name: string) => {
    seen.add(leaseId)
    const r = runs.get(leaseId)
    out.push({ id: leaseId, name: taskTitle(name || r?.name || leaseId), kind: "run", leaseId, url: r?.ready ? r.url : undefined, password: r?.password })
  }
  for (const t of s.tasks) if (t.leaseId && !seen.has(t.leaseId)) run(t.leaseId, t.text)
  for (const r of s.runs) if (r.url !== undefined && !seen.has(r.leaseId)) run(r.leaseId, r.name)
  for (const t of s.tasks) if (t.state === "queued") out.push({ id: `queued:${project ? `${project}:` : ""}${t.key}`, name: taskTitle(t.text), kind: "queued", key: t.key })
  return out
}

/** The run a server key (`${plugin}:${leaseId}`) names, when it is a run of this plugin. */
export const leaseOf = (serverId: string, plugin: string) => (serverId.startsWith(`${plugin}:`) && !/^(queued|project):/.test(serverId.slice(plugin.length + 1)) ? serverId.slice(plugin.length + 1) : undefined)

/** A project's own server entry (Settings lists it; it is not a chat), and what a queued task's server key names. */
export const projectEntryId = (project: string) => `project:${project}`
export function serverKeyOf(serverId: string, plugin: string): { kind: "project"; project: string } | { kind: "queued"; project: string; key: string } | { kind: "run"; leaseId: string } | undefined {
  if (!serverId.startsWith(`${plugin}:`)) return undefined
  const id = serverId.slice(plugin.length + 1)
  const project = /^project:(.+)$/.exec(id)
  if (project) return { kind: "project", project: project[1]! }
  const queued = /^queued:([^:]+):(.+)$/.exec(id)
  if (queued) return { kind: "queued", project: queued[1]!, key: queued[2]! }
  return id ? { kind: "run", leaseId: id } : undefined
}

type Project = S
/** The project whose Loom knows the run (its task, or its run record). */
export const projectOfLease = (projects: readonly Project[], leaseId: string) => projects.find((p) => p.runs.some((r) => r.leaseId === leaseId) || p.tasks.some((t) => t.leaseId === leaseId))

/** The sidebar group of a project's chats (the fork's `ServerEntry.group`): the one place that decides how chats nest. */
export const groupOf = (p: Pick<Project, "id" | "name">) => ({ group: { id: p.id, name: p.name } })

type Ledger = typeof LedgerRow.Type
/** One ledger line as the panel shows it: tool, target, verdict, and for a held call who released it and when. */
export function ledgerLine(r: Ledger) {
  const rel = r.release
  const release = rel && { ...rel, tone: rel.status === "approved" ? ("success" as const) : rel.status === "pending" ? ("warning" as const) : ("danger" as const) }
  return { tool: r.tool, target: heldTarget(r.inputJson), verdict: r.verdict, reason: r.reason, agent: r.agent, release, at: formatAt(r.at) }
}
const formatAt = (iso: string) => (iso ? iso.slice(11, 19) : "")

/** Held calls shown on a run's chat: Loom names the lease that parked a call; one parked before it did shows on the live run(s), else on every run. */
export function heldFor(held: readonly Held[], runs: readonly Run[], leaseId: string) {
  const live = runs.filter((r) => r.live)
  const unnamed = live.length === 0 || live.some((r) => r.leaseId === leaseId)
  return held.filter((h) => (h.leaseId ? h.leaseId === leaseId : unnamed))
}

/** The run whose chat shows the held calls: a live run first, else the newest with a session. */
export function runHolding(held: readonly Held[], runs: readonly Run[]) {
  if (held.length === 0) return undefined
  const named = runs.find((r) => r.session && held.some((h) => h.leaseId === r.leaseId))
  if (named) return named
  const live = runs.find((r) => r.live && r.session)
  return live ?? [...runs].reverse().find((r) => r.session)
}

/** The path (or command) a held call's input targets, if it names one. */
export function heldTarget(inputJson: string) {
  try {
    const v = JSON.parse(inputJson) as Record<string, unknown>
    for (const k of ["filePath", "file_path", "path", "filename", "file", "url", "command"]) if (typeof v?.[k] === "string" && v[k]) return v[k] as string
  } catch {}
  return undefined
}

/** A run chat's Loom status: what its task is doing, its tokens and, for a finished run, that the chat is read-only. */
export function runStatus(s: Pick<S, "tasks" | "runs" | "calls">, leaseId: string) {
  const task = s.tasks.find((t) => t.leaseId === leaseId)
  const run = s.runs.find((r) => r.leaseId === leaseId)
  const state = task?.state === "done" ? (task.outcome === "failure" ? "failure" : "success") : task?.state === "running" || run?.live ? "running" : run?.ended ? "ended" : undefined
  if (!state) return undefined
  const calls = task ? summarizeCalls(s.calls, task.text) : undefined
  const tokens = task?.usage?.total_tokens ?? (calls ? calls.input + calls.output : 0)
  return { state, tokens, error: task?.error, readOnly: run?.ended === true || state === "success" || state === "failure", calls }
}

/**
 * The bundle's tool rules that hold or refuse a call (`then: human | parent | deny`), read from its text without a YAML
 * dependency: each `when:` and the `then:`/`reason:` after it, up to the next `when:`. Display only; Loom judges.
 */
export function toolRules(bundleText: string) {
  const unquote = (v: string) => v.trim().replace(/^(["'])(.*)\1$/, "$2")
  return bundleText.split(/\bwhen:\s*/).slice(1).flatMap((chunk) => {
    const when = /^("(?:[^"\\]|\\.)*"|'[^']*'|[^,}\n]+)/.exec(chunk)?.[1]
    const then = /\bthen:\s*(human|parent|deny)\b/.exec(chunk)?.[1]
    if (!when || !then) return []
    const reason = /\breason:\s*("(?:[^"\\]|\\.)*"|'[^']*'|[^,}\n]+)/.exec(chunk)?.[1]
    return [{ when: unquote(when), then, reason: reason ? unquote(reason) : undefined }]
  })
}

/** A project's notice as one short line (the full text stays in the title). */
export const noticeLine = (notice: string, max = 140) => {
  const t = notice.replace(/\s+/g, " ").trim()
  return t.length > max ? `${t.slice(0, max - 1)}…` : t
}

/** The notice of the project that owns the run, shown in that run's chat. */
export const noticeOfLease = (projects: readonly Project[], leaseId: string) => projectOfLease(projects, leaseId)?.notice

/** The notices not toasted yet: one per project whose notice text changed; `known` remembers what was shown (a cleared notice forgets it). */
export function freshNotices(known: Map<string, string>, projects: readonly Pick<Project, "id" | "notice">[]) {
  const out: string[] = []
  for (const p of projects) {
    if (!p.notice) known.delete(p.id)
    else if (known.get(p.id) !== p.notice) (known.set(p.id, p.notice), out.push(p.notice))
  }
  return out
}
