// Loom children as OpenCode's own background subagents (ADR 0016 rule 7; Loom's table is
// src/loom/delegated/children.py). Seams, each read in the fork:
//  - ctx.agent.transform: each IR alias becomes an agent with mode "subagent". `instructions` is the
//    agent field the fork appends to the default prompt (it is not in the config schema, so config
//    cannot carry it). The fork's `subagent` tool lists such agents and starts them as child sessions
//    that run in the background and wake the parent when idle.
//  - experimental.subagent_depth (config, set in run.ts) caps nesting as children.max_depth does.
//  - ctx.session.synthetic: a message into a session's inbox (steer: before its next model call).
//  - ctx.session.interrupt: stops a session's run. The fork has no plugin-side job cancel; the
//    child's job ends when its run is interrupted and the parent is told as for any finished child.
import { IRError, type IR } from "./ir"

export const REPORT_TOOL = "report_to_parent"
export const SPAWN_TOOL = "subagent"

/** Child fields the runtime cannot honor refuse the IR at load, naming the alias and field. */
export function assertChildrenSupported(ir: IR): void {
  for (const [alias, child] of Object.entries(ir.children.agents)) {
    // The fork's subagents always run in the background; there is no blocking spawn.
    if (!child.background) throw new IRError(`child ${JSON.stringify(alias)}: background=false is not supported by loom-code (the fork's subagents always run in the background)`)
  }
}

export interface SessionLike {
  parentID?: string
  time?: { busy?: unknown; idle?: unknown }
}

const ms = (v: unknown): number | undefined => {
  if (typeof v === "number") return v
  if (typeof v === "string") {
    const t = Date.parse(v)
    return Number.isNaN(t) ? undefined : t
  }
  return undefined
}

/** Idle once an execution has ended after the last one began. A just-created child has neither time and is live. */
export function isLive(info: SessionLike): boolean {
  const idle = ms(info.time?.idle)
  const busy = ms(info.time?.busy)
  if (idle === undefined) return true
  return busy !== undefined && busy > idle
}

export interface TrackerDeps {
  get(sessionID: string): Promise<SessionLike>
  interrupt(sessionID: string): Promise<unknown>
  /** Milliseconds per ttl second (tests shrink it). */
  ttlUnitMs?: number
  onTtl?(childID: string, alias: string, ttlSeconds: number): void
  setTimeout?: typeof setTimeout
  /** Test seam. */
  now?: () => number
  /** Says why a child was dropped from the live set (the event log, so a run that ended early can be explained). */
  onDrop?(childID: string, why: string): void
}

/** How long a child that cannot be read counts as still running before it counts as gone. */
export const UNREADABLE_MS = 30_000

/** Live spawns per parent session (max_children) and per-child ttl timers. */
export class ChildTracker {
  private live = new Map<string, Set<string>>() // parent -> child session ids and in-flight spawn tokens
  private timers = new Set<ReturnType<typeof setTimeout>>()
  private unreadable = new Map<string, number>() // child id -> when reads began failing

  constructor(private readonly ir: IR, private readonly deps: TrackerDeps) {}

  /** Reserve a slot for a spawn under `parent` before the spawn is decided; null when max_children are live. */
  async reserve(parent: string, token: string): Promise<boolean> {
    const set = this.live.get(parent) ?? new Set<string>()
    this.live.set(parent, set)
    for (const id of [...set]) {
      if (id.startsWith("call:")) continue
      if (!(await this.running(id))) set.delete(id)
    }
    if (set.size >= this.ir.children.max_children) return false
    set.add(`call:${token}`)
    return true
  }

  /**
   * Whether a child is running. A failed read is not "gone": a read that fails for a moment (the database busy, the
   * host mid-swap) once ended a run under a working child. Only reads that keep failing past UNREADABLE_MS drop it.
   */
  private async running(id: string): Promise<boolean> {
    try {
      const alive = isLive(await this.deps.get(id))
      this.unreadable.delete(id)
      if (!alive) this.deps.onDrop?.(id, "idle")
      return alive
    } catch (error) {
      const now = (this.deps.now ?? Date.now)()
      const since = this.unreadable.get(id) ?? now
      this.unreadable.set(id, since)
      if (now - since < UNREADABLE_MS) return true
      this.unreadable.delete(id)
      this.deps.onDrop?.(id, `unreadable: ${error instanceof Error ? error.message : String(error)}`)
      return false
    }
  }

  release(parent: string, token: string): void {
    this.live.get(parent)?.delete(`call:${token}`)
  }

  /** The spawn call finished: its token becomes the child session, and the child's ttl starts. */
  started(parent: string, token: string, childID: string, alias: string): void {
    const set = this.live.get(parent)
    set?.delete(`call:${token}`)
    const known = set?.has(childID) ?? false // a follow-up to a known child does not restart its ttl
    set?.add(childID)
    if (known) return
    const ttl = this.ir.children.agents[alias]?.ttl_seconds
    if (ttl === null || ttl === undefined) return
    const timer = (this.deps.setTimeout ?? setTimeout)(() => {
      this.timers.delete(timer)
      this.deps.onTtl?.(childID, alias, ttl)
      void this.stop(childID)
    }, ttl * (this.deps.ttlUnitMs ?? 1000))
    this.timers.add(timer)
  }

  /** Whether a child of `parent` is still running (the parent must not go idle while one is: the run would end under it). */
  async anyLive(parent: string): Promise<boolean> {
    const set = this.live.get(parent)
    if (!set) return false
    for (const id of [...set]) {
      if (id.startsWith("call:")) return true // a spawn in flight
      if (await this.anyLive(id)) return true // a grandchild runs even when its parent child is between turns
      if (await this.running(id)) return true
      set.delete(id)
    }
    return false
  }

  /** Interrupt a child and, first, the live children it spawned. */
  async stop(sessionID: string): Promise<void> {
    for (const grandchild of [...(this.live.get(sessionID) ?? [])]) if (!grandchild.startsWith("call:")) await this.stop(grandchild)
    await this.deps.interrupt(sessionID).catch(() => {})
  }

  close(): void {
    for (const t of this.timers) clearTimeout(t)
    this.timers.clear()
  }
}
