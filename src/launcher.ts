// `loom-code app`: builds the GUI bundle when stale and starts the fork's desktop app (packages/desktop `bun run dev`)
// with loom-code listed as a plugin of the desktop's own server (OPENCODE_CONFIG_CONTENT, merged over the config the
// person has and never written anywhere) and the bundle, workspace and Loom checkout in the environment the app's
// main process reads (gui/main.ts). The governor plugin (src/plugin.ts) is for embedded runs only: loom-code exposes
// no server entry to the desktop's server, only `./gui-experimental`.
import { existsSync, mkdirSync, readdirSync, statSync, symlinkSync, unlinkSync, lstatSync } from "node:fs"
import { homedir } from "node:os"
import { join, resolve } from "node:path"
import { forkPath } from "./fork"
import { assertGitWorktree, RunError } from "./run"

/** `bundle` and `workspace` together add (or select) that project; without them the app opens with its saved projects. */
export interface AppArgs { bundle?: string; workspace?: string; loom?: string }
export interface AppPlan { cwd: string; cmd: string[]; env: Record<string, string> }

export const root = resolve(import.meta.dir, "..")

/** Where the app keeps its log and its `loom-code`/`bun` PATH directory. */
export const stateDir = (env: Record<string, string | undefined> = process.env) => resolve(env.LOOM_CODE_STATE ?? join(homedir(), ".loom-code"))

/** The config the desktop's own server is given: this package as a plugin (it has only a GUI part). */
export function desktopServerConfig(pkg: string = root): string {
  return JSON.stringify({ plugin: [pkg] })
}

export function appPlan(a: { bundle?: string; workspace?: string; loomRepo: string }, o: { fork?: string; state?: string; pkg?: string; base?: Record<string, string | undefined> } = {}): AppPlan {
  const fork = o.fork ?? forkPath()
  const state = o.state ?? stateDir(o.base)
  const env: Record<string, string> = {}
  for (const [k, v] of Object.entries(o.base ?? process.env)) if (v !== undefined) env[k] = v
  Object.assign(env, {
    OPENCODE_CONFIG_CONTENT: desktopServerConfig(o.pkg),
    ...(a.bundle && a.workspace ? { LOOM_CODE_BUNDLE: resolve(a.bundle), LOOM_CODE_WORKSPACE: resolve(a.workspace) } : {}),
    LOOM_REPO: resolve(a.loomRepo),
    LOOM_CODE_ROOT: o.pkg ?? root,
    LOOM_CODE_STATE: state,
    LOOM_CODE_BIN: join(state, "bin"),
  })
  return { cwd: join(fork, "packages/desktop"), cmd: ["bun", "run", "dev"], env }
}

function newest(dir: string): number {
  let t = 0
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    const p = join(dir, e.name)
    t = Math.max(t, e.isDirectory() ? newest(p) : statSync(p).mtimeMs)
  }
  return t
}

/** The GUI bundle is stale when it is missing or older than anything it is built from. */
export function guiStale(pkg: string = root): boolean {
  const out = join(pkg, "dist/gui-experimental.cjs")
  if (!existsSync(out)) return true
  const built = statSync(out).mtimeMs
  return [join(pkg, "gui"), join(pkg, "src/app")].some((d) => newest(d) > built)
}

/** `loom-code` and `bun` where Loom's harness finds them on PATH. */
export function prepareBin(state: string, pkg: string = root): string {
  const bin = join(state, "bin")
  mkdirSync(bin, { recursive: true })
  for (const [name, target] of [["loom-code", join(pkg, "src/cli.ts")], ["bun", process.execPath]] as const) {
    const link = join(bin, name)
    try {
      lstatSync(link)
      unlinkSync(link)
    } catch {}
    symlinkSync(target, link)
  }
  return bin
}

export async function runApp(a: AppArgs): Promise<number> {
  const bundle = a.bundle && resolve(a.bundle)
  if (bundle && !existsSync(bundle)) throw new RunError(`bundle ${a.bundle} does not exist`)
  const workspace = a.workspace ? assertGitWorktree(a.workspace) : undefined
  const loomRepo = resolve(a.loom ?? process.env.LOOM_REPO ?? "")
  if (!(a.loom ?? process.env.LOOM_REPO) || !existsSync(join(loomRepo, "src/loom"))) throw new RunError("give the Loom checkout: --loom <dir> (or LOOM_REPO)")
  const fork = forkPath()
  if (!existsSync(join(fork, "packages/desktop/package.json"))) throw new RunError(`the OpenCode fork is not at ${fork} (set OPENCODE_FORK)`)
  if (guiStale()) {
    const build = Bun.spawnSync(["bun", "script/build-gui.ts"], { cwd: root, stdout: "inherit", stderr: "inherit" })
    if (build.exitCode !== 0) throw new RunError("building the GUI bundle failed")
  }
  const state = stateDir()
  prepareBin(state)
  const plan = appPlan({ bundle, workspace, loomRepo })
  const child = Bun.spawn(plan.cmd, { cwd: plan.cwd, env: plan.env, stdio: ["inherit", "inherit", "inherit"], detached: true })
  const stop = (sig: NodeJS.Signals) => {
    try { process.kill(-child.pid, sig) } catch {}
  }
  const onSig = () => {
    stop("SIGTERM")
    setTimeout(() => stop("SIGKILL"), 8000).unref()
  }
  process.on("SIGINT", onSig)
  process.on("SIGTERM", onSig)
  const code = await child.exited
  stop("SIGKILL") // whatever the dev script left in its group
  return code
}
