// A Bun.serve fake of the Loom endpoints a delegated run talks to, recording every request.
export interface Recorded {
  method: string
  path: string
  body: unknown
  auth: string | null
}

export class FakeLoom {
  requests: Recorded[] = []
  lease = { epoch: 1, expires_at: "2099-01-01T00:00:00Z", revoked: false }
  leaseStatus = 200
  /** Status each parked escalation reads back as; tests flip it. */
  escalationStatus: "pending" | "approved" | "rejected" = "pending"
  /** Lease state escalation reads report; "live" unless a test flips it. */
  leaseReading: "live" | "revoked" | "expired" | "unknown" = "live"
  /** `/stream` upgrades: refused while true (an outage), or closed 1008 at once (token refused). */
  streamDown = false
  streamRefuse = false
  streamOpened = 0
  streamProtocols: string[][] = []
  private sockets = new Set<{ send(m: string): void; close(code?: number): void }>()
  escalations = new Map<string, unknown>()
  observationKeys = new Set<string>()
  observationRecords: Record<string, unknown>[] = []
  observationsFail = false
  private reading(): "live" | "revoked" | "expired" | "unknown" {
    return this.leaseReading !== "live" ? this.leaseReading : this.lease.revoked ? "revoked" : "live"
  }
  private serve(port: number) {
    return Bun.serve<undefined>({
      port,
      fetch: (req, server) => {
        const url = new URL(req.url)
        if (url.pathname === "/stream") {
          this.requests.push({ method: "WS", path: "/stream", body: null, auth: null })
          if (this.streamDown) return new Response("down", { status: 503 })
          const offered = (req.headers.get("sec-websocket-protocol") ?? "").split(",").map((x) => x.trim())
          this.streamProtocols.push(offered)
          if (server.upgrade(req, { headers: { "sec-websocket-protocol": "loom.bearer" } })) return undefined
          return new Response("upgrade required", { status: 426 })
        }
        return this.handle(req)
      },
      websocket: {
        open: (ws) => {
          if (this.streamRefuse) return ws.close(1008, "token")
          this.sockets.add(ws)
          this.streamOpened++
        },
        close: (ws) => void this.sockets.delete(ws),
        message: () => {},
      },
    })
  }
  private server = this.serve(0)
  private boundPort = this.server.port!

  get url(): string {
    return `http://127.0.0.1:${this.server.port}`
  }
  stop(): void {
    this.server.stop(true)
  }
  /** An outage: the server goes away (sockets cut) and its state stays; `up()` brings it back on the same port. */
  down(): void {
    this.sockets.clear()
    this.server.stop(true)
  }
  up(): void {
    this.server = this.serve(this.boundPort)
  }
  /** Sends one stream event to every connected client. */
  push(kind: string, data: Record<string, unknown>): void {
    for (const ws of this.sockets) ws.send(JSON.stringify({ kind, data }))
  }
  /** Changes the lease and tells the stream, as Loom does. */
  setLease(patch: Partial<typeof this.lease>): void {
    Object.assign(this.lease, patch)
    this.push("lease", { lease_id: "lease-1", ...this.lease, cycle: "c" })
  }
  /** A release as Loom's gate stream states it. */
  release(id: string, outcome: "approved" | "rejected"): void {
    this.push("gate", outcome === "approved" ? { proposal_id: id, checkpoint_stage: "approved", outcome: "approved" } : { proposal_id: id, checkpoint_stage: "failed", outcome: "rejected" })
  }
  /** Drops every connection (clients reconnect unless streamDown). */
  dropStreams(): void {
    for (const ws of [...this.sockets]) ws.close(1001)
  }
  connected(): number {
    return this.sockets.size
  }
  count(method: string, prefix: string): number {
    return this.requests.filter((r) => r.method === method && r.path.startsWith(prefix)).length
  }

  private async handle(req: Request): Promise<Response> {
    const url = new URL(req.url)
    const body = req.method === "POST" ? await req.json().catch(() => null) : null
    this.requests.push({ method: req.method, path: url.pathname, body, auth: req.headers.get("authorization") })
    if (req.method === "GET" && url.pathname.startsWith("/delegated/leases/")) {
      return this.leaseStatus === 200 ? Response.json(this.lease) : new Response("no", { status: this.leaseStatus })
    }
    if (req.method === "POST" && url.pathname === "/delegated/escalations") {
      const key = (body as { key: string }).key
      const id = `prop-${key}`
      this.escalations.set(id, body)
      return Response.json({ proposal_id: id }, { status: 202 })
    }
    if (req.method === "GET" && url.pathname.startsWith("/delegated/escalations/")) {
      return Response.json({ status: this.escalationStatus, lease: this.reading() })
    }
    if (req.method === "POST" && url.pathname === "/observations") {
      if (this.observationsFail) return new Response("down", { status: 503 })
      for (const r of (body as { records: Record<string, unknown>[] }).records) {
        if (this.observationKeys.has(r.key as string)) continue
        this.observationKeys.add(r.key as string)
        this.observationRecords.push(r)
      }
      return Response.json({ ok: true })
    }
    return new Response("not found", { status: 404 })
  }
}
