// One WebSocket to Loom's `WS /stream` per run (auth: subprotocols ["loom.bearer", <run token>]).
// It reconnects with backoff and says so, so the owner can catch up on what it missed; close 1008 means
// Loom no longer honours the run's token. It carries events and decides nothing.
export interface StreamEvent {
  kind: string
  data: Record<string, unknown>
}

export interface StreamOptions {
  url: string
  token: string | undefined
  onEvent: (e: StreamEvent) => void
  /** Called after every connection but the first (what was missed while down must be re-read). */
  onReconnect: () => void
  /** Close 1008: the token is invalid or revoked. No reconnect follows. */
  onUnauthorized: () => void
  backoffMs?: number
  maxBackoffMs?: number
  socket?: typeof WebSocket
}

export class LoomStream {
  connected = false
  unauthorized = false
  private ws: WebSocket | null = null
  private closed = false
  private opened = false
  private delay: number
  private waiters: ((up: boolean) => void)[] = []
  private timer: ReturnType<typeof setTimeout> | null = null

  constructor(private readonly o: StreamOptions) {
    this.delay = o.backoffMs ?? 500
  }

  start(): void {
    this.connect()
  }

  private connect(): void {
    if (this.closed || this.unauthorized) return
    let ws: WebSocket
    try {
      ws = new (this.o.socket ?? WebSocket)(this.o.url, this.o.token ? ["loom.bearer", this.o.token] : ["loom.bearer"])
    } catch {
      this.retry()
      return
    }
    this.ws = ws
    ws.onopen = () => {
      if (this.closed) return ws.close()
      this.connected = true
      this.delay = this.o.backoffMs ?? 500
      for (const w of this.waiters.splice(0)) w(true)
      if (this.opened) this.o.onReconnect()
      this.opened = true
    }
    ws.onmessage = (m) => {
      try {
        const v = JSON.parse(String(m.data)) as { kind?: unknown; data?: unknown }
        if (typeof v.kind === "string" && typeof v.data === "object" && v.data !== null) this.o.onEvent({ kind: v.kind, data: v.data as Record<string, unknown> })
      } catch {
        // not an event
      }
    }
    let gone = false
    ws.onclose = (e) => {
      if (gone) return
      gone = true
      this.connected = false
      if (this.closed) return
      if (e.code === 1008) {
        this.unauthorized = true
        for (const w of this.waiters.splice(0)) w(false)
        this.o.onUnauthorized()
        return
      }
      this.retry()
    }
    ws.onerror = () => {}
  }

  // Backoff doubles from backoffMs (0.5 s) to maxBackoffMs (5 s) and resets on a successful open.
  private retry(): void {
    const wait = this.delay
    this.delay = Math.min(wait * 2, this.o.maxBackoffMs ?? 5000)
    this.timer = setTimeout(() => this.connect(), wait)
  }

  /** Resolves true once connected, false after ms or when the token is refused. */
  waitConnected(ms: number): Promise<boolean> {
    if (this.connected) return Promise.resolve(true)
    if (this.unauthorized || this.closed) return Promise.resolve(false)
    return new Promise((resolve) => {
      const t = setTimeout(() => {
        this.waiters = this.waiters.filter((w) => w !== done)
        resolve(false)
      }, ms)
      const done = (up: boolean) => {
        clearTimeout(t)
        resolve(up)
      }
      this.waiters.push(done)
    })
  }

  close(): void {
    this.closed = true
    this.connected = false
    if (this.timer) clearTimeout(this.timer)
    for (const w of this.waiters.splice(0)) w(false)
    try {
      this.ws?.close()
    } catch {
      // already closed
    }
  }
}
