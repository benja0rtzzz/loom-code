// Watching a run: `--watch` serves the embedded OpenCode host's own HTTP routes on loopback so the OpenCode
// TUI can attach to the session, and `--log` appends what happened as JSON lines (`tail -f`).
//
// Governance does not move. Every tool call still goes through the plugin (permission evaluate, then the
// execute.before veto); a message typed in the TUI is a user message to the session (the maintainer steering);
// the TUI's abort ends the turn like any interrupt. No permission prompt can reach the TUI: the plugin's
// `evaluate` hook turns every `ask` into `deny` before a request exists (test/watch.test.ts proves it).
import { randomBytes, timingSafeEqual } from "node:crypto"
import { appendFileSync, mkdirSync } from "node:fs"
import { dirname } from "node:path"
import type { OutboxRecord } from "./outbox"

export interface WatchServer {
  readonly url: string
  readonly password: string
  stop(): Promise<void>
}

/**
 * Serve the host's routes on 127.0.0.1 only (never another interface), behind Basic auth: the embedded routes
 * are unauthenticated (the fork's server/fetch.ts says the embedder owns access control), and any local process
 * could otherwise steer the run. The password is random per run; the TUI reads it from OPENCODE_SERVER_PASSWORD.
 */
export function serveWatch(handler: (request: Request) => Promise<Response>, port = 0): WatchServer {
  const password = randomBytes(18).toString("hex")
  const expected = Buffer.from(`Basic ${Buffer.from(`opencode:${password}`).toString("base64")}`)
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port,
    idleTimeout: 0, // the event stream is long-lived
    fetch: (request) => {
      // A browser's CORS preflight carries no credentials and must get a 2xx, or the app's window never reaches the
      // server (the desktop adds the CORS headers itself). It reveals nothing and runs nothing.
      if (request.method === "OPTIONS") return new Response(null, { status: 204 })
      const given = Buffer.from(request.headers.get("authorization") ?? "")
      if (given.length !== expected.length || !timingSafeEqual(given, expected)) {
        return new Response("unauthorized", { status: 401, headers: { "www-authenticate": 'Basic realm="loom-code"' } })
      }
      return handler(request)
    },
  })
  return { url: `http://127.0.0.1:${server.port}`, password, stop: async () => void (await server.stop(true)) }
}

/** The line printed to stderr before the run starts: the exact command that attaches the TUI to the session. */
export function attachLine(watch: WatchServer, session: string): string {
  return `watch: OPENCODE_SERVER_PASSWORD=${watch.password} opencode --server ${watch.url} --session ${session}`
}

const CLIP = 2000
function clip(v: unknown): unknown {
  if (typeof v === "string") return v.length > CLIP ? `${v.slice(0, CLIP)}...[${v.length - CLIP} more]` : v
  if (Array.isArray(v)) return v.map(clip)
  if (v && typeof v === "object") return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, clip(x)]))
  return v
}

interface Ev {
  type: string
  data?: any
}

/**
 * Appends one JSON line per happening: text deltas coalesced per message part, tool calls with the verdicts
 * Loom's plugin gave them, subagent spawn/idle/report. Only what the events and the outbox carry is written:
 * never the environment and never a token.
 */
export class EventLog {
  private text = new Map<string, { session: string; message: string; text: string }>()
  private names = new Map<string, string>()
  constructor(readonly path: string) {
    mkdirSync(dirname(path), { recursive: true })
    appendFileSync(path, "")
  }
  private write(line: Record<string, unknown>): void {
    try {
      appendFileSync(this.path, JSON.stringify(clip({ at: new Date().toISOString(), ...line })) + "\n")
    } catch {} // a log that cannot be written never stops a governed run
  }
  /** Flush buffered text of one session (or all of them). */
  flush(session?: string): void {
    for (const [key, t] of this.text) {
      if (session && t.session !== session) continue
      this.text.delete(key)
      this.write({ type: "text", session: t.session, message: t.message, text: t.text })
    }
  }
  /** A line the plugin's outbox wrote: the verdict before a tool call, its outcome after. */
  record(r: OutboxRecord): void {
    const phase = r.key.endsWith(":before") ? "verdict" : r.key.endsWith(":after") ? "outcome" : r.key.endsWith(":ttl") ? "ttl" : "audit"
    this.write({ type: phase, key: r.key, tool: r.tool, agent: r.agent, verdict: r.verdict, outcome: r.outcome, input: phase === "verdict" ? r.input : undefined })
  }
  /** A line of the run's own, outside OpenCode's events. */
  note(line: Record<string, unknown>): void {
    this.write(line)
  }
  event(e: Ev): void {
    const d = e.data ?? {}
    const session = d.sessionID as string | undefined
    if (e.type === "session.text.delta") {
      const key = `${session}:${d.assistantMessageID}:${d.ordinal}`
      const t = this.text.get(key) ?? { session: session!, message: d.assistantMessageID, text: "" }
      t.text += d.delta
      this.text.set(key, t)
      return
    }
    if (session) this.flush(session)
    switch (e.type) {
      case "session.created":
        this.write({ type: d.parentID ? "subagent_spawned" : "session_created", session, parent: d.parentID, agent: d.agent })
        break
      case "session.tool.input.started":
        this.names.set(`${session}:${d.id}`, d.name)
        break
      case "session.tool.called":
        this.write({ type: "tool_call", session, id: d.id, tool: this.names.get(`${session}:${d.id}`), input: d.input })
        break
      case "session.tool.success":
      case "session.tool.failed":
        this.write({ type: "tool_result", session, id: d.id, tool: this.names.get(`${session}:${d.id}`), status: e.type === "session.tool.success" ? "completed" : "failed", error: d.error })
        break
      case "session.execution.started":
        this.write({ type: "busy", session })
        break
      case "session.execution.succeeded":
      case "session.execution.failed":
      case "session.execution.interrupted":
        this.write({ type: "idle", session, outcome: e.type.split(".").at(-1), reason: d.reason, error: d.error })
        break
      case "session.synthetic":
        this.write({ type: "report", session, description: d.description, text: d.text })
        break
      case "session.inbox.enqueued":
        this.write({ type: "message_queued", session })
        break
      case "permission.asked":
        // Never expected: the plugin denies every `ask`. If it ever happens the log says so.
        this.write({ type: "permission_asked", session, action: d.action, resources: d.resources })
        break
    }
  }
  /** Follow an event stream until it ends or `signal` aborts. Resolves when done; never rejects. */
  async follow(stream: AsyncIterable<Ev>): Promise<void> {
    try {
      for await (const e of stream) this.event(e)
    } catch {}
    this.flush()
  }
}
