// The Loom Code app's main-process core: Loom in the background, its state as the window sees it, and the actions the
// window may take. Everything shown is read from Loom (tasks, held calls, model calls, runs): nothing is kept twice.
// No polling: a list is read again when a stream event says it changed.
import { existsSync, readdirSync, readFileSync, unlinkSync, writeFileSync } from "node:fs"
import { join, resolve } from "node:path"
import { bundleFacts, issueToken, loomEnv, LoomApi, openStream, startLoom, validateBundle, type BundleFacts, type LoomOptions, type LoomProcess, type StreamEvent } from "./loom"
import { createViewers } from "./viewers"
import { ledgerRows, releaseOf, proposalIdFor, type CallRecord, type LedgerRow, type Release } from "./ledger"
import { missingSecret } from "./projects"
import { deriveTasks, dropRecord, droppedIds, type ActionRecord, type RunInfo, type TaskRecord, type TaskView } from "./tasks"
import { awaitFile, parseWatch, runIsLive } from "./watchfile"

export interface HeldCall { parkedAt?: string; leaseId?: string; id: string; method: string; tool: string; inputJson: string; agent: string; reason: string }
export interface RunView { leaseId: string; name: string; live: boolean; ready: boolean; url?: string; password?: string; session?: string; ended?: boolean }
export interface ModelCallView { task: string; cycle: string; model: string; inputTokens: number; outputTokens: number }
export interface AppState {
  /** Bumped when the ledger may have changed: the window reads a run's ledger again. */
  ledgerRev: number
  /** The bundle's model secret, when the project's own `.loom/secrets` lacks it: the exact one-time command that stores it. */
  secret?: { ref: string; command: string }
  status: "starting" | "ready" | "failed"
  reason?: string
  logPath: string
  bundle: string
  busy: boolean
  notice?: string
  tasks: TaskView[]
  held: HeldCall[]
  runs: RunView[]
  calls: ModelCallView[]
}

export interface TokenStore { get(): string; set(token: string): void }
export interface AppOptions extends LoomOptions {
  token: TokenStore
  onChange(): void
  /** Called when a run's session is known and its server reachable: the window opens its session. */
  onRun?(run: RunView): void
}

interface Row { id?: string; type?: string; timestamp?: string; fields?: any }

export function createApp(o: AppOptions) {
  const ctl = new AbortController()
  let loom: LoomProcess | null = null
  let api: LoomApi | null = null
  let facts: BundleFacts | null = null
  let stopped = false
  const state: AppState = { ledgerRev: 0, status: "starting", logPath: o.logPath, bundle: o.bundle, busy: false, tasks: [], held: [], runs: [], calls: [] }
  const runs = new Map<string, RunView & { task: string | null; abort: AbortController; runDir?: string }>()
  // Read-only viewers of ended runs (src/view.ts): the run's own server dies with it, its transcript does not.
  const viewers = createViewers({ command: o.binDir ? join(o.binDir, "loom-code") : "loom-code", env: loomEnv(o) })
  let taskRecords: TaskRecord[] = []
  let actions: ActionRecord[] = []
  const change = () => {
    if (!stopped) o.onChange()
  }
  // Releases (proposal id -> who released it): off Loom's stream live, else its escalation read.
  const releases = new Map<string, Release>()
  let callRecords: CallRecord[] | null = null
  let ledgerTimer: ReturnType<typeof setTimeout> | undefined
  /** The ledger of every run may have changed: read it again on demand, and tell the window, at most every 400 ms. */
  const ledgerChanged = () => {
    callRecords = null
    ledgerTimer ??= setTimeout(() => {
      ledgerTimer = undefined
      state.ledgerRev++
      change()
    }, 400)
  }
  let dropped = new Set<string>()
  let secretRef: string | null = null
  const fail = (e: unknown) => {
    state.status = "failed"
    state.reason = e instanceof Error ? e.message : String(e)
    change()
  }

  const renew = async () => {
    o.token.set(await issueToken(o))
  }
  const call = <T,>(method: string, path: string, body?: unknown) => {
    if (!api) throw new Error("Loom is not running")
    return api.call<T>(method, path, body)
  }

  const publishTasks = () => {
    const infos: RunInfo[] = [...runs.values()].map((r) => ({ leaseId: r.leaseId, task: r.task, session: r.session ?? null, live: r.live }))
    state.tasks = deriveTasks(taskRecords, actions, infos, dropped)
    state.runs = [...runs.values()].map(({ abort: _a, task: _t, runDir: _d, ...v }) => v)
  }

  async function refreshTasks() {
    const rows: Row[] = []
    let cursor: string | null = null
    for (let page = 0; page < 10; page++) {
      const q = new URLSearchParams()
      for (const s of ["id", "type", "timestamp", "fields"]) q.append("select", s)
      q.set("filter", "type == 'task' || type == 'action' || type == 'task_dropped'")
      q.set("limit", "1000")
      if (cursor) q.set("cursor", cursor)
      const r: { rows: Row[]; next_cursor: string | null } = await call("GET", `/observations?${q}`)
      rows.push(...r.rows)
      cursor = r.next_cursor
      if (!cursor) break
    }
    const fieldsOf = (r: Row) => (typeof r.fields === "string" ? JSON.parse(r.fields) : r.fields ?? {})
    dropped = droppedIds(rows.filter((r) => r.type === "task_dropped").map((r) => String(fieldsOf(r).key ?? "")))
    taskRecords = rows.filter((r) => r.type === "task").map((r) => ({ id: String(r.id), task: String(fieldsOf(r).task ?? ""), at: String(r.timestamp) }))
    actions = rows
      .filter((r) => r.type === "action" && fieldsOf(r).method !== undefined)
      .map((r) => {
        const f = fieldsOf(r)
        return { task: String(f.task ?? ""), outcome: f.outcome === "success" ? "success" : "failure", session: f.session ?? null, leaseId: String(f.lease_id ?? ""), usage: f.usage ?? null, error: f.error } as ActionRecord
      })
    publishTasks()
    change()
  }

  async function refreshHeld() {
    const list: { proposal_id: string; method: string; params: Record<string, any>; rationale: string; reason?: string | null; lease_id?: string | null; parked_at?: string }[] = await call("GET", "/proposals")
    state.held = list.map((p) => ({
      id: p.proposal_id,
      method: p.method,
      tool: String(p.params?.tool ?? p.method),
      inputJson: JSON.stringify(p.params?.input ?? p.params ?? {}),
      agent: p.params?.agent?.name ? String(p.params.agent.name) : "",
      reason: String(p.params?.reason ?? p.reason ?? p.rationale ?? ""),
      leaseId: p.lease_id ?? undefined,
      parkedAt: p.parked_at,
    }))
    change()
  }

  // Model calls per task: the cycles that proposed a `code` call, read from Loom's cycle history.
  async function refreshCalls() {
    const list: { cycles: { cycle_id: string; proposals: { method: string | null }[] }[] } = await call("GET", "/cycles?limit=20")
    const out: ModelCallView[] = []
    for (const c of list.cycles) {
      if (!c.proposals.some((p) => p.method !== null)) continue
      const d: { stages: { kind: string; data: Record<string, any> }[] } = await call("GET", `/cycles/${encodeURIComponent(c.cycle_id)}`)
      const task = d.stages.find((s) => s.kind === "proposal" && s.data.params && typeof s.data.params.task === "string")?.data.params.task
      if (typeof task !== "string") continue
      for (const s of d.stages.filter((x) => x.kind === "model_call"))
        out.push({ task, cycle: c.cycle_id, model: String(s.data["gen_ai.response.model"] ?? s.data["gen_ai.request.model"] ?? ""), inputTokens: Number(s.data["gen_ai.usage.input_tokens"] ?? 0), outputTokens: Number(s.data["gen_ai.usage.output_tokens"] ?? 0) })
    }
    state.calls = out
    change()
  }

  const safe = (f: () => Promise<unknown>) => void f().catch((e) => { state.notice = e instanceof Error ? e.message : String(e); change() })

  async function onLease(data: Record<string, any>) {
    const id = String(data.lease_id)
    let run = runs.get(id)
    if (data.revoked) {
      if (run) {
        run.live = false
        run.ready = false
        run.abort.abort()
        publishTasks()
        change()
        // A tab open on the run's session recovers by itself: its server entry now points at the viewer.
        if (run.url) safe(() => view(id))
      }
      return
    }
    if (run) return
    run = { leaseId: id, name: "", live: true, ready: false, task: null, abort: new AbortController() }
    runs.set(id, run)
    publishTasks()
    change()
    const lease: { run_dir: string | null } = await call("GET", `/delegated/leases/${encodeURIComponent(id)}`)
    if (!lease.run_dir) return
    // Loom's store path is relative to its working directory, so is the run dir it names.
    const runDir = resolve(o.cwd ?? o.loomRepo, lease.run_dir)
    run.runDir = runDir
    const text = await awaitFile(join(runDir, "watch.txt"), run.abort.signal)
    if (text === null) return
    const info = parseWatch(text)
    if (!info) return
    try {
      run.task = readFileSync(join(runDir, "task.txt"), "utf8")
    } catch {}
    if (run.ended) return // a viewer already took the run over
    run.name = (run.task ?? id).replace(/\s+/g, " ").slice(0, 60)
    run.url = info.url
    run.password = info.password
    run.session = info.session
    run.ready = run.live
    publishTasks()
    change()
    o.onRun?.(run)
  }

  const runDirOf = async (id: string): Promise<string> => {
    const known = runs.get(id)?.runDir
    if (known) return known
    const lease: { run_dir: string | null } = await call("GET", `/delegated/leases/${encodeURIComponent(id)}`)
    if (!lease.run_dir) throw new Error("this run has no run directory")
    return resolve(o.cwd ?? o.loomRepo, lease.run_dir)
  }
  /** Whether the run's own server still answers (any HTTP answer, even 401, means it lives). */
  const answers = (url: string) => fetch(url, { signal: AbortSignal.timeout(1500) }).then(() => true, () => false)

  /**
   * The run's session, reachable. A live run whose server answers is left as it is; otherwise a read-only viewer of its
   * run dir (at most one per run) is started and the run's server entry (same id) points at it, flagged `ended`.
   */
  async function view(id: string): Promise<{ session: string; ended: boolean }> {
    const live = runs.get(id)
    if (live?.live && live.ready && live.url && live.session && (await answers(live.url))) return { session: live.session, ended: false }
    const runDir = await runDirOf(id)
    // A run still going keeps its own server (a viewer would resume its turns): the app may only have lost track of it.
    if (await runIsLive(runDir)) {
      const info = parseWatch(readFileSync(join(runDir, "watch.txt"), "utf8"))
      if (info) {
        let run = runs.get(id)
        if (!run) {
          run = { leaseId: id, name: "", live: true, ready: true, task: null, abort: new AbortController() }
          runs.set(id, run)
          try { run.task = readFileSync(join(runDir, "task.txt"), "utf8") } catch {}
          run.name = (run.task ?? id).replace(/\s+/g, " ").slice(0, 60)
        }
        Object.assign(run, { runDir, live: true, ready: true, url: info.url, password: info.password, session: info.session })
        publishTasks()
        change()
        return { session: info.session, ended: false }
      }
    }
    const info = await viewers.open(id, runDir)
    if (stopped) throw new Error("the app is stopping")
    let run = runs.get(id)
    if (!run) {
      run = { leaseId: id, name: "", live: false, ready: false, task: null, abort: new AbortController() }
      runs.set(id, run)
      try {
        run.task = readFileSync(join(runDir, "task.txt"), "utf8")
      } catch {}
      run.name = (run.task ?? id).replace(/\s+/g, " ").slice(0, 60)
    }
    run.runDir = runDir
    run.live = false
    run.ready = true
    run.ended = true
    run.url = info.url
    run.password = info.password
    run.session = info.session
    publishTasks()
    change()
    return { session: info.session, ended: true }
  }

  function onEvent(e: StreamEvent) {
    if (e.kind === "lease") safe(() => onLease(e.data))
    else if (e.kind === "observation") {
      safe(refreshTasks)
      ledgerChanged()
    } else if (e.kind === "proposal" || e.kind === "gate") {
      const r = e.kind === "gate" ? releaseOf(e.data) : undefined
      if (r) releases.set(r.proposalId, r.release)
      ledgerChanged()
      safe(() => Promise.all([refreshHeld(), refreshCalls()]))
    }
    else if (e.kind === "model_call") safe(refreshCalls)
  }

  // The stream starts at the watermark, so a run live before this boot is found by its dir (ADR 0016: runs/<bundle>, one dir per lease id).
  async function recoverRuns() {
    const root = resolve(o.cwd ?? o.loomRepo, facts!.run_root)
    if (!existsSync(root)) return
    const ids = readdirSync(root, { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => d.name)
    await Promise.all(ids.map((id) => {
      safe(async () => {
        const lease: { revoked: boolean; expires_at: string } = await call("GET", `/delegated/leases/${encodeURIComponent(id)}`)
        // An expired lease's run is over even when nothing revoked it.
        if (lease.revoked || Date.parse(lease.expires_at) <= Date.now()) return
        await onLease({ lease_id: id })
        // A run that died with its Loom (an app quit) keeps its lease: if its server is gone, its chat is the read-only viewer.
        const r = runs.get(id)
        if (r?.ready && r.url && !(await answers(r.url))) await view(id)
      })
    }))
  }

  async function boot() {
    try {
      facts = await bundleFacts(o)
      secretRef = facts.secret_ref
      loom = await startLoom(o, ctl.signal)
      void loom.exited.then((code) => !stopped && fail(`Loom exited (${code}); see ${o.logPath}`))
      if (!o.token.get() || !(await fetch(`${loom.url}/status`, { headers: { authorization: `Bearer ${o.token.get()}` } })).ok) await renew()
      api = new LoomApi(loom.url, o.token.get, renew)
      attach()
      await Promise.all([refreshTasks(), refreshHeld(), refreshCalls(), recoverRuns()])
      state.status = "ready"
      change()
    } catch (e) {
      fail(e)
    }
  }
  let streamCtl = new AbortController()
  // One stream per Loom process; a restart ends the old one so it does not reconnect to a dead port.
  function attach() {
    streamCtl.abort()
    streamCtl = new AbortController()
    ctl.signal.addEventListener("abort", () => streamCtl.abort(), { once: true })
    openStream(loom!.url, o.token.get, { event: onEvent, open: () => safe(() => Promise.all([refreshTasks(), refreshHeld(), refreshCalls()])), closed: (code) => code === 1008 && safe(renew) }, streamCtl.signal)
  }
  const booted = boot()

  /** The run's tool calls in order (Loom's observations of type `tool_call`), with each held call's release. */
  async function ledger(leaseId: string): Promise<LedgerRow[]> {
    if (!callRecords) {
      const rows: CallRecord[] = []
      let cursor: string | null = null
      for (let page = 0; page < 20; page++) {
        const q = new URLSearchParams()
        q.append("select", "fields")
        q.set("filter", "type == 'tool_call'")
        q.set("limit", "1000")
        if (cursor) q.set("cursor", cursor)
        const r: { rows: { fields: string | CallRecord }[]; next_cursor: string | null } = await call("GET", `/observations?${q}`)
        rows.push(...r.rows.map((x) => (typeof x.fields === "string" ? JSON.parse(x.fields) : x.fields)))
        cursor = r.next_cursor
        if (!cursor) break
      }
      callRecords = rows
    }
    const session = runs.get(leaseId)?.session
    // A release made before the app connected: Loom's escalation read names who released it and when.
    for (const row of ledgerRows(callRecords, leaseId, session, releases)) {
      const id = proposalIdFor(leaseId, row.key)
      if (row.verdict !== "held" || releases.has(id)) continue
      const v = (await call("GET", `/delegated/escalations/${encodeURIComponent(id)}`).catch(() => ({}))) as { status?: string; released_by?: { id?: string }; released_at?: string }
      if (v.released_by) releases.set(id, { action: v.status === "approved" ? "approve" : "reject", actor: String(v.released_by.id ?? ""), at: v.released_at ?? "" })
    }
    const out = ledgerRows(callRecords, leaseId, session, releases)
    // A call still waiting for its release has no record yet (the run writes it once the call is decided): Loom's pending list has it.
    const known = new Set(out.flatMap((r) => (r.verdict === "held" ? [proposalIdFor(leaseId, r.key)] : [])))
    for (const h of state.held)
      if (h.leaseId === leaseId && !known.has(h.id)) out.push({ key: h.id, at: h.parkedAt ?? "", tool: h.tool, agent: h.agent, inputJson: h.inputJson, verdict: "held", reason: h.reason, release: { status: "pending" } })
    return out
  }

  return {
    state: () => {
      state.secret = missingSecret(o.cwd ?? o.loomRepo, o.loomRepo, secretRef)
      return state
    },
    ledger,
    /** Drops a queued task: one record through the bundle's run-record adapter, which the bundle's measures must count as closed. */
    async drop(key: string): Promise<void> {
      if (!facts?.outbox) throw new Error("the bundle has no run-record adapter to drop a task with")
      const task = taskRecords.find((t) => t.id === key)
      if (!task) throw new Error("no such task")
      await call("POST", "/observations", { adapter: facts.outbox, records: [dropRecord(task)] })
      await refreshTasks()
    },
    booted,
    url: () => loom?.url ?? null,
    async definition(): Promise<unknown> {
      return call("GET", "/definition")
    },
    /** Adds the text as a task: a record Loom stores; no cycle turns. */
    async add(text: string): Promise<void> {
      if (!facts) throw new Error("Loom is not ready")
      const intake = facts.push.find((a) => a !== facts!.outbox)
      if (!intake) throw new Error("the bundle has no intake (push) adapter for tasks")
      if (!text.trim()) return
      await call("POST", "/observations", { adapter: intake, records: [{ kind: "task", task: text }] })
      await refreshTasks()
    },
    /** Adds the text as a task (when given) and turns a cycle; the cycle runs in the background (it ends with the run). */
    async run(text?: string): Promise<void> {
      if (text !== undefined && text.trim()) await this.add(text)
      else if (!facts) throw new Error("Loom is not ready")
      state.busy = true
      state.notice = undefined
      change()
      const key = `app-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`
      void call<{ error?: string | null }>("POST", "/cycles", { key })
        .then((r) => {
          if (r.error) state.notice = r.error
        })
        .catch((e) => (state.notice = e instanceof Error ? e.message : String(e)))
        .finally(() => {
          state.busy = false
          change()
          safe(() => Promise.all([refreshTasks(), refreshHeld(), refreshCalls()]))
        })
    },
    async release(id: string, verb: "approve" | "reject"): Promise<void> {
      await call("POST", `/proposals/${encodeURIComponent(id)}/${verb}`, {})
      await refreshHeld()
    },
    /** Makes the run's session reachable (a viewer when its own server is gone) and returns it. */
    view,
    readBundle: () => readFileSync(o.bundle, "utf8"),
    /** Validates with Loom's loader first and refuses with its message; else saves and restarts Loom. */
    async writeBundle(text: string): Promise<{ ok: boolean; message: string }> {
      const tmp = o.bundle.replace(/(\.[^./]+)?$/, (m) => `.loom-code-check${m}`)
      writeFileSync(tmp, text)
      const v = await validateBundle(o, tmp).finally(() => {
        try {
          unlinkSync(tmp)
        } catch {}
      })
      if (!v.ok) return v
      writeFileSync(o.bundle, text)
      void restart()
      return { ok: true, message: "saved; Loom is restarting" }
    },
    restart: () => restart(),
    async stop() {
      stopped = true
      clearTimeout(ledgerTimer)
      ctl.abort()
      for (const r of runs.values()) r.abort.abort()
      await viewers.stopAll()
      await booted.catch(() => {})
      await loom?.stop()
    },
  }

  async function restart() {
    state.status = "starting"
    change()
    stopped = false
    streamCtl.abort()
    const old = loom
    loom = null
    api = null
    await old?.stop()
    try {
      loom = await startLoom(o, ctl.signal)
      void loom.exited.then((code) => !stopped && fail(`Loom exited (${code}); see ${o.logPath}`))
      await renew()
      api = new LoomApi(loom.url, o.token.get, renew)
      attach()
      state.status = "ready"
      change()
    } catch (e) {
      fail(e)
    }
  }
}

export type App = ReturnType<typeof createApp>
