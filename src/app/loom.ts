// Loom in the background of the Loom Code app: one `python -m loom.api` process per app, its token, its HTTP and its
// live stream. Runs in the desktop's Electron main (Node): node APIs only, no Bun.
import { execFile, spawn } from "node:child_process"
import { appendFileSync, closeSync, existsSync, mkdirSync, openSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { createServer } from "node:net"
import { dirname, join, resolve } from "node:path"

export interface LoomOptions {
  bundle: string
  workspace: string
  /** The Loom checkout (`uv run --project`). */
  loomRepo: string
  /** Loom keeps its store and secrets under `<cwd>/.loom`; default: the checkout, where the model key was put. */
  cwd?: string
  /** A directory on Loom's PATH where `loom-code` (and `bun`) resolve: Loom's harness runs the `loom-code` binary from PATH. */
  binDir?: string
  logPath: string
  /** The loom-code checkout: where `src/app/loom_facts.py` is (the built bundle has no file of its own). */
  root: string
  /** The command that runs Python in Loom's project (default `uv run --offline --project <loomRepo> python`). */
  python?: string[]
  env?: Record<string, string | undefined>
}

export interface BundleFacts {
  name: string
  push: string[]
  outbox: string | null
  run_root: string
  secret_ref: string | null
}

function pythonCmd(o: LoomOptions): string[] {
  return o.python ?? ["uv", "run", "--offline", "--project", o.loomRepo, "python"]
}

function run(cmd: string[], cwd: string, env: NodeJS.ProcessEnv): Promise<{ code: number; stdout: string; stderr: string }> {
  return new Promise((res) => {
    execFile(cmd[0]!, cmd.slice(1), { cwd, env, maxBuffer: 1 << 24 }, (error, stdout, stderr) => {
      const code = error ? (typeof (error as { code?: unknown }).code === "number" ? (error as { code: number }).code : 1) : 0
      res({ code, stdout: String(stdout), stderr: String(stderr || (error && !stderr ? error.message : "")) })
    })
  })
}

export function loomEnv(o: LoomOptions): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env, ...o.env, LOOM_CODE_WATCH: "1" }
  if (o.binDir) env.PATH = `${o.binDir}:${env.PATH ?? ""}`
  return env
}

const cwdOf = (o: LoomOptions) => resolve(o.cwd ?? o.loomRepo)

/** Validate a bundle file with Loom's own loader (`python -m loom.config`); the message is Loom's. */
export async function validateBundle(o: LoomOptions, file: string): Promise<{ ok: boolean; message: string }> {
  const r = await run([...pythonCmd(o), "-m", "loom.config", file], cwdOf(o), loomEnv(o))
  return { ok: r.code === 0, message: (r.code === 0 ? r.stdout : r.stderr || r.stdout).trim() }
}

/** What Loom's loader says of a bundle file (`loom_facts.py discover`: its child bundles and model secret); null when it refuses the file. */
export async function describeBundle(o: Pick<LoomOptions, "loomRepo" | "root" | "python" | "env" | "binDir">, file: string, cwd: string) {
  const r = await run([...pythonCmd(o as LoomOptions), join(o.root, "src/app/loom_facts.py"), "discover", file], resolve(cwd), loomEnv(o as LoomOptions))
  return r.code === 0 ? (JSON.parse(r.stdout) as { name: string; children: string[]; secret_ref: string | null }) : null
}

/** The bundle's push adapters and its run-record one (Loom's `push_adapter_for`), and the store, created without a model cycle. */
export async function bundleFacts(o: LoomOptions): Promise<BundleFacts> {
  const helper = join(o.root, "src/app/loom_facts.py")
  const env = loomEnv(o)
  const made = await run([...pythonCmd(o), helper, "ensure-store", o.bundle], cwdOf(o), env)
  if (made.code !== 0) throw new Error(`creating Loom's store failed: ${made.stderr.trim()}`)
  const r = await run([...pythonCmd(o), helper, "facts", o.bundle], cwdOf(o), env)
  if (r.code !== 0) throw new Error(`reading the bundle failed: ${r.stderr.trim()}`)
  return JSON.parse(r.stdout) as BundleFacts
}

function listenOn(port: number): Promise<number> {
  return new Promise((res, rej) => {
    const s = createServer()
    s.once("error", rej)
    s.listen(port, "127.0.0.1", () => {
      const got = (s.address() as { port: number }).port
      s.close(() => res(got))
    })
  })
}

async function freePort(): Promise<number> {
  const port = await listenOn(0)
  return port === 8000 ? freePort() : port
}

/** The project's Loom port: the one saved under `<cwd>/.loom/port` while it is free, else a new one, saved. ADR 0016: a delegated run reaches Loom at the URL baked into its IR, so a restarted Loom must come back on it. */
export async function stablePort(cwd: string, log: (m: string) => void = console.warn): Promise<number> {
  const file = join(cwd, ".loom", "port")
  let saved = 0
  try {
    if (existsSync(file)) saved = Number(readFileSync(file, "utf8").trim())
  } catch {}
  if (Number.isInteger(saved) && saved > 0 && saved < 65536 && saved !== 8000) {
    try {
      return await listenOn(saved)
    } catch {
      log(`Loom port ${saved} is taken; choosing a new one, so runs started under the previous Loom cannot reach it`)
    }
  }
  const port = await freePort()
  try {
    mkdirSync(dirname(file), { recursive: true })
    writeFileSync(file, String(port))
  } catch {}
  return port
}

function appendLog(path: string, m: string): void {
  try { appendFileSync(path, `[loom-code] ${m}\n`) } catch {}
}

const alive = (pid: number): boolean => {
  try { process.kill(pid, 0); return true } catch { return false }
}

/** Ends a Loom that an earlier app run left behind (it started detached, so a crash or force quit never ran `stop()`): the one `<cwd>/.loom/loom.pid` names, only when that pid is live AND the saved port answers `/health` like Loom (a reused pid, or another server on the port, is left alone: Loom is a tenant). Same ending as `stop()`: SIGTERM to the group, 5 s, SIGKILL. */
export async function reclaimOrphan(cwd: string, log: (m: string) => void = console.warn): Promise<boolean> {
  let pid = 0
  let port = 0
  try {
    pid = Number(readFileSync(join(cwd, ".loom", "loom.pid"), "utf8").trim())
    port = Number(readFileSync(join(cwd, ".loom", "port"), "utf8").trim())
  } catch { return false }
  if (!Number.isInteger(pid) || pid <= 1 || pid === process.pid || !Number.isInteger(port) || port <= 0 || port >= 65536) return false
  if (!alive(pid)) return false
  try {
    const res = await fetch(`http://127.0.0.1:${port}/health`, { signal: AbortSignal.timeout(2000) })
    const body = (await res.json()) as { status?: unknown }
    if (res.status !== 200 || body?.status !== "ok") return false
  } catch { return false }
  try { process.kill(-pid, "SIGTERM") } catch {}
  for (let i = 0; i < 50 && alive(pid); i++) await new Promise((r) => setTimeout(r, 100))
  try { process.kill(-pid, "SIGKILL") } catch {} // after the wait, and for stragglers of the group
  for (let i = 0; i < 50 && alive(pid); i++) await new Promise((r) => setTimeout(r, 100))
  try { rmSync(join(cwd, ".loom", "loom.pid"), { force: true }) } catch {}
  log(`stopped a Loom left from an earlier app run (pid ${pid})`)
  return true
}

export interface LoomProcess {
  url: string
  port: number
  pid: number
  exited: Promise<number | null>
  stop(): Promise<void>
}

/** Starts `python -m loom.api` in its own process group and waits for `/health`; its output goes to `logPath`. */
export async function startLoom(o: LoomOptions, signal?: AbortSignal): Promise<LoomProcess> {
  mkdirSync(dirname(o.logPath), { recursive: true })
  const pidFile = join(cwdOf(o), ".loom", "loom.pid")
  await reclaimOrphan(cwdOf(o), (m) => appendLog(o.logPath, m))
  const port = await stablePort(cwdOf(o), (m) => appendLog(o.logPath, m))
  const out = openSync(o.logPath, "a")
  const viewer = join(o.loomRepo, "clients/viewer")
  const [cmd, ...args] = [...pythonCmd(o), "-m", "loom.api", o.bundle, "--workspace", o.workspace, "--port", String(port), "--viewer", viewer]
  const child = spawn(cmd!, args, { cwd: cwdOf(o), env: loomEnv(o), detached: true, stdio: ["ignore", out, out] })
  closeSync(out)
  try {
    mkdirSync(dirname(pidFile), { recursive: true })
    if (child.pid) writeFileSync(pidFile, String(child.pid))
  } catch {}
  const exited = new Promise<number | null>((res) => child.once("exit", (code) => res(code)))
  child.once("error", () => {})
  let gone = false
  void exited.then(() => (gone = true))
  const stop = async () => {
    if (!child.pid) return
    if (!gone) {
      try { process.kill(-child.pid, "SIGTERM") } catch {}
      const timer = setTimeout(() => { try { process.kill(-child.pid!, "SIGKILL") } catch {} }, 5000)
      await exited
      clearTimeout(timer)
    }
    // the group may hold stragglers (uv's child): end whatever is left of it
    try { process.kill(-child.pid, "SIGKILL") } catch {}
    // A newer Loom may have written its own pid there while this one drained: remove only our own.
    try { if (Number(readFileSync(pidFile, "utf8").trim()) === child.pid) rmSync(pidFile, { force: true }) } catch {}
  }
  const url = `http://127.0.0.1:${port}`
  for (let i = 0; i < 600; i++) {
    if (gone) throw new Error(`Loom exited with ${await exited} before it was ready`)
    if (signal?.aborted) {
      await stop()
      throw new Error("aborted")
    }
    try {
      if ((await fetch(`${url}/health`)).ok) return { url, port, pid: child.pid!, exited, stop }
    } catch {}
    await new Promise((r) => setTimeout(r, 200))
  }
  await stop()
  throw new Error("Loom did not answer /health in 120 s")
}

/** `python -m loom.api.tokens issue`: a human token for the app; an existing caller is revoked first (the token is shown once, and ours was lost). */
export async function issueToken(o: LoomOptions, caller = "loom-code-app"): Promise<string> {
  const base = [...pythonCmd(o), "-m", "loom.api.tokens"]
  let r = await run([...base, "issue", o.bundle, caller, "--kind", "human"], cwdOf(o), loomEnv(o))
  if (r.code !== 0 && /already holds a token/.test(r.stderr)) {
    await run([...base, "revoke", o.bundle, caller], cwdOf(o), loomEnv(o))
    r = await run([...base, "issue", o.bundle, caller, "--kind", "human"], cwdOf(o), loomEnv(o))
  }
  if (r.code !== 0) throw new Error(`issuing the app's token failed: ${r.stderr.trim()}`)
  return r.stdout.trim()
}

/** Loom's HTTP with the app's bearer; a 401 asks `renew` for a new token once and retries. */
export class LoomApi {
  constructor(readonly url: string, private token: () => string, private renew: () => Promise<unknown>) {}
  async call<T = unknown>(method: string, path: string, body?: unknown): Promise<T> {
    for (let attempt = 0; ; attempt++) {
      const res = await fetch(this.url + path, {
        method,
        headers: { authorization: `Bearer ${this.token()}`, ...(body !== undefined ? { "content-type": "application/json" } : {}) },
        body: body !== undefined ? JSON.stringify(body) : undefined,
      })
      if (res.status === 401 && attempt === 0) {
        await this.renew()
        continue
      }
      if (!res.ok) throw new Error(`${method} ${path}: ${res.status} ${(await res.text()).slice(0, 300)}`)
      return (await res.json()) as T
    }
  }
}

export interface StreamEvent {
  kind: string
  data: Record<string, any>
}

/** One `WS /stream` with reconnect (backoff 0.5 s doubling to 5 s). `open` runs on every (re)connect: refetch then, events missed meanwhile are gone. */
export function openStream(
  url: string,
  token: () => string,
  on: { event(e: StreamEvent): void; open(): void; closed(code: number): void },
  signal: AbortSignal,
): void {
  let delay = 500
  const connect = () => {
    if (signal.aborted) return
    const ws = new WebSocket(url.replace(/^http/, "ws") + "/stream", ["loom.bearer", token()])
    ws.onopen = () => {
      delay = 500
      on.open()
    }
    ws.onmessage = (m) => {
      try {
        on.event(JSON.parse(String(m.data)))
      } catch {}
    }
    ws.onclose = (c) => {
      on.closed(c.code)
      if (signal.aborted) return
      setTimeout(connect, delay)
      delay = Math.min(delay * 2, 5000)
    }
    ws.onerror = () => {}
    signal.addEventListener("abort", () => ws.close(), { once: true })
  }
  connect()
}
