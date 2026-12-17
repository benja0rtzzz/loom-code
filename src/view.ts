// `loom-code view <run-dir>`: a read-only viewer for a finished run. The run's watch server dies with the run, but the
// transcript is persisted in <run-dir>/opencode/opencode.db: this opens the same database in a host with no plugins
// and a config that can reach no model (no provider enabled, the local providers blanked, no key), and serves it
// like `--watch` does. A prompt typed into it can run no model; it only shows what happened.
import { existsSync, readFileSync, writeFileSync } from "node:fs"
import { join, resolve } from "node:path"
import { loadForkWithHost } from "./fork"
import { blankLocalProviders, hostOptions, RunError, useRunState } from "./run"
import { attachLine, serveWatch, type WatchServer } from "./watch"
import { parseWatch, runIsLive } from "./app/watchfile"

export interface ViewOptions {
  runDir: string
  /** A port, or 0 for an ephemeral one. */
  port?: number
  /** Where the attach line goes (default stderr and <runDir>/view.txt, owner-only: it holds the password). */
  announce?: (line: string) => void
}
export interface Viewer {
  watch: WatchServer
  session: string
  stop(): Promise<void>
}

/** The root session of a run: its watch.txt, else its event log's `session_created`. */
export function runSession(runDir: string): string | null {
  try {
    const w = parseWatch(readFileSync(join(runDir, "watch.txt"), "utf8"))
    if (w) return w.session
  } catch {}
  try {
    for (const line of readFileSync(join(runDir, "events.jsonl"), "utf8").split("\n")) {
      if (!line) continue
      const e = JSON.parse(line) as { type?: string; session?: string }
      if (e.type === "session_created" && e.session) return e.session
    }
  } catch {}
  return null
}

/** The viewer's OpenCode config: no provider enabled, every local-discovery provider blanked. */
export function viewConfig(): Record<string, unknown> {
  return { enabled_providers: [], providers: blankLocalProviders(undefined) }
}

export async function startViewer(o: ViewOptions): Promise<Viewer> {
  const runDir = resolve(o.runDir)
  const db = join(runDir, "opencode", "opencode.db")
  if (!existsSync(db)) throw new RunError(`${runDir} holds no run (no opencode/opencode.db)`)
  // ADR 0016: a run outlives its Loom. Opening its database here would resume its held turns without its plugins.
  if (await runIsLive(runDir)) throw new RunError(`${runDir} is a live run: a viewer would resume its turns without the governor`)
  const session = runSession(runDir)
  if (!session) throw new RunError(`${runDir} names no session (no watch.txt, no session_created in events.jsonl)`)
  const state = useRunState(runDir)
  const fork = await loadForkWithHost()
  const created = await fork.PromiseSdk.createWithHost({ ...hostOptions(state, viewConfig()), plugins: [], models: { fetch: false } })
  const watch = serveWatch(created.host.handler, o.port ?? 0)
  const line = attachLine(watch, session)
  if (o.announce) o.announce(line)
  else (process.stderr.write(line + "\n"), writeFileSync(join(runDir, "view.txt"), line + "\n", { mode: 0o600 }))
  return {
    watch,
    session,
    stop: async () => {
      await watch.stop().catch(() => {})
      await created.sdk.close().catch(() => {})
    },
  }
}

/** The CLI: serve until SIGTERM or SIGINT. */
export async function viewRun(runDir: string, port = 0): Promise<number> {
  const viewer = await startViewer({ runDir, port })
  await new Promise<void>((done) => {
    for (const sig of ["SIGTERM", "SIGINT"] as const) process.once(sig, () => done())
  })
  await viewer.stop()
  return 0
}
