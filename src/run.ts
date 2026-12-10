// One governed run: load the IR, start the embedded fork with the Loom plugin, run the task to
// completion, report. Never commits: the workspace is Loom's, and what to keep is Loom's decision.
import { mkdirSync, realpathSync, writeFileSync } from "node:fs"
import { join, resolve } from "node:path"
import { loadForkWithHost, type ForkHost } from "./fork"
import { loadIR, type IR } from "./ir"
import { isLive } from "./children"
import { createLoomRuntime, type LoomRuntime, usageOf, type LoomPluginOptions, type Usage } from "./plugin"
import { assertSandboxAvailable } from "./sandbox"
import { attachLine, EventLog, serveWatch, type WatchServer } from "./watch"

export interface RunOptions {
  irPath: string
  task: string
  workspace: string
  runDir: string
  session?: string
  /** Test seams: Loom's fetch and timing, and extra OpenCode config (e.g. a fake provider). */
  plugin?: Partial<LoomPluginOptions>
  forkConfig?: Record<string, unknown>
  /** Extra OpenCode create options (tests turn the model catalog fetch off). */
  forkOptions?: Record<string, unknown>
  env?: Record<string, string | undefined>
  /** Serve the host's routes on 127.0.0.1 for the OpenCode TUI: a port, or 0 for an ephemeral one. Off when undefined. */
  watch?: number
  /** Where the event log goes (default <runDir>/events.jsonl). */
  logPath?: string
  /** Where the attach line goes (default stderr). */
  announce?: (line: string) => void
  /** Called with the watch server once it listens (tests). */
  onWatch?: (watch: WatchServer, session: string) => void
}
export interface RunResult {
  session: string
  message: string
  usage: Usage
}
export class RunError extends Error {
  constructor(message: string, readonly session: string | null = null) {
    super(message)
  }
}

/** A git worktree's root (the main checkout or a linked worktree). */
export function assertGitWorktree(workspace: string): string {
  let real: string
  try {
    real = realpathSync(workspace)
  } catch {
    throw new RunError(`workspace ${workspace} does not exist`)
  }
  const git = Bun.spawnSync(["git", "-C", real, "rev-parse", "--show-toplevel"], { stdout: "pipe", stderr: "pipe" })
  const top = git.exitCode === 0 ? git.stdout.toString().trim() : ""
  if (!top || realpathSync(top) !== real) throw new RunError(`workspace ${workspace} is not the root of a git worktree`)
  return real
}

/** The embedded OpenCode config: the caller's, plus the fork's nesting cap set from children.max_depth (README: how children map). */
export function forkConfig(ir: IR, extra: Record<string, unknown> = {}, modelKey?: string): Record<string, unknown> {
  const experimental = (extra.experimental ?? {}) as Record<string, unknown>
  const out: Record<string, unknown> = { ...extra, experimental: { ...experimental, subagent_depth: ir.children.max_depth } }
  if (modelKey) {
    // The run's model key from Loom (LOOM_MODEL_KEY) is the IR provider's apiKey setting (fork: config providers.<id>.settings.apiKey).
    const providers = (extra.providers ?? {}) as Record<string, { settings?: Record<string, unknown> } | undefined>
    const id = ir.inference.provider
    out.providers = { ...providers, [id]: { ...providers[id], settings: { ...providers[id]?.settings, apiKey: modelKey } } }
  }
  return out
}

interface ContextItem {
  type: string
  content?: { type: string; text?: string }[]
  outcome?: string
  error?: unknown
}

/**
 * The run ends when the root session is idle and no child of the tree is running (ADR 0016: a child never
 * outlives its parent). A finished or reporting child wakes the root, so after the children are done the
 * root must go idle again: repeat until it is idle, childless, and stays so past a short settle.
 */
async function untilQuiet(host: ForkHost, sessionID: string, runtime: LoomRuntime, pollMs = 250): Promise<void> {
  for (;;) {
    await host.experimental.session.wait({ sessionID })
    if (await runtime.liveChildren(sessionID)) {
      while (await runtime.liveChildren(sessionID)) await new Promise((r) => setTimeout(r, pollMs))
      continue // the last child's report wakes the root: wait for its follow-up turn
    }
    // The wake follows the child's idle by a moment: a root that is still idle after the settle is done.
    await new Promise((r) => setTimeout(r, Math.min(pollMs, 100)))
    const info = (await host.sessions.get({ sessionID })) as { time?: { busy?: unknown; idle?: unknown } }
    if (!isLive(info) && !(await runtime.liveChildren(sessionID))) return
  }
}

export async function runTask(o: RunOptions): Promise<RunResult> {
  assertSandboxAvailable()
  const workspace = assertGitWorktree(o.workspace)
  const runDir = resolve(o.runDir)
  mkdirSync(runDir, { recursive: true })
  const ir = await loadIR(o.irPath)
  // Loom's model key goes into the provider config and out of every environment before OpenCode or a shell starts.
  const env = o.env ?? process.env
  const modelKey = env.LOOM_MODEL_KEY || process.env.LOOM_MODEL_KEY || undefined
  delete env.LOOM_MODEL_KEY
  delete process.env.LOOM_MODEL_KEY
  if (!ir.inference.model) throw new RunError("the IR names no inference.model")
  // Loom is a tenant: OpenCode keeps its state under the run dir, never the user's home.
  const state = join(runDir, "opencode")
  for (const [k, sub] of [["XDG_DATA_HOME", "data"], ["XDG_CACHE_HOME", "cache"], ["XDG_STATE_HOME", "state"], ["XDG_CONFIG_HOME", "config"]] as const) {
    process.env[k] = join(state, sub)
  }
  mkdirSync(join(state, "config"), { recursive: true })

  const log = new EventLog(o.logPath ? resolve(o.logPath) : join(runDir, "events.jsonl"))
  const runtime = createLoomRuntime({ ...o.plugin, ir, workspace, runDir, env, onRecord: (r) => log.record(r) })
  const fork = await loadForkWithHost()
  let host: ForkHost | null = null
  let watch: WatchServer | null = null
  const following = new AbortController()
  let followed: Promise<void> = Promise.resolve()
  let sessionID: string | null = o.session ?? null
  try {
    const created = await fork.PromiseSdk.createWithHost({
      ...(o.forkOptions as object),
      plugins: [runtime.plugin],
      database: { path: join(state, "opencode.db") },
      // Neither the workspace's own opencode config nor Claude's files steer a governed run.
      config: { directory: join(state, "config"), project: false, claude: false, content: JSON.stringify(forkConfig(ir, o.forkConfig, modelKey)) },
      instructions: { claude: false },
      fs: { filewatcher: false },
    })
    host = created.sdk
    followed = log.follow(host.events!.subscribe({ signal: following.signal }))
    const model = { id: ir.inference.model, providerID: ir.inference.provider }
    if (sessionID) {
      await host.sessions.get({ sessionID }).catch(async () => {
        await host!.sessions.create({ id: sessionID!, location: { directory: workspace }, model } as never)
      })
    } else {
      sessionID = (await host.sessions.create({ location: { directory: workspace }, model, metadata: { loom_lease: ir.lease.id } })).id
    }
    if (o.watch !== undefined) {
      watch = serveWatch(created.host.handler, o.watch)
      // Loom pipes this process's stderr, so the line also lands in the run dir, owner-only: it holds the password.
      const announce = o.announce ?? ((l: string) => (process.stderr.write(l + "\n"), writeFileSync(join(runDir, "watch.txt"), l + "\n", { mode: 0o600 })))
      announce(attachLine(watch, sessionID))
      o.onWatch?.(watch, sessionID)
    }
    await host.sessions.prompt({ sessionID, text: o.task })
    await untilQuiet(host, sessionID, runtime, o.plugin?.idlePollMs)
    const info = await host.sessions.get({ sessionID })
    const context = (await (host.sessions as unknown as { context(i: { sessionID: string }): Promise<ContextItem[]> }).context({ sessionID })) ?? []
    const idle = [...context].reverse().find((m) => m.type === "idle")
    if ((idle?.outcome ?? info.outcome) !== "succeeded") {
      const why = idle?.error ? JSON.stringify(idle.error) : `the run ended ${idle?.outcome ?? info.outcome ?? "without an outcome"}`
      throw new RunError(why, sessionID)
    }
    const last = [...context].reverse().find((m) => m.type === "assistant")
    const message = (last?.content ?? []).filter((p) => p.type === "text").map((p) => p.text ?? "").join("\n")
    return { session: sessionID, message, usage: usageOf(info.tokens) }
  } catch (error) {
    if (error instanceof RunError) throw error
    throw new RunError(error instanceof Error ? error.message : String(error), sessionID)
  } finally {
    await new Promise((r) => setTimeout(r, 50)) // let the last events reach the log
    following.abort()
    await followed
    await watch?.stop().catch(() => {})
    await host?.close().catch(() => {})
    await runtime.shipper.stop().catch(() => {})
    try {
      runtime.outbox.close()
    } catch {}
    // An outbox Loom can never receive is a failed run, whatever the model did: say so in the result.
    if (runtime.shipper.halted !== null) throw new RunError(`audit outbox cannot be shipped: ${runtime.shipper.halted}`, sessionID)
  }
}
