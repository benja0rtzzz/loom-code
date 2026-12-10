// OS sandbox for every spawned process (ADR 0016 rule 6): macOS sandbox-exec,
// writes confined to the Loom-made workspace. No unsandboxed fallback, ever.
import { existsSync, realpathSync, statSync } from "node:fs"

export const SANDBOX_EXEC = "/usr/bin/sandbox-exec"

export interface SandboxOpts {
  runDir?: string
  extraWritable?: string[]
}

export function assertSandboxAvailable(
  path: string = SANDBOX_EXEC,
  platform: string = process.platform,
): void {
  if (platform !== "darwin") {
    throw new Error(`loom-code requires the macOS sandbox (ADR 0016 rule 6); platform is ${platform}, and there is no unsandboxed fallback`)
  }
  if (!existsSync(path)) {
    throw new Error(`${path} is missing; loom-code refuses to run without the OS sandbox (ADR 0016 rule 6)`)
  }
}

function realDir(p: string, what: string): string {
  let real: string
  try {
    real = realpathSync(p)
  } catch {
    throw new Error(`sandbox ${what} does not exist: ${p}`)
  }
  if (!statSync(real).isDirectory()) throw new Error(`sandbox ${what} is not a directory: ${p}`)
  return real
}

function quote(p: string): string {
  return `"${p.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`
}

// Reads, exec and network are allowed: the model call is made by OpenCode
// itself, but tools such as git or bun may need outbound network. Writes are
// denied except the workspace, run dir, extras and a few /dev nodes. Shared
// temp dirs are NOT writable: point TMPDIR inside the workspace (or pass it as
// extraWritable).
export function sandboxProfile(workspace: string, opts: SandboxOpts = {}): string {
  const writable = [realDir(workspace, "workspace")]
  if (opts.runDir) writable.push(realDir(opts.runDir, "run dir"))
  for (const p of opts.extraWritable ?? []) writable.push(realDir(p, "extra writable dir"))
  return [
    "(version 1)",
    "(allow default)",
    "(deny file-write*)",
    `(allow file-write* ${writable.map((p) => `(subpath ${quote(p)})`).join(" ")})`,
    '(allow file-write* (literal "/dev/null") (literal "/dev/tty") (literal "/dev/dtracehelper"))',
    "",
  ].join("\n")
}

export function wrapSpawn(command: string[], workspace: string, opts: SandboxOpts = {}): string[] {
  assertSandboxAvailable()
  return [SANDBOX_EXEC, "-p", sandboxProfile(workspace, opts), ...command]
}
