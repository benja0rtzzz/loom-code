// Read-only viewers of finished runs (src/view.ts), one `loom-code view <run-dir>` process per run, started on demand.
// Runs in the desktop's Electron main (Node): node APIs only, no Bun. Each viewer has its own process group, so it
// goes whole with the app (or when replaced), never leaving an orphan.
import { spawn } from "node:child_process"
import { rmSync } from "node:fs"
import { join } from "node:path"
import { awaitFile, parseWatch, type WatchInfo } from "./watchfile"

export interface ViewersOptions {
  /** The `loom-code` command (the app's bin dir has it, with `bun`). */
  command: string
  env?: NodeJS.ProcessEnv
}

interface Entry {
  runDir: string
  ready: Promise<WatchInfo>
  stop(): Promise<void>
}

export function createViewers(o: ViewersOptions) {
  const entries = new Map<string, Entry>()
  let spawned = 0

  function start(id: string, runDir: string): Entry {
    // A view.txt left by an earlier viewer holds a dead address: only the one this process writes counts.
    rmSync(join(runDir, "view.txt"), { force: true })
    const child = spawn(o.command, ["view", runDir], { env: o.env, detached: true, stdio: "ignore" })
    spawned++
    const wait = new AbortController()
    let gone = false
    const exited = new Promise<void>((res) =>
      child.once("exit", () => {
        gone = true
        wait.abort()
        if (entries.get(id) === entry) entries.delete(id) // the next open starts a new one
        res()
      }),
    )
    child.once("error", () => {})
    const kill = (sig: NodeJS.Signals) => {
      if (child.pid) try { process.kill(-child.pid, sig) } catch {}
    }
    const ready = awaitFile(join(runDir, "view.txt"), wait.signal).then((text) => {
      const info = text === null ? null : parseWatch(text)
      if (!info) {
        entries.get(id) === entry && entries.delete(id)
        kill("SIGKILL")
        throw new Error(`the viewer of ${runDir} did not start`)
      }
      return info
    })
    ready.catch(() => {})
    const entry: Entry = {
      runDir,
      ready,
      async stop() {
        if (entries.get(id) === entry) entries.delete(id)
        if (!gone) {
          kill("SIGTERM")
          const timer = setTimeout(() => kill("SIGKILL"), 3000)
          await exited
          clearTimeout(timer)
        }
        kill("SIGKILL") // whatever is left of the group
      },
    }
    return entry
  }

  return {
    get spawned() {
      return spawned
    },
    /** The viewer of this run, started if there is none (at most one per run); resolves once it serves. */
    async open(id: string, runDir: string): Promise<WatchInfo> {
      let e = entries.get(id)
      if (e && e.runDir !== runDir) {
        await e.stop()
        e = undefined
      }
      if (!e) {
        e = start(id, runDir)
        entries.set(id, e)
      }
      return e.ready
    },
    async close(id: string): Promise<void> {
      await entries.get(id)?.stop()
    },
    async stopAll(): Promise<void> {
      await Promise.all([...entries.values()].map((e) => e.stop()))
    },
  }
}
export type Viewers = ReturnType<typeof createViewers>
