// The decision on one tool call: lease and epoch, then the verdict, then (for parent|human) Loom's
// release door. It never runs a tool and never prompts anyone: it answers run or refuse.
// Every failure to know (lease unreadable, escalation unreachable, timeout) refuses (fail closed).
import type { IR } from "./ir"
import type { LoomClient } from "./loom-client"
import { verdict, type Call, type Verdict } from "./verdict"


export interface Decision {
  run: boolean
  verdict: Verdict
  /** How a parent|human verdict was released. */
  released?: "approved" | "rejected" | "timeout" | "unreachable"
}

export interface GovernorOptions {
  workspace: string
  escalationTimeoutMs?: number
  /** How long a decision waits for a downed stream to come back before it denies. */
  streamWaitMs?: number
  /** Stream reconnect backoff: doubles from backoffMs to maxBackoffMs. */
  backoffMs?: number
  maxBackoffMs?: number
  now?: () => Date
}

type Release = "approved" | "rejected" | "revoked" | "expired"

// The run's view of its lease and its parked escalations, kept current by Loom's one event stream
// (`WS /stream`): one lease GET at the start, one status GET per escalation, then events only. After a
// reconnect it re-reads both once (catch-up), because events sent while down are not replayed.
export class Governor {
  private lease: { epoch: number; expiresAt: string; revoked: boolean } | null = null
  private tokenGone = false
  private readonly pending = new Map<string, (r: Release) => void>()
  private stream: ReturnType<LoomClient["stream"]> | null = null
  private started: Promise<void> | null = null
  private holding = 0
  private readonly o: Required<GovernorOptions>

  constructor(
    readonly ir: IR,
    private readonly loom: Pick<LoomClient, "lease" | "escalate" | "escalationStatus" | "stream">,
    options: GovernorOptions,
  ) {
    this.o = { escalationTimeoutMs: 600_000, streamWaitMs: 10_000, backoffMs: 500, maxBackoffMs: 5000, now: () => new Date(), ...options }
  }

  /** Opens the run's stream and reads the lease once. Idempotent; a failure leaves the run fail-closed, never throws. */
  start(): Promise<void> {
    this.started ??= (async () => {
      this.stream = this.loom.stream({
        onEvent: (e) => this.onEvent(e),
        onReconnect: () => void this.catchUp(),
        onUnauthorized: () => {
          this.tokenGone = true
          for (const settle of [...this.pending.values()]) settle("revoked")
        },
        backoffMs: this.o.backoffMs,
        maxBackoffMs: this.o.maxBackoffMs,
      })
      this.stream.start()
      await this.stream.waitConnected(this.o.streamWaitMs)
      await this.readLease()
    })()
    return this.started
  }

  /** Calls parked in Loom's release door (posting, or waiting): while any is, the run is not finished, whoever asked. */
  held(): number {
    return this.holding
  }

  close(): void {
    this.stream?.close()
    for (const settle of [...this.pending.values()]) settle("revoked")
  }

  private async readLease(): Promise<string | null> {
    try {
      const l = await this.loom.lease(this.ir.lease.id)
      this.lease = { epoch: l.epoch, expiresAt: l.expires_at, revoked: l.revoked }
      return null
    } catch (error) {
      this.lease = null
      return `lease unreadable: ${error instanceof Error ? error.message : String(error)}`
    }
  }

  private onEvent(e: { kind: string; data: Record<string, unknown> }): void {
    if (e.kind === "lease" && e.data.lease_id === this.ir.lease.id) {
      const { epoch, expires_at, revoked } = e.data
      if (Number.isInteger(epoch) && typeof expires_at === "string" && typeof revoked === "boolean") {
        this.lease = { epoch: epoch as number, expiresAt: expires_at, revoked }
        if (revoked) for (const settle of [...this.pending.values()]) settle("revoked")
      }
    } else if (e.kind === "gate" && typeof e.data.proposal_id === "string") {
      const settle = this.pending.get(e.data.proposal_id)
      if (e.data.checkpoint_stage === "approved") settle?.("approved")
      else if (e.data.checkpoint_stage === "failed" && e.data.outcome === "rejected") settle?.("rejected")
    }
  }

  private async catchUp(): Promise<void> {
    await this.readLease()
    if (this.lease?.revoked) for (const settle of [...this.pending.values()]) settle("revoked")
    await Promise.all([...this.pending].map(([id, settle]) => this.reading(id, settle)))
  }

  private async reading(id: string, settle: (r: Release) => void, wait = this.o.backoffMs): Promise<void> {
    try {
      const r = await this.loom.escalationStatus(id)
      if (r.status !== "pending") settle(r.status)
      else if (r.lease === "revoked" || r.lease === "expired") settle(r.lease)
    } catch {
      // Loom may be mid-restart: read again with backoff while the call still waits; the deadline settles it otherwise.
      if (this.pending.get(id) === settle) setTimeout(() => void this.reading(id, settle, Math.min(wait * 2, this.o.maxBackoffMs)), wait)
    }
  }

  /** A deny reason when the lease cannot be relied on, from the state the stream keeps. */
  async leaseDenial(): Promise<string | null> {
    await this.start()
    if (this.tokenGone) return "lease revoked"
    if (!this.stream!.connected && !(await this.stream!.waitConnected(this.o.streamWaitMs))) return this.tokenGone ? "lease revoked" : "Loom stream unavailable"
    if (!this.lease) {
      const failed = await this.readLease()
      if (failed) return failed
    }
    const lease = this.lease!
    if (lease.revoked) return "lease revoked"
    const expiry = Date.parse(lease.expiresAt)
    if (Number.isNaN(expiry) || this.o.now().getTime() >= expiry) return "lease expired"
    return null
  }

  async decide(tool: string, input: Record<string, unknown>, agent: { name: string; depth: number }, key: string): Promise<Decision> {
    const denial = await this.leaseDenial()
    if (denial) return { run: false, verdict: { verdict: "deny", reason: denial } }
    const call: Call = { tool, input, agent, workspace: this.o.workspace }
    // verdict() re-checks expiry against the IR's own lease and the epoch against Loom's current one.
    let v: Verdict
    try {
      v = this.judge(call)
    } catch (error) {
      // A verdict that cannot be computed is a deny the caller records, never a throw past the audit.
      return { run: false, verdict: { verdict: "deny", reason: `verdict failed: ${error instanceof Error ? error.message : String(error)}` } }
    }
    if (v.verdict === "auto") return { run: true, verdict: v }
    if (v.verdict === "deny") return { run: false, verdict: v }
    return this.escalate(v, tool, input, agent, key)
  }

  private judge(call: Call): Verdict {
    return verdict(this.ir, call, this.o.now(), this.lease!.epoch)
  }

  private async escalate(v: Verdict, tool: string, input: Record<string, unknown>, agent: { name: string; depth: number }, key: string): Promise<Decision> {
    // Loom may be down (restarting) when the call needs release: retry the POST with backoff within the budget instead of denying
    // at once (ADR 0016). The key makes a repeated POST idempotent.
    this.holding++
    try {
      return await this.escalating(v, tool, input, agent, key)
    } finally {
      this.holding--
    }
  }

  private async escalating(v: Verdict, tool: string, input: Record<string, unknown>, agent: { name: string; depth: number }, key: string): Promise<Decision> {
    const started = this.o.now().getTime()
    const lease0 = Date.parse(this.lease?.expiresAt ?? "")
    const deadline = started + Math.min(this.o.escalationTimeoutMs, Number.isNaN(lease0) ? Infinity : Math.max(0, lease0 - started))
    const body = { lease_id: this.ir.lease.id, tool, input, agent, verdict: v.verdict as "parent" | "human", reason: v.reason, key }
    let id: string | undefined
    let waited = 0 // counted, not clocked: an injected clock cannot make this loop spin
    for (let wait = this.o.backoffMs; id === undefined; wait = Math.min(wait * 2, this.o.maxBackoffMs)) {
      try {
        id = await this.loom.escalate(body)
      } catch (error) {
        // A refusal (HTTP 4xx) will not change by waiting.
        if (/HTTP 4\d\d/.test(error instanceof Error ? error.message : "") || waited + wait >= deadline - started) return { run: false, verdict: v, released: "unreachable" }
        await new Promise((r) => setTimeout(r, wait))
        waited += wait
      }
    }
    // Registered before the one status read, so a release landing between the two is not lost.
    let settle!: (r: Release) => void
    const released = new Promise<Release>((resolve) => (settle = resolve))
    this.pending.set(id, settle)
    let timer: ReturnType<typeof setTimeout> | undefined
    try {
      const expiry = Date.parse(this.lease?.expiresAt ?? "")
      const budget = Math.max(0, deadline - started - waited)
      const timedOut = new Promise<"timeout">((resolve) => (timer = setTimeout(() => resolve("timeout"), budget)))
      void this.reading(id, settle)
      const r = await Promise.race([released, timedOut])
      if (r === "approved") return { run: true, verdict: v, released: "approved" }
      if (r === "rejected") return { run: false, verdict: v, released: "rejected" }
      if (r === "revoked") return { run: false, verdict: { verdict: "deny", reason: "lease revoked" } }
      if (r === "expired" || (!Number.isNaN(expiry) && this.o.now().getTime() >= expiry)) return { run: false, verdict: { verdict: "deny", reason: "lease expired" } }
      return { run: false, verdict: v, released: "timeout" }
    } finally {
      clearTimeout(timer)
      this.pending.delete(id)
    }
  }
}
