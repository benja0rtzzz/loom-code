// A run's `watch.txt` (src/watch.ts `attachLine`): `watch: OPENCODE_SERVER_PASSWORD=<pw> opencode --server <url> --session <id>`.
import { existsSync, readFileSync, watch, type FSWatcher } from "node:fs"
import { dirname, join } from "node:path"

export interface WatchInfo { url: string; password: string; session: string }

export function parseWatch(text: string): WatchInfo | null {
  const m = /OPENCODE_SERVER_PASSWORD=(\S+)\s+opencode\s+--server\s+(\S+)\s+--session\s+(\S+)/.exec(text)
  return m ? { password: m[1]!, url: m[2]!, session: m[3]! } : null
}

/**
 * Resolves with the file's text once it exists and is not empty. An fs.watch on the nearest existing ancestor wakes it
 * at once; a half-second check backs it, because a watch can be unavailable (the OS sandbox the app was found to run
 * under reports EMFILE or no events) and the file is the only way to learn a run's address. It ends with the
 * file, or on abort. Resolves null on abort.
 */
export function awaitFile(path: string, signal: AbortSignal): Promise<string | null> {
  return new Promise((resolve) => {
    let watcher: FSWatcher | null = null
    let timer: ReturnType<typeof setInterval> | null = null
    const done = (v: string | null) => {
      watcher?.close()
      if (timer) clearInterval(timer)
      signal.removeEventListener("abort", onAbort)
      resolve(v)
    }
    const onAbort = () => done(null)
    const read = () => {
      try {
        return existsSync(path) ? readFileSync(path, "utf8") : ""
      } catch {
        return ""
      }
    }
    const check = () => {
      const text = read()
      if (text.trim()) done(text)
    }
    signal.addEventListener("abort", onAbort)
    if (signal.aborted) return done(null)
    let dir = dirname(path)
    while (!existsSync(dir) && dirname(dir) !== dir) dir = dirname(dir)
    try {
      watcher = watch(dir, { recursive: true }, check)
      watcher.on("error", () => {})
    } catch {}
    timer = setInterval(check, 500)
    check() // the file may have appeared before the watch began
  })
}

/**
 * Whether a run is still going: its own watch server answers (any HTTP answer, even 401), else, for a run with no
 * watch.txt, its run.pid names a live process. A viewer must never open a live run's database: the fork's boot
 * sweep resumes any session whose execution claim is held, the live run's own turns included, in a host with no
 * plugins (a child then fails "Agent not found" and the run ends under it).
 */
export async function runIsLive(runDir: string): Promise<boolean> {
  let info: WatchInfo | null = null
  try {
    info = parseWatch(readFileSync(join(runDir, "watch.txt"), "utf8"))
  } catch {}
  if (info) return fetch(info.url, { signal: AbortSignal.timeout(1500) }).then(() => true, () => false)
  try {
    const pid = Number(readFileSync(join(runDir, "run.pid"), "utf8").trim())
    if (!Number.isInteger(pid) || pid <= 0) return false
    process.kill(pid, 0)
    return true
  } catch (e) {
    return (e as { code?: string }).code === "EPERM"
  }
}
