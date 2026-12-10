// File tools are not sandboxed: OpenCode's edit/write/patch run in the fork's process, not as spawned
// commands, so the OS sandbox never sees them. The execute.before veto refuses them here instead (ADR 0016
// rule 6): a write whose real path (symlinks resolved on the longest existing prefix) is outside the
// workspace is denied. Reads outside the workspace are allowed.
import { lstatSync, realpathSync } from "node:fs"
import { isAbsolute, join, resolve, sep } from "node:path"

const WRITERS = new Set(["edit", "write", "patch"])

/** The paths a patch text touches: every Add/Update/Delete File and Move to target. */
export function patchPaths(text: string): string[] {
  const out: string[] = []
  for (const line of text.split(/\r?\n/)) {
    const m = /^\*\*\* (?:(?:Add|Update|Delete) File|Move to): (.+)$/.exec(line.trim())
    if (m) out.push(m[1]!.trim())
  }
  return out
}

function real(workspace: string): string {
  try {
    return realpathSync(workspace)
  } catch {
    return resolve(workspace)
  }
}

/** The real location of `abs`: the realpath of its longest existing prefix plus the missing tail. A dangling symlink resolves to null (unknowable, so refused). */
function resolveReal(abs: string): string | null {
  let head = abs
  const tail: string[] = []
  for (;;) {
    try {
      return join(realpathSync(head), ...tail)
    } catch {
      try {
        lstatSync(head)
        return null // exists but cannot be resolved: a dangling symlink
      } catch {}
    }
    const parent = resolve(head, "..")
    if (parent === head) return null
    tail.unshift(head.slice(parent.length).replace(/^[\\/]+/, ""))
    head = parent
  }
}

/** Paths a writing tool call would touch that are outside the workspace (or cannot be shown inside it). Empty for any other tool. */
export function writesOutside(workspace: string, tool: string, input: Record<string, unknown>): string[] {
  if (!WRITERS.has(tool)) return []
  const wanted = tool === "patch" ? (typeof input.patchText === "string" ? patchPaths(input.patchText) : []) : typeof input.path === "string" ? [input.path] : []
  // A writing call that names no path at all cannot be shown to stay inside: refuse it.
  if (wanted.length === 0) return ["<no path>"]
  const root = real(workspace)
  const bad: string[] = []
  for (const p of wanted) {
    // `~` and `host:/path` forms point at another place than the workspace's own tree.
    const abs = p.startsWith("~") || /^[A-Za-z0-9_-]+:/.test(p) ? null : resolveReal(isAbsolute(p) ? p : resolve(root, p))
    if (abs === null || !(abs === root || abs.startsWith(root + sep))) bad.push(p)
  }
  return bad
}
