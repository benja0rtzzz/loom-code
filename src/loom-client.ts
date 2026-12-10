// The Loom wire a delegated run uses (Loom: src/loom/api/delegated.py, api/observations.py).
import type { IR } from "./ir"
import { LoomStream, type StreamOptions } from "./loom-stream"
import type { OutboxRecord } from "./outbox"

export interface LeaseState {
  epoch: number
  expires_at: string
  revoked: boolean
}
export type EscalationStatus = "pending" | "approved" | "rejected"
export type EscalationLease = "live" | "revoked" | "expired" | "unknown"
export interface EscalationReading {
  status: EscalationStatus
  lease: EscalationLease
}
export interface EscalationBody {
  lease_id: string
  tool: string
  input: Record<string, unknown>
  agent: { name: string; depth: number }
  verdict: "parent" | "human"
  reason: string
  key: string
}

export class LoomClient {
  private readonly base: string
  constructor(
    loom: IR["loom"],
    private readonly fetcher: typeof fetch = fetch,
    env: Record<string, string | undefined> = process.env,
    private readonly socket: typeof WebSocket = WebSocket,
  ) {
    this.base = loom.url.replace(/\/+$/, "")
    const token = loom.token_env ? env[loom.token_env] : undefined
    this.token = token
    this.headers = token ? { authorization: `Bearer ${token}` } : {}
  }
  private readonly headers: Record<string, string>
  private readonly token: string | undefined

  private async call(method: string, path: string, body?: unknown): Promise<unknown> {
    const res = await this.fetcher(this.base + path, {
      method,
      headers: { ...this.headers, ...(body === undefined ? {} : { "content-type": "application/json" }) },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    })
    if (!res.ok) throw new Error(`${method} ${path}: HTTP ${res.status}`)
    return res.status === 204 ? null : await res.json()
  }

  async lease(id: string): Promise<LeaseState> {
    const v = (await this.call("GET", `/delegated/leases/${encodeURIComponent(id)}`)) as Partial<LeaseState>
    if (!Number.isInteger(v.epoch) || typeof v.expires_at !== "string" || typeof v.revoked !== "boolean") throw new Error("lease response is not {epoch, expires_at, revoked}")
    return v as LeaseState
  }
  async escalate(body: EscalationBody): Promise<string> {
    const v = (await this.call("POST", "/delegated/escalations", body)) as { proposal_id?: unknown }
    if (typeof v.proposal_id !== "string") throw new Error("escalation response has no proposal_id")
    return v.proposal_id
  }
  /** One reading of an escalation, answered at once: its status and the lease's state. */
  async escalationStatus(id: string): Promise<EscalationReading> {
    const v = (await this.call("GET", `/delegated/escalations/${encodeURIComponent(id)}`)) as { status?: unknown; lease?: unknown }
    if (v.status !== "pending" && v.status !== "approved" && v.status !== "rejected") throw new Error("escalation status is unreadable")
    const lease = v.lease === "live" || v.lease === "revoked" || v.lease === "expired" ? v.lease : "unknown"
    return { status: v.status, lease }
  }
  /** The run's one event stream; the caller starts and closes it. */
  stream(handlers: Pick<StreamOptions, "onEvent" | "onReconnect" | "onUnauthorized" | "backoffMs" | "maxBackoffMs">): LoomStream {
    return new LoomStream({ url: this.base.replace(/^http/, "ws") + "/stream", token: this.token, socket: this.socket, ...handlers })
  }
  async observations(adapter: string, records: OutboxRecord[]): Promise<void> {
    await this.call("POST", "/observations", { adapter, records })
  }
}
